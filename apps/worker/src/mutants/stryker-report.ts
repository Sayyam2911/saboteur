import { createHash } from "node:crypto";
import type { MutantStatus, RepoSettings } from "@saboteur/shared";
import { buildSourceMap, enclosingFunctionName, isNoiseMutant, noiseContext, parse, toOffset } from "./analyze.ts";

/** The parts of StrykerJS's mutation-testing-elements report that Saboteur reads. */
export interface StrykerReport {
  files: Record<string, StrykerFile>;
  testFiles?: Record<string, { tests: { id: string; name: string }[] }>;
}
export interface StrykerFile {
  source: string;
  mutants: StrykerMutant[];
}
export interface StrykerMutant {
  id: string;
  mutatorName: string;
  replacement?: string;
  status: string;
  coveredBy?: string[];
  location: { start: { line: number; column: number }; end: { line: number; column: number } };
}

export interface ScannedMutant {
  path: string;
  strykerId: string;
  mutator: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  /** Offsets into the file as scanned. */
  start: number;
  end: number;
  original: string;
  replacement: string;
  status: MutantStatus;
  priority: number;
  coveredBy: string[];
  functionName: string | null;
  noise: boolean;
  fingerprint: string;
}

/**
 * Stryker statuses map to Saboteur's three. Compile errors, runtime errors and ignored mutants
 * are not real survivors or kills, so they are left out of every count.
 */
export function mapStatus(status: string): MutantStatus | null {
  switch (status) {
    case "Killed":
    case "Timeout":
      return "killed";
    case "Survived":
      return "survived";
    case "NoCoverage":
      return "no_coverage";
    default:
      return null;
  }
}

const TIER0 = new Set([
  "EqualityOperator",
  "LogicalOperator",
  "ConditionalExpression",
  "BlockStatement",
  "BooleanLiteral",
  "ArrowFunction",
]);
// A junk item in a list or an emptied object often changes nothing a test can see: worked last.
const TIER2 = new Set(["ArithmeticOperator", "UpdateOperator", "StringLiteral", "ArrayDeclaration", "ObjectLiteral"]);

/** Smaller runs first: logic and removed blocks, then the rest, then arithmetic and strings (ADR-0012). */
export function mutatorPriority(mutator: string): number {
  if (TIER0.has(mutator)) return 0;
  if (TIER2.has(mutator)) return 20;
  return 10;
}

export function fingerprintOf(
  path: string,
  mutator: string,
  original: string,
  replacement: string,
  surrounding: string,
): string {
  return createHash("sha256")
    .update([path, mutator, original, replacement, surrounding].join("\u0000"))
    .digest("hex");
}

export function parseStrykerReport(
  report: StrykerReport,
  settings: Pick<RepoSettings, "noiseCallees" | "noisePatterns">,
): ScannedMutant[] {
  const ctx = noiseContext(settings);
  const testNames = new Map<string, string>();
  for (const [file, { tests }] of Object.entries(report.testFiles ?? {})) {
    for (const t of tests) testNames.set(t.id, `${file} > ${t.name}`);
  }
  const out: ScannedMutant[] = [];
  for (const [path, file] of Object.entries(report.files)) {
    const map = buildSourceMap(file.source);
    const sf = parse(path, file.source);
    const lines = file.source.split("\n");
    for (const m of file.mutants) {
      const status = mapStatus(m.status);
      if (!status) continue;
      const { start: s, end: e } = m.location;
      const start = toOffset(map, s.line, s.column);
      const end = toOffset(map, e.line, e.column);
      const original = file.source.slice(start, end);
      const replacement = m.replacement ?? "";
      const surrounding = lines
        .slice(Math.max(0, s.line - 2), e.line + 1)
        .map((l) => l.trim())
        .join("\n");
      out.push({
        path,
        strykerId: m.id,
        mutator: m.mutatorName,
        line: s.line,
        column: s.column,
        endLine: e.line,
        endColumn: e.column,
        start,
        end,
        original,
        replacement,
        status,
        priority: mutatorPriority(m.mutatorName),
        coveredBy: (m.coveredBy ?? []).map((id) => testNames.get(id) ?? id),
        functionName: enclosingFunctionName(sf, start, end),
        noise: isNoiseMutant(sf, start, end, m.mutatorName, ctx),
        fingerprint: fingerprintOf(path, m.mutatorName, original, replacement, surrounding),
      });
    }
  }
  return out;
}
