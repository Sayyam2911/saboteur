import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import ts from "typescript";
import { byCodeUnit } from "@saboteur/shared";
import { isWorkbenchFile } from "./workbench.ts";

const TEST_FILE = /\.(spec|test)\.tsx?$/;
const EXTENSION = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

const moduleOf = (path: string): string => path.replace(EXTENSION, "").replace(/(^|\/)index$/, "");

/** Does the import `specifier`, written in `from`, name this module? Path aliases match by their tail. */
function names(specifier: string, from: string, module: string): boolean {
  const spec = moduleOf(specifier);
  if (specifier.startsWith(".")) return moduleOf(posix.join(posix.dirname(from), specifier)) === module;
  const alias = /^[@~#][^/]*\/(.+)$/.exec(spec);
  if (alias) return module === alias[1] || module.endsWith(`/${alias[1]}`);
  return spec.includes("/") && (module === spec || module.endsWith(`/${spec}`));
}

/**
 * The tests written for each file: test files that import it directly. Scanning with only these is
 * many times faster than with every test that happens to load the file (docs/03-engine.md 3.1).
 * A file that no test imports has an empty list.
 */
export async function findOwnTests(root: string, tracked: readonly string[], files: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(files.map((f) => [f, []]));
  for (const test of tracked.filter((f) => TEST_FILE.test(f) && !isWorkbenchFile(f)).sort(byCodeUnit)) {
    let source: string;
    try {
      source = await readFile(join(root, test), "utf8");
    } catch {
      continue; // tracked but not on disk
    }
    const imports = ts.preProcessFile(source, true, true).importedFiles.map((i) => i.fileName);
    for (const file of files) {
      if (imports.some((i) => names(i, test, moduleOf(file)))) out.get(file)?.push(test);
    }
  }
  return out;
}
