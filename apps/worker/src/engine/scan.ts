import { mkdir, readFile, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import * as Q from "@saboteur/db";
import { byCodeUnit, type Category, type RepoSettings } from "@saboteur/shared";
import { shQuote } from "../exec/executor.ts";
import { inRanges, mutatePatterns } from "../git/git.ts";
import { planJobs } from "../mutants/plan.ts";
import { parseStrykerReport, type ScannedMutant, type StrykerReport } from "../mutants/stryker-report.ts";
import type { TargetContext } from "./context.ts";
import { findExistingTestFile, workbenchPathFor, WORKBENCH_IGNORES } from "./workbench.ts";

const TEST_FILE = /\.(spec|test)\.tsx?$/;
const SKIP_FILE = /(\.d\.ts$|(^|\/)node_modules\/)/;

/** Source files of one category: tracked files that match its pattern, never tests or typings. */
export async function listCategoryFiles(ctx: TargetContext, pattern: string): Promise<string[]> {
  const out = await ctx.git.run(`ls-files -z -- ${shQuote("*.ts")} ${shQuote("*.tsx")}`);
  return out
    .split("\0")
    .filter(Boolean)
    .filter((f) => !TEST_FILE.test(f) && !SKIP_FILE.test(f) && posix.matchesGlob(f, pattern))
    .sort(byCodeUnit);
}

/** Which test runner the project uses, for StrykerJS. */
export function detectTestRunner(dependencies: ReadonlySet<string>): "vitest" | "jest" | null {
  if (dependencies.has("vitest")) return "vitest";
  if (dependencies.has("jest") || dependencies.has("@jest/globals")) return "jest";
  return null;
}

/** StrykerJS's own default for the JSON report: it has no command-line option to change it. */
export const STRYKER_REPORT = "reports/mutation/mutation.json";
export const STRYKER_INCREMENTAL = ".saboteur/stryker-incremental.json";

/** Keep Saboteur's own files out of git status and out of every commit. */
export async function excludeSaboteurFiles(root: string): Promise<void> {
  const file = join(root, ".git", "info", "exclude");
  await mkdir(join(root, ".git", "info"), { recursive: true });
  let current = "";
  try {
    current = await readFile(file, "utf8");
  } catch {
    // no exclude file yet
  }
  const wanted = [".saboteur/", ".stryker-tmp/", "reports/mutation/", ...WORKBENCH_IGNORES].filter((l) => !current.includes(l));
  if (wanted.length > 0) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}${wanted.join("\n")}\n`);
  }
}

export interface StrykerRun {
  command: string;
}

/** The StrykerJS command for one category (docs/03-engine.md 3.1 step 4). */
export function strykerCommand(runner: "vitest" | "jest", patterns: readonly string[]): string {
  const args = [
    "npx stryker run",
    `--testRunner ${runner}`,
    "--coverageAnalysis perTest",
    // Mutants in code that runs once at import cannot be switched per test: each costs a full suite run.
    "--ignoreStatic",
    "--incremental",
    `--incrementalFile ${STRYKER_INCREMENTAL}`,
    "--reporters json",
    "--concurrency 2",
    // One comma-separated list: a repeated --mutate would keep only the last file.
    `--mutate ${shQuote(patterns.join(","))}`,
  ];
  return args.join(" ");
}

export interface ScanResult {
  services: number;
  mutants: number;
  jobs: number;
  skipped: Record<string, number>;
}

/**
 * Scan one category: run StrykerJS once over all its files, save every mutant, and turn the
 * missed ones into jobs. Services already scanned (a resumed run) are left alone.
 */
export async function scanCategory(ctx: TargetContext, category: Category, files: string[]): Promise<ScanResult> {
  const { db, recorder } = ctx;
  const result: ScanResult = { services: 0, mutants: 0, jobs: 0, skipped: { noise: 0, same_line: 0, remembered_verdict: 0 } };
  const existing = new Map((await Q.listServices(db, ctx.targetId)).map((s) => [s.path, s]));
  const todo = files.filter((f) => !existing.get(f)?.scanned);
  if (todo.length === 0) return result;

  const runner = detectTestRunner(ctx.dependencies);
  if (!runner) throw new Error("no supported test runner found (vitest or jest) for StrykerJS");
  const patterns = mutatePatterns(todo, ctx.changedLines);
  if (patterns.length === 0) {
    for (const f of todo) {
      const s = await markServiceScanned(ctx, f, category);
      await Q.updateService(db, s.id, { scanned: true });
    }
    return result;
  }

  await recorder.event("scan.started", { category, files: todo.length });
  await mkdir(join(ctx.root, ".saboteur"), { recursive: true });
  const install = await ctx.executor.exec(
    `npm install --no-save --no-audit --no-fund @stryker-mutator/core @stryker-mutator/${runner}-runner`,
    { cwd: ctx.root, timeoutMs: 15 * 60_000 },
  );
  if (install.code !== 0) throw new Error(`could not install StrykerJS: ${install.stderr.slice(-400)}`);
  // A report left by an earlier scan must never be read as this one's.
  await rm(join(ctx.root, STRYKER_REPORT), { force: true });
  const run = await ctx.executor.exec(strykerCommand(runner, patterns), {
    cwd: ctx.root,
    timeoutMs: 6 * 60 * 60_000,
  });
  // StrykerJS exits non-zero when below its mutation threshold; the report is what matters.
  let report: StrykerReport;
  try {
    report = JSON.parse(await readFile(join(ctx.root, STRYKER_REPORT), "utf8")) as StrykerReport;
  } catch {
    throw new Error(`StrykerJS produced no report (exit ${run.code}): ${(run.stderr || run.stdout).slice(-600)}`);
  }

  const scanned = parseStrykerReport(report, ctx.settings);
  const byFile = new Map<string, ScannedMutant[]>();
  for (const m of scanned) {
    // Whole-file runs keep every mutant; restrict them to the changed lines when there are some.
    const ranges = ctx.changedLines?.get(m.path);
    if (ctx.changedLines && ranges && !inRanges(m.line, ranges)) continue;
    const list = byFile.get(m.path);
    if (list) list.push(m);
    else byFile.set(m.path, [m]);
  }

  const remembered = await Q.listVerdictFingerprints(db, ctx.repositoryId);
  for (const file of todo) {
    const mutants = byFile.get(file) ?? [];
    const service = await markServiceScanned(ctx, file, category);
    await Q.insertMutants(
      db,
      mutants.map((m) => ({
        serviceId: service.id,
        strykerId: m.strykerId,
        line: m.line,
        column: m.column,
        endLine: m.endLine,
        endColumn: m.endColumn,
        mutator: m.mutator,
        original: m.original,
        replacement: m.replacement,
        statusBefore: m.status,
        priority: m.priority,
        coveredBy: m.coveredBy,
        functionName: m.functionName,
        fingerprint: m.fingerprint,
        skipReason: null,
      })),
    );
    const stored = await Q.listMutants(db, service.id);
    const plan = planJobs(
      stored.map((m) => ({
        id: m.id,
        line: m.line,
        statusBefore: m.statusBefore as "killed" | "survived" | "no_coverage",
        priority: m.priority,
        functionName: m.functionName,
        noise: scanned.find((s) => s.path === file && s.strykerId === m.strykerId)?.noise ?? false,
        fingerprint: m.fingerprint,
      })),
      remembered,
    );
    for (const s of plan.skipped) await Q.setMutantSkip(db, s.id, s.reason);
    // Noise is left out of the catch rate, so the headline percentage is honest (ADR-0012).
    const noiseIds = new Set(plan.skipped.filter((s) => s.reason === "noise").map((s) => s.id));
    const countable = stored.filter((m) => !noiseIds.has(m.id));
    await Q.updateService(db, service.id, {
      mutantsTotal: countable.length,
      caughtBefore: countable.filter((m) => m.statusBefore === "killed").length,
      caughtAfter: countable.filter((m) => m.statusBefore === "killed").length,
      scanned: true,
    });
    const created = await Q.insertJobs(
      db,
      plan.jobs.map((j) => ({
        targetId: ctx.targetId,
        serviceId: service.id,
        mutantIds: j.mutantIds,
        queue: j.queue,
        status: "pending",
      })),
    );
    result.services++;
    result.mutants += stored.length;
    result.jobs += created.length;
    for (const k of Object.keys(plan.skipCounts) as (keyof typeof plan.skipCounts)[]) {
      result.skipped[k] = (result.skipped[k] ?? 0) + plan.skipCounts[k];
    }
  }
  await recorder.event("scan.done", { category, ...result });
  return result;
}

export async function trackedFiles(ctx: TargetContext): Promise<string[]> {
  return (await ctx.git.run("ls-files -z")).split("\0").filter(Boolean);
}

async function markServiceScanned(ctx: TargetContext, path: string, category: Category) {
  const testFile = await findExistingTestFile(ctx.root, path);
  const workbenchPath = workbenchPathFor(path, testFile, testFile ? [] : await trackedFiles(ctx));
  const service = await Q.upsertService(ctx.db, { targetId: ctx.targetId, path, category });
  await Q.updateService(ctx.db, service.id, {
    testFilePath: testFile,
    workbenchPath,
  });
  return { ...service, testFilePath: testFile, workbenchPath };
}

/** Resolve the test command: the setting, else `scripts.test`, else `npm test`. */
export async function resolveTestCommand(root: string, settings: RepoSettings): Promise<string> {
  if (settings.testCommand) return settings.testCommand;
  try {
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { scripts?: { test?: string } };
    if (pkg.scripts?.test) return "npm test";
  } catch {
    // fall through
  }
  return "npm test";
}
