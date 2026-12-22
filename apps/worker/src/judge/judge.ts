import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import ts from "typescript";
import { JUDGE_STABILITY_RUNS, byCodeUnit, type JudgeReason } from "@saboteur/shared";
import { shQuote, trimOutput, type Executor } from "../exec/executor.ts";
import { PlantError, withPlantedMutant, type PlantSpec } from "../mutants/plant.ts";
import { checkDuplicate, checkImports, checkReadsSource, checkSyntax, checkToStringOnImports, testsOf, type CheckFailure } from "./static.ts";
import { projectConfig } from "./tsconfig.ts";
import type { ExtractedTest } from "./test-source.ts";

/** Something outside the test failed (a mutant that won't parse, a missing file). It is not a try. */
export class JudgeInfraError extends Error {}

export interface JudgeCheckResult {
  check: JudgeReason | "accepted";
  passed: boolean;
  detail: string;
}

export interface JudgeInput {
  /** Checkout root on the host. */
  root: string;
  /** Workbench path relative to the root, with forward slashes. */
  workbenchRel: string;
  /** The workbench exactly as last accepted ("" if there is none yet). */
  previousWorkbench: string;
  /** Existing test files of the service, for near-copy detection. */
  existingTestFiles: { path: string; content: string }[];
  /** One mutant, or the group of a no-coverage job; the test must catch at least one. */
  mutants: PlantSpec[];
  testCommand: string;
  dependencies: ReadonlySet<string>;
  /** Tree snapshot taken before Tirion's try. */
  before: TreeSnapshot;
  executor: Executor;
  testTimeoutMs?: number;
  typecheck?: boolean;
  stabilityRuns?: number;
}

export interface JudgeVerdict {
  accepted: boolean;
  results: JudgeCheckResult[];
  /** First failed check, with an instruction for the next try. */
  failure?: { reason: JudgeReason; detail: string; instruction: string };
  newTest?: { name: string; code: string };
  /** Index into `mutants` of the one the test caught. */
  killedMutant?: number;
  /** Trimmed real error output of the failing run. */
  errorExcerpt?: string;
}

// ---- helpers --------------------------------------------------------------------------------

export type TreeSnapshot = Map<string, string>;

/** Hash of every modified or untracked (not ignored) file, to see what a try touched. */
export async function snapshotTree(root: string, executor: Executor): Promise<TreeSnapshot> {
  const res = await executor.exec("git ls-files -m -o --exclude-standard -z", { cwd: root, timeoutMs: 60_000 });
  if (res.code !== 0) throw new JudgeInfraError(`git ls-files failed: ${res.stderr}`);
  const snapshot: TreeSnapshot = new Map();
  for (const rel of res.stdout.split("\0").filter(Boolean)) {
    try {
      const data = await readFile(join(root, rel));
      snapshot.set(rel, createHash("sha256").update(data).digest("hex"));
    } catch {
      snapshot.set(rel, "deleted");
    }
  }
  return snapshot;
}

export function changedPaths(before: TreeSnapshot, after: TreeSnapshot): string[] {
  const changed = new Set<string>();
  for (const [p, h] of after) if (before.get(p) !== h) changed.add(p);
  for (const p of before.keys()) if (!after.has(p)) changed.add(p);
  return [...changed].sort(byCodeUnit);
}

/** What a test may import by name: the project's dependencies and its path aliases, such as `@/*`. */
export async function loadDependencies(root: string): Promise<Set<string>> {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as Record<string, unknown>;
  const names = new Set<string>();
  for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const group = pkg[key];
    if (group && typeof group === "object") for (const n of Object.keys(group)) names.add(n);
  }
  for (const { prefix } of projectConfig(root)?.aliases ?? []) names.add(`${prefix}*`);
  return names;
}

/** `npm test -- file -t "name"`, or `npx vitest run file -t "name"`. */
export function buildTestCommand(testCommand: string, fileRel: string | readonly string[], testName?: string): string {
  const separator = /^(npm|pnpm|yarn)\b/.test(testCommand.trim()) ? " -- " : " ";
  let cmd = `${testCommand.trim()}${separator}${[fileRel].flat().map((f) => shQuote(f)).join(" ")}`;
  if (testName) cmd += ` -t ${shQuote(testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))}`;
  return cmd;
}

export function instructionFor(reason: JudgeReason, detail: string, workbenchRel: string): string {
  switch (reason) {
    case "touched_other_files":
      return `You may only change ${workbenchRel}. ${detail} Restore every other file, keep every earlier test unchanged, and add exactly one new test.`;
    case "syntax":
      return `The workbench file does not compile: ${detail} Fix it.`;
    case "forbidden_import":
      return detail;
    case "reads_source":
      return `Test behaviour: call the code and check what it returns or does. Never read source files as text, print functions or resolve module paths. (${detail})`;
    case "duplicate":
      return detail;
    case "fails_on_original":
      return "Your test fails on the real code. Read the error output, then fix the test or its expectation. If the code itself looks wrong, say POSSIBLE_REAL_BUG with a reason.";
    case "flaky":
      return "Your test passed once but failed on a repeat run. Remove any dependence on time, randomness, ordering or shared state.";
    case "passes_with_bug":
      return `Your test passed with the bug planted, so it does not check the changed behaviour. ${detail} Assert on a result that differs between the original and the mutated code.`;
  }
}

/** The first type error of one file, and where in the file it is. */
export async function typeErrors(root: string, fileRel: string): Promise<(CheckFailure & { position: number }) | null> {
  const config = projectConfig(root, fileRel);
  if (!config) return null;
  const file = join(root, fileRel);
  const program = ts.createProgram({ rootNames: [file, ...config.declarations], options: config.options });
  const sf = program.getSourceFile(file);
  if (!sf) return null;
  const diag = [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].find(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  if (!diag) return null;
  const pos = diag.start !== undefined ? sf.getLineAndCharacterOfPosition(diag.start) : null;
  return {
    reason: "syntax",
    position: diag.start ?? -1,
    detail: `${pos ? `line ${pos.line + 1}: ` : ""}${ts.flattenDiagnosticMessageText(diag.messageText, "\n")}`,
  };
}

function runPassed(res: { code: number | null }): boolean {
  return res.code === 0;
}

export function errorText(res: { stdout: string; stderr: string; timedOut: boolean }): string {
  const text = [res.stderr, res.stdout].filter((s) => s.trim()).join("\n");
  return trimOutput(res.timedOut ? `Timed out.\n${text}` : text);
}

// ---- the judge ------------------------------------------------------------------------------

/** Docs 03-engine.md 3.4: the seven checks, quickest first, stopping at the first failure. */
export async function judgeTest(input: JudgeInput): Promise<JudgeVerdict> {
  const { root, workbenchRel, executor } = input;
  const results: JudgeCheckResult[] = [];
  const timeoutMs = input.testTimeoutMs ?? 10 * 60_000;

  const fail = (
    reason: JudgeReason,
    detail: string,
    extra: Partial<JudgeVerdict> = {},
  ): JudgeVerdict => {
    results.push({ check: reason, passed: false, detail });
    return {
      accepted: false,
      results,
      failure: { reason, detail, instruction: instructionFor(reason, detail, workbenchRel) },
      ...extra,
    };
  };
  const pass = (check: JudgeReason, detail = "ok") => results.push({ check, passed: true, detail });

  // Check 1: only the workbench file changed, earlier tests intact, exactly one new test.
  const after = await snapshotTree(root, executor);
  const touched = changedPaths(input.before, after).filter((p) => p !== workbenchRel);
  if (touched.length > 0) return fail("touched_other_files", `Changed other files: ${touched.join(", ")}.`);

  let code: string;
  try {
    code = await readFile(join(root, workbenchRel), "utf8");
  } catch {
    return fail("touched_other_files", "The workbench file is missing.");
  }
  // A file that does not parse can't be split into tests, so report that before counting them.
  const parseError = checkSyntax(workbenchRel, code);
  if (parseError) return fail(parseError.reason, parseError.detail);

  const previousTests = testsOf(workbenchRel, input.previousWorkbench);
  const currentTests = testsOf(workbenchRel, code);
  const currentByName = new Map(currentTests.map((t) => [t.name, t]));
  for (const prev of previousTests) {
    if (currentByName.get(prev.name)?.text !== prev.text) {
      return fail("touched_other_files", `The earlier test "${prev.name}" was changed or removed.`);
    }
  }
  const previousNames = new Set(previousTests.map((t) => t.name));
  const added = currentTests.filter((t) => !previousNames.has(t.name));
  if (added.length !== 1) {
    return fail("touched_other_files", `Found ${added.length} new tests; add exactly one.`);
  }
  const newTest = added[0] as ExtractedTest;
  pass("touched_other_files");

  // Check 2: parses and type-checks.
  const syntax = input.typecheck === false ? null : await typeErrors(root, workbenchRel);
  if (syntax) return fail(syntax.reason, syntax.detail);
  pass("syntax");

  // Check 3: imports.
  const imports = checkImports(workbenchRel, code, input.dependencies);
  if (imports) return fail(imports.reason, imports.detail);
  pass("forbidden_import");

  // Check 4: no source reading.
  const reads = checkReadsSource(workbenchRel, code) ?? checkToStringOnImports(workbenchRel, code);
  if (reads) return fail(reads.reason, reads.detail);
  pass("reads_source");

  // Check 5: not a near-copy.
  const others = [
    { source: input.previousWorkbench, tests: previousTests },
    ...input.existingTestFiles.map((f) => ({ source: f.path, tests: testsOf(f.path, f.content) })),
  ];
  const dup = checkDuplicate(newTest, others);
  if (dup) return fail(dup.reason, dup.detail);
  pass("duplicate");

  // Check 6: passes on the real code several times in a row, with the earlier workbench tests.
  const runs = input.stabilityRuns ?? JUDGE_STABILITY_RUNS;
  const whole = buildTestCommand(input.testCommand, workbenchRel);
  for (let i = 0; i < runs; i++) {
    const res = await executor.exec(whole, { cwd: root, timeoutMs });
    if (!runPassed(res)) {
      return fail(i === 0 ? "fails_on_original" : "flaky", `Run ${i + 1} of ${runs} failed.`, {
        errorExcerpt: errorText(res),
      });
    }
  }
  pass("fails_on_original", `passed ${runs} times`);
  pass("flaky");

  // Check 7: the new test itself fails with the planted bug.
  const single = buildTestCommand(input.testCommand, workbenchRel, newTest.name);
  const sanity = await executor.exec(single, { cwd: root, timeoutMs });
  if (!runPassed(sanity)) {
    return fail("fails_on_original", `The new test fails on its own on the real code.`, {
      errorExcerpt: errorText(sanity),
    });
  }
  let lastBugDetail = "";
  for (const [index, mutant] of input.mutants.entries()) {
    let res;
    try {
      res = await withPlantedMutant(mutant, () => executor.exec(single, { cwd: root, timeoutMs }));
    } catch (e) {
      if (e instanceof PlantError) throw new JudgeInfraError(`could not plant mutant: ${e.message}`);
      throw e;
    }
    if (!runPassed(res)) {
      pass("passes_with_bug", `caught mutant ${index + 1} of ${input.mutants.length}`);
      return {
        accepted: true,
        results,
        newTest: { name: newTest.name, code: newTest.text },
        killedMutant: index,
      };
    }
    lastBugDetail = `The bug changes \`${mutant.original}\` to \`${mutant.replacement}\`.`;
  }
  return fail("passes_with_bug", lastBugDetail);
}
