import { access, mkdir, readFile, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import * as Q from "@saboteur/db";
import { BUGS_PER_FILE, BUGS_PER_PR, byCodeUnit, type Category, type RepoSettings } from "@saboteur/shared";
import { shQuote } from "../exec/executor.ts";
import { noiseContext } from "../mutants/analyze.ts";
import { parseStrykerReport, type ScannedMutant, type StrykerReport } from "../mutants/stryker-report.ts";
import type { TargetContext } from "./context.ts";
import { findOwnTests } from "./own-tests.ts";
import { atSpot, chooseBugs, findSpots, mutatePatterns, spotsOfPass, type Spot } from "./focus.ts";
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
  const wanted = [".saboteur/", ".stryker-tmp/", "reports/mutation/", ".scannerwork/", ...WORKBENCH_IGNORES].filter((l) => !current.includes(l));
  if (wanted.length > 0) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}${wanted.join("\n")}\n`);
  }
}

/** The StrykerJS command for one batch of files (docs/03-engine.md 3.1 step 4). */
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

async function runStryker(ctx: TargetContext, patterns: readonly string[], testFiles: readonly string[]): Promise<ScannedMutant[]> {
  const runner = detectTestRunner(ctx.dependencies);
  if (!runner) throw new Error("no supported test runner found (vitest or jest) for StrykerJS");
  await installStryker(ctx, runner);
  // A report left by an earlier scan must never be read as this one's.
  await rm(join(ctx.root, STRYKER_REPORT), { force: true });
  const run = await ctx.executor.exec(strykerCommand(runner, patterns, ctx.scanConcurrency, testFiles), {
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

/** Decisions of one file that get bugs planted in one pass over the code. */
export const SPOTS_PER_PASS = 8;
/** Files scanned together, sharing StrykerJS's first test run. */
const FILES_PER_SCAN = 6;

/** A source file worth scanning, with every place in it a bug could go. */
export interface FocusFile {
  path: string;
  category: Category;
  spots: Spot[];
  /** Tests that import it directly; empty when only other code's tests reach it. */
  ownTests: string[];
}

/**
 * The files of a target that make decisions, in the order they are worked: category by category as
 * in the settings, the file with the most decisions first. A file belongs to the first category
 * that matches it. For a PR (or a later night on main) only decisions on changed lines count.
 */
export async function focusFiles(ctx: TargetContext): Promise<FocusFile[]> {
  const noise = noiseContext(ctx.settings);
  const seen = new Set<string>();
  const out: FocusFile[] = [];
  for (const { category, pattern } of ctx.settings.categories) {
    const files: FocusFile[] = [];
    for (const path of await listCategoryFiles(ctx, pattern)) {
      if (seen.has(path)) continue;
      seen.add(path);
      const changed = ctx.changedLines ? (ctx.changedLines.get(path) ?? []) : null;
      const spots = findSpots(path, await readFile(join(ctx.root, path), "utf8"), noise, changed);
      if (spots.length > 0) files.push({ path, category, spots, ownTests: [] });
    }
    out.push(...files.sort((a, b) => b.spots.length - a.spots.length || byCodeUnit(a.path, b.path)));
  }
  const own = await findOwnTests(ctx.root, await trackedFiles(ctx), out.map((f) => f.path));
  return out.map((f) => ({ ...f, ownTests: own.get(f.path) ?? [] }));
}

export type ScanOutcome = "scanned" | "failed" | "done";

const passKey = (pass: number) => `pass-${pass + 1}`;

interface Todo {
  file: FocusFile;
  pass: number;
  spots: Spot[];
}

/**
 * Scan the next few files: plant bugs at each file's most important decisions, save the result,
 * and turn the best of the missed ones into jobs. Every file gets one pass before any gets a
 * second, so the night covers the whole project first and then goes deeper. Returns "done" when
 * nothing is left to scan.
 */
export async function scanNextBatch(ctx: TargetContext, files: readonly FocusFile[]): Promise<ScanOutcome> {
  const { db, recorder } = ctx;
  const services = new Map((await Q.listServices(db, ctx.targetId)).map((s) => [s.path, s]));
  const open: Todo[] = [];
  for (const file of files) {
    const service = services.get(file.path);
    if (service?.scanned) continue;
    const pass = service?.scannedPieces.length ?? 0;
    open.push({ file, pass, spots: spotsOfPass(file.spots, pass, SPOTS_PER_PASS) });
  }
  if (open.length === 0) return "done";
  const pass = Math.min(...open.map((t) => t.pass));
  const now = open.filter((t) => t.pass === pass);
  // Files with tests of their own are scanned with just those, apart from files that need every
  // test which loads them.
  const tested = now.filter((t) => t.file.ownTests.length > 0);
  const batch = (tested.length > 0 ? tested : now).slice(0, FILES_PER_SCAN);

  await recorder.event("scan.started", { category: batch[0]!.file.category, files: batch.length, pass: pass + 1 });
  const scan = (todos: readonly Todo[]) =>
    runStryker(
      ctx,
      todos.flatMap((t) => mutatePatterns(t.file.path, t.spots)),
      [...new Set(todos.flatMap((t) => t.file.ownTests))],
    );
  let scanned: ScannedMutant[] = [];
  let failed: string[] = [];
  try {
    scanned = await scan(batch);
  } catch (e) {
    // Before anything was scanned this is a setup problem. Later it is one awkward file, which must
    // not cost the others their turn: scan them one by one and leave out the one that fails.
    if (![...services.values()].some((s) => s.scannedPieces.length > 0)) throw e;
    for (const todo of batch) {
      try {
        if (batch.length === 1) throw e;
        scanned.push(...(await scan([todo])));
      } catch (one) {
        failed = [...failed, todo.file.path];
        await recorder.event("scan.failed", { file: todo.file.path, error: (one as Error).message.slice(-600) });
      }
    }
  }

  const counts = { mutants: 0, missed: 0, jobs: 0 };
  const remembered = await Q.listVerdictFingerprints(db, ctx.repositoryId);
  for (const todo of batch) {
    const service = await registerService(ctx, todo.file);
    const skip = failed.includes(todo.file.path);
    const allowed = await jobsAllowed(ctx);
    // One transaction: a kill here leaves the file unscanned, never scanned without its jobs.
    await db.transaction(async (tx) => {
      const inTx = tx as unknown as Q.Db;
      if (!skip) await savePass(ctx, inTx, service.id, todo, scanned, remembered, allowed, counts);
      await Q.updateService(inTx, service.id, {
        scannedPieces: [...service.scannedPieces, passKey(todo.pass)],
        // A PR is only its changed lines, checked once.
        scanned: skip || ctx.targetKind === "pr" || (todo.pass + 1) * SPOTS_PER_PASS >= todo.file.spots.length,
      });
    });
  }
  await recorder.event("scan.done", { category: batch[0]!.file.category, services: batch.length - failed.length, pass: pass + 1, ...counts });
  return failed.length === batch.length ? "failed" : "scanned";
}

/** How many bugs of one file may go to the AI now. A PR also has a limit for the whole of it. */
async function jobsAllowed(ctx: TargetContext): Promise<number> {
  if (ctx.targetKind === "main") return BUGS_PER_FILE;
  return Math.max(0, BUGS_PER_PR - (await Q.listJobs(ctx.db, ctx.targetId)).length);
}

async function savePass(
  ctx: TargetContext,
  db: Q.Db,
  serviceId: string,
  todo: Todo,
  scanned: readonly ScannedMutant[],
  remembered: ReadonlySet<string>,
  allowed: number,
  counts: { mutants: number; missed: number; jobs: number },
): Promise<void> {
  // StrykerJS numbers mutants from zero in every scan, so each pass needs its own prefix.
  const idOf = (m: ScannedMutant) => `${passKey(todo.pass)}:${m.strykerId}`;
  const mine = scanned.filter((m) => m.path === todo.file.path && atSpot(m, todo.spots));
  const missed = mine.filter((m) => m.status !== "killed");
  const fresh = missed.filter((m) => !m.noise && !remembered.has(m.fingerprint));
  const chosen = chooseBugs(fresh, todo.spots, allowed);
  const skipReason = (m: ScannedMutant) => {
    if (m.status === "killed") return null;
    if (m.noise) return "noise";
    return remembered.has(m.fingerprint) ? "remembered_verdict" : null;
  };
  await Q.insertMutants(
    db,
    mine.map((m) => ({
      serviceId,
      strykerId: idOf(m),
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
      skipReason: skipReason(m),
    })),
  );
  const stored = await Q.listMutants(db, serviceId);
  const rowOf = new Map(stored.map((m) => [m.strykerId, m]));
  const created = await Q.insertJobs(
    db,
    chosen.map((m) => ({
      targetId: ctx.targetId,
      serviceId,
      mutantIds: [rowOf.get(idOf(m))!.id],
      queue: m.status === "no_coverage" ? "no_coverage" : "survived",
      status: "pending",
    })),
  );

  // Totals cover every pass so far. Noise is left out of the catch rate, so the headline
  // percentage is honest (ADR-0012).
  const countable = stored.filter((m) => m.skipReason !== "noise");
  const caughtBefore = countable.filter((m) => m.statusBefore === "killed").length;
  await Q.updateService(db, serviceId, { mutantsTotal: countable.length, caughtBefore, caughtAfter: caughtBefore });

  counts.mutants += mine.length;
  counts.missed += fresh.length;
  counts.jobs += created.length;
}

export async function trackedFiles(ctx: TargetContext): Promise<string[]> {
  return (await ctx.git.run("ls-files -z")).split("\0").filter(Boolean);
}

async function registerService(ctx: TargetContext, { path, category }: FocusFile) {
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
