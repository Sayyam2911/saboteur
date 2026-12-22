import { builtinModules } from "node:module";
import ts from "typescript";
import { byCodeUnit } from "@saboteur/shared";
import { extractTests, similarity, type ExtractedTest } from "./test-source.ts";

export interface CheckFailure {
  reason: "touched_other_files" | "syntax" | "forbidden_import" | "reads_source" | "duplicate";
  detail: string;
}

/** Test-framework packages are always allowed even when the project lists them oddly. */
const ALWAYS_ALLOWED = new Set(["vitest", "@jest/globals", "jest", "@types/jest"]);
/** Node built-ins a test has no business using: they run code, spawn processes or leave the sandbox. */
const DENIED_BUILTINS = new Set(["child_process", "vm", "cluster", "worker_threads", "repl", "inspector"]);
const FS_MODULES = new Set(["fs", "fs/promises"]);
const FS_READ_FUNCTIONS = new Set([
  "readFile",
  "readFileSync",
  "createReadStream",
  "readdir",
  "readdirSync",
  "open",
  "openSync",
  "opendir",
  "opendirSync",
  "readv",
  "readvSync",
  "read",
  "readSync",
  "cp",
  "cpSync",
  "copyFile",
  "copyFileSync",
]);
const SAFE_DATA_FILE = /\.(json|txt|csv|md|yaml|yml)$/i;

const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));

function sourceFileOf(fileName: string, source: string): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

export function packageNameOf(specifier: string): string {
  if (specifier.startsWith("@")) return specifier.split("/").slice(0, 2).join("/");
  return specifier.split("/")[0] ?? specifier;
}

/** Every module specifier a file imports, requires or dynamically imports. */
export function collectImports(sf: ts.SourceFile): { specifier: string; node: ts.Node }[] {
  const found: { specifier: string; node: ts.Node }[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      found.push({ specifier: n.moduleSpecifier.text, node: n });
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      const e = n.moduleReference.expression;
      if (ts.isStringLiteral(e)) found.push({ specifier: e.text, node: n });
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const arg = n.arguments[0];
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      if ((isRequire || isDynamicImport) && arg) {
        if (ts.isStringLiteralLike(arg)) found.push({ specifier: arg.text, node: n });
        else found.push({ specifier: "<computed>", node: n });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** Check 2, syntax half: the file must parse. Type errors are checked separately with the project's config. */
export function checkSyntax(fileName: string, source: string): CheckFailure | null {
  const out = ts.transpileModule(source, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.Latest },
  });
  const first = out.diagnostics?.[0];
  if (!first) return null;
  const pos = first.file && first.start !== undefined ? first.file.getLineAndCharacterOfPosition(first.start) : null;
  return {
    reason: "syntax",
    detail: `${pos ? `line ${pos.line + 1}: ` : ""}${ts.flattenDiagnosticMessageText(first.messageText, "\n")}`,
  };
}

/** Check 3: only the project's dependencies, Node built-ins and relative paths. */
export function checkImports(
  fileName: string,
  source: string,
  projectDependencies: ReadonlySet<string>,
): CheckFailure | null {
  const sf = sourceFileOf(fileName, source);
  const allowedList = [...projectDependencies].sort(byCodeUnit).join(", ");
  const aliases = [...projectDependencies].filter((d) => d.endsWith("/*")).map((d) => d.slice(0, -1));
  for (const { specifier } of collectImports(sf)) {
    if (specifier === "<computed>") {
      return { reason: "forbidden_import", detail: "Imports must be plain string literals, not computed paths." };
    }
    if (specifier.startsWith(".") || aliases.some((a) => specifier.startsWith(a))) continue;
    if (BUILTINS.has(specifier)) {
      const bare = specifier.replace(/^node:/, "");
      if (DENIED_BUILTINS.has(bare)) {
        return { reason: "forbidden_import", detail: `'${specifier}' is not allowed in a test.` };
      }
      continue;
    }
    const pkg = packageNameOf(specifier);
    if (ALWAYS_ALLOWED.has(pkg) || projectDependencies.has(pkg)) continue;
    return {
      reason: "forbidden_import",
      detail: `'${specifier}' is not a dependency of this project. Only these imports are allowed: relative paths, Node built-ins and ${allowedList || "(no dependencies)"}.`,
    };
  }
  return null;
}

function looksLikeSourcePath(arg: ts.Expression | undefined): boolean {
  if (!arg) return true;
  if (ts.isStringLiteralLike(arg)) return !SAFE_DATA_FILE.test(arg.text);
  return true; // a computed path could point anywhere; treat it as source
}

/** Check 4: the test must not read source code as text (ADR-0010). */
export function checkReadsSource(fileName: string, source: string): CheckFailure | null {
  const sf = sourceFileOf(fileName, source);
  const fsNamespaces = new Set<string>();
  const fsFunctions = new Set<string>();
  for (const { specifier, node } of collectImports(sf)) {
    const bare = specifier.replace(/^node:/, "");
    if (!FS_MODULES.has(bare)) continue;
    if (ts.isImportDeclaration(node) && node.importClause) {
      const clause = node.importClause;
      if (clause.name) fsNamespaces.add(clause.name.text);
      const nb = clause.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) fsNamespaces.add(nb.name.text);
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (FS_READ_FUNCTIONS.has(imported)) fsFunctions.add(el.name.text);
        }
      }
    }
  }
  let failure: CheckFailure | null = null;
  const fail = (detail: string) => {
    failure ??= { reason: "reads_source", detail };
  };
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const calleeText = callee.getText(sf);
      // fs.readFileSync(...), fsp.readFile(...)
      if (ts.isPropertyAccessExpression(callee) && FS_READ_FUNCTIONS.has(callee.name.text)) {
        const owner = callee.expression.getText(sf);
        const isFs = fsNamespaces.has(owner) || /^(node:)?fs(\.promises)?$/.test(owner) || owner === "fs.promises";
        if (isFs && looksLikeSourcePath(n.arguments[0])) fail(`reads a file with ${calleeText}()`);
      }
      if (ts.isIdentifier(callee) && fsFunctions.has(callee.text) && looksLikeSourcePath(n.arguments[0])) {
        fail(`reads a file with ${calleeText}()`);
      }
      if (/^require\.resolve$/.test(calleeText) || /^import\.meta\.resolve$/.test(calleeText)) {
        fail("resolves module paths, which is only needed to read source files");
      }
      // fn.toString(), Function.prototype.toString.call(fn)
      if (/\.toString\.(call|apply)$/.test(calleeText) || /Function\.prototype\.toString/.test(calleeText)) {
        fail("calls Function.prototype.toString");
      }
    }
    if (ts.isPropertyAccessExpression(n) && n.getText(sf).startsWith("Function.prototype.toString")) {
      fail("uses Function.prototype.toString");
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return failure;
}

/**
 * `.toString()` on an imported function reveals its source. Only flagged when the receiver is a
 * name imported from a relative module, so `(5).toString()` and `order.toString()` stay allowed.
 */
export function checkToStringOnImports(fileName: string, source: string): CheckFailure | null {
  const sf = sourceFileOf(fileName, source);
  const relativeNames = new Set<string>();
  for (const { specifier, node } of collectImports(sf)) {
    if (!specifier.startsWith(".") || !ts.isImportDeclaration(node) || !node.importClause) continue;
    const nb = node.importClause.namedBindings;
    if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) relativeNames.add(el.name.text);
    if (node.importClause.name) relativeNames.add(node.importClause.name.text);
  }
  let failure: CheckFailure | null = null;
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "toString" &&
      ts.isIdentifier(n.expression.expression) &&
      relativeNames.has(n.expression.expression.text)
    ) {
      failure ??= { reason: "reads_source", detail: `${n.expression.getText(sf)}() prints the source of an imported function` };
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return failure;
}

const DUPLICATE_THRESHOLD = 0.9;

/** Check 5: the new test must not be a near-copy of an earlier workbench test or an existing test. */
export function checkDuplicate(
  newTest: ExtractedTest,
  others: readonly { source: string; tests: readonly ExtractedTest[] }[],
): CheckFailure | null {
  for (const o of others) {
    for (const t of o.tests) {
      const score = similarity(newTest.tokens, t.tokens);
      if (score >= DUPLICATE_THRESHOLD) {
        return {
          reason: "duplicate",
          detail: `Too similar to the existing test "${t.name}" (${Math.round(score * 100)}% the same once names and values are ignored). Write a test that is clearly different, not a copy with a changed value.`,
        };
      }
    }
  }
  return null;
}

export function testsOf(fileName: string, source: string): ExtractedTest[] {
  return extractTests(fileName, source);
}
