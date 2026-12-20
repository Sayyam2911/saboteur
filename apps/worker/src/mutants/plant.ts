import { readFile, writeFile } from "node:fs/promises";
import ts from "typescript";

export class PlantError extends Error {}

export interface PlantSpec {
  /** Absolute path of the file in the checkout. */
  file: string;
  start: number;
  end: number;
  original: string;
  replacement: string;
}

/** Apply StrykerJS's saved location and replacement as a plain text patch. */
export function patchSource(source: string, spec: Pick<PlantSpec, "start" | "end" | "original" | "replacement">): string {
  if (source.slice(spec.start, spec.end) !== spec.original) {
    throw new PlantError("the file no longer matches the scanned source at the mutant's location");
  }
  return source.slice(0, spec.start) + spec.replacement + source.slice(spec.end);
}

/** Syntax errors in a patched file mean the mutant is unusable: an infrastructure failure, not a try. */
export function syntaxErrors(fileName: string, source: string): string[] {
  const out = ts.transpileModule(source, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.Latest },
  });
  return (out.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

/**
 * Plant one mutant, run `fn`, then restore the file, even when `fn` throws. If the process is
 * killed in between, resume restores every planted file from git (docs/06-durability.md 6.2).
 */
export async function withPlantedMutant<T>(spec: PlantSpec, fn: () => Promise<T>): Promise<T> {
  const before = await readFile(spec.file, "utf8");
  const patched = patchSource(before, spec);
  const errors = syntaxErrors(spec.file, patched);
  if (errors.length > 0) throw new PlantError(`patched file does not parse: ${errors[0]}`);
  await writeFile(spec.file, patched, "utf8");
  try {
    return await fn();
  } finally {
    await writeFile(spec.file, before, "utf8");
  }
}
