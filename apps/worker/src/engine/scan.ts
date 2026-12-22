import { access, mkdir, readFile, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import * as Q from "@saboteur/db";
import { byCodeUnit, type Category, type MutantSkipReason, type RepoSettings } from "@saboteur/shared";
import { shQuote } from "../exec/executor.ts";
import { inRanges } from "../git/git.ts";
import { planJobs } from "../mutants/plan.ts";
import { parseStrykerReport, type ScannedMutant, type StrykerReport } from "../mutants/stryker-report.ts";
import type { TargetContext } from "./context.ts";
import { findOwnTests } from "./own-tests.ts";
import { changedPiece, mutatePatterns, nextBatch, splitSource, type Piece } from "./pieces.ts";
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
/** A small piece that takes longer than this is stuck. */
const SCAN_TIMEOUT_MS = 45 * 60_000;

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

/** The StrykerJS command for one batch of pieces (docs/03-engine.md 3.1 step 4). */
export function strykerCommand(runner: "vitest" | "jest", patterns: readonly string[], concurrency: number, testFiles: readonly string[] = []): string {
  const args = [
    "npx stryker run",
    `--testRunner ${runner}`,
    "--coverageAnalysis perTest",
    // Mutants in code that runs once at import cannot be switched per test: each costs a full suite run.
    "--ignoreStatic",
    "--reporters json",
    `--concurrency ${concurrency}`,
    // Tonight's own tests stay out of the scan, so the "before" rate is the project's own.
    `--ignorePatterns ${shQuote(WORKBENCH_IGNORES.map((p) => `**/${p}`).join(","))}`,
    // One comma-separated list: a repeated --mutate would keep only the last file.
    `--mutate ${shQuote(patterns.join(","))}`,
  ];
  if (testFiles.length > 0) args.push(`--testFiles ${shQuote(testFiles.join(","))}`);
  return args.join(" ");
}

/** The pieces of one file. For a PR (or a later night on main) only its changed lines. */
async function piecesOf(ctx: TargetContext, file: string): Promise<Piece[]> {
  if (!ctx.changedLines) return splitSource(file, await readFile(join(ctx.root, file), "utf8"));
  const ranges = ctx.changedLines.get(file);
  return ranges ? [changedPiece(file, ranges)] : [];
}

/** StrykerJS goes into the checkout once per install of the project's dependencies. */
async function installStryker(ctx: TargetContext, runner: "vitest" | "jest"): Promise<void> {
  const packages = ["@stryker-mutator/core", `@stryker-mutator/${runner}-runner`];
  const present = await Promise.all(
    packages.map((p) => access(join(ctx.root, "node_modules", p, "package.json")).then(() => true, () => false)),
  );
  if (present.every(Boolean)) return;
  const install = await ctx.executor.exec(`npm install --no-save --no-audit --no-fund ${packages.join(" ")}`, {
    cwd: ctx.root,
    timeoutMs: 15 * 60_000,
  });
  if (install.code !== 0) throw new Error(`could not install StrykerJS: ${install.stderr.slice(-400)}`);
}

async function runStryker(ctx: TargetContext, batch: readonly Piece[], testFiles: readonly string[]): Promise<ScannedMutant[]> {
  const runner = detectTestRunner(ctx.dependencies);
  if (!runner) throw new Error("no supported test runner found (vitest or jest) for StrykerJS");
  await installStryker(ctx, runner);
  // A report left by an earlier scan must never be read as this one's.
  await rm(join(ctx.root, STRYKER_REPORT), { force: true });
  const run = await ctx.executor.exec(strykerCommand(runner, mutatePatterns(batch), ctx.scanConcurrency, testFiles), {
    cwd: ctx.root,
    timeoutMs: SCAN_TIMEOUT_MS,
  });
  // StrykerJS exits non-zero when below its mutation threshold; the report is what matters.
  let report: StrykerReport;
  try {
    report = JSON.parse(await readFile(join(ctx.root, STRYKER_REPORT), "utf8")) as StrykerReport;
  } catch {
    throw new Error(`StrykerJS produced no report (exit ${run.code}): ${(run.stderr || run.stdout).slice(-600)}`);
  }
  return parseStrykerReport(report, ctx.settings);
}

export type ScanOutcome = "scanned" | "failed" | "done";

/**
 * Scan the next batch of a category: plant every bug in a few pieces of its files, save the
 * result, and turn the missed ones into jobs. Returns "done" when the whole category is scanned.
 * Work on the jobs happens between batches, so the AI starts after minutes and nothing is scanned
 * that the night has no time for.
 */
export async function scanNextBatch(ctx: TargetContext, category: Category, files: readonly string[]): Promise<ScanOutcome> {
  const { db, recorder } = ctx;
  const existing = new Map((await Q.listServices(db, ctx.targetId)).map((s) => [s.path, s]));
  const all = new Map<string, Piece[]>();
  const open: Piece[][] = [];
  for (const file of files) {
    const service = existing.get(file);
    if (service?.scanned) continue;
    const pieces = await piecesOf(ctx, file);
    all.set(file, pieces);
    const rest = pieces.filter((p) => !service?.scannedPieces.includes(p.key));
    if (rest.length > 0) open.push(rest);
    else {
      const s = await registerService(ctx, file, category);
      await Q.updateService(db, s.id, { scanned: true });
    }
  }
  if (open.length === 0) return "done";

  // Files with tests of their own are scanned with just those, before and apart from files that
  // need every test which loads them.
  const ownTests = await findOwnTests(ctx.root, await trackedFiles(ctx), open.map((p) => p[0]!.path));
  const testsOf = (pieces: readonly Piece[]) => ownTests.get(pieces[0]!.path) ?? [];
  const tested = open.filter((p) => testsOf(p).length > 0);
  const batch = nextBatch(tested.length > 0 ? tested : open);
  const testFiles = [...new Set(batch.flatMap((p) => ownTests.get(p.path) ?? []))];

  await recorder.event("scan.started", { category, files: new Set(batch.map((p) => p.path)).size });
  let scanned: ScannedMutant[];
  try {
    scanned = await runStryker(ctx, batch, testFiles);
  } catch (e) {
    // Before anything was scanned this is a setup problem. Later it is one awkward piece of code,
    // which must not cost the night the tests it already has: leave it out and go on.
    if (![...existing.values()].some((s) => s.scannedPieces.length > 0)) throw e;
    await recorder.event("scan.failed", { category, pieces: mutatePatterns(batch), error: (e as Error).message.slice(-600) });
    for (const file of new Set(batch.map((p) => p.path))) {
      const service = await registerService(ctx, file, category);
      const done = [...service.scannedPieces, ...batch.filter((p) => p.path === file).map((p) => p.key)];
      await Q.updateService(db, service.id, { scannedPieces: done, scanned: (all.get(file) ?? []).every((p) => done.includes(p.key)) });
    }
    return "failed";
  }

  const counts = { mutants: 0, jobs: 0, skipped: { noise: 0, same_line: 0, remembered_verdict: 0 } };
  const remembered = await Q.listVerdictFingerprints(db, ctx.repositoryId);
  for (const file of new Set(batch.map((p) => p.path))) {
    const service = await registerService(ctx, file, category);
    const pieces = batch.filter((p) => p.path === file);
    // One transaction: a kill here leaves the pieces unscanned, never scanned without their jobs.
    await db.transaction(async (tx) => {
      for (const piece of pieces) await savePiece(ctx, tx as unknown as Q.Db, service.id, piece, scanned, remembered, counts);
      const done = [...service.scannedPieces, ...pieces.map((p) => p.key)];
      await Q.updateService(tx as unknown as Q.Db, service.id, {
        scannedPieces: done,
        scanned: (all.get(file) ?? []).every((p) => done.includes(p.key)),
      });
    });
  }
  await recorder.event("scan.done", { category, services: new Set(batch.map((p) => p.path)).size, ...counts });
  return "scanned";
}

async function savePiece(
  ctx: TargetContext,
  db: Q.Db,
  serviceId: string,
  piece: Piece,
  scanned: readonly ScannedMutant[],
  remembered: ReadonlySet<string>,
  counts: { mutants: number; jobs: number; skipped: Record<MutantSkipReason, number> },
): Promise<void> {
  // StrykerJS numbers mutants from zero in every scan, so a part of a file needs its own prefix.
  const idOf = (m: ScannedMutant) => (piece.ranges ? `${piece.key}:${m.strykerId}` : m.strykerId);
  const mutants = new Map(
    scanned.filter((m) => m.path === piece.path && (!piece.ranges || inRanges(m.line, piece.ranges))).map((m) => [idOf(m), m]),
  );
  await Q.insertMutants(
    db,
    [...mutants].map(([strykerId, m]) => ({
      serviceId,
      strykerId,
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
  const stored = await Q.listMutants(db, serviceId);
  const fresh = stored.filter((m) => mutants.has(m.strykerId));
  const plan = planJobs(
    fresh.map((m) => ({
      id: m.id,
      line: m.line,
      statusBefore: m.statusBefore as "killed" | "survived" | "no_coverage",
      priority: m.priority,
      functionName: m.functionName,
      noise: mutants.get(m.strykerId)?.noise ?? false,
      fingerprint: m.fingerprint,
    })),
    remembered,
  );
  for (const s of plan.skipped) await Q.setMutantSkip(db, s.id, s.reason);
  const created = await Q.insertJobs(
    db,
    plan.jobs.map((j) => ({ targetId: ctx.targetId, serviceId, mutantIds: j.mutantIds, queue: j.queue, status: "pending" })),
  );

  // Totals cover every piece so far. Noise is left out of the catch rate, so the headline
  // percentage is honest (ADR-0012).
  const noise = new Set(plan.skipped.filter((s) => s.reason === "noise").map((s) => s.id));
  const countable = stored.filter((m) => m.skipReason !== "noise" && !noise.has(m.id));
  const caughtBefore = countable.filter((m) => m.statusBefore === "killed").length;
  await Q.updateService(db, serviceId, { mutantsTotal: countable.length, caughtBefore, caughtAfter: caughtBefore });

  counts.mutants += fresh.length;
  counts.jobs += created.length;
  for (const k of Object.keys(plan.skipCounts) as MutantSkipReason[]) counts.skipped[k] += plan.skipCounts[k];
}

export async function trackedFiles(ctx: TargetContext): Promise<string[]> {
  return (await ctx.git.run("ls-files -z")).split("\0").filter(Boolean);
}

async function registerService(ctx: TargetContext, path: string, category: Category) {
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
