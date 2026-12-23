import { access, mkdir, readFile, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import * as Q from "@saboteur/db";
import { BUGS_PER_FILE, BUGS_PER_PR, byCodeUnit, type Category, type RepoSettings } from "@saboteur/shared";
import { shQuote } from "../exec/executor.ts";
import { noiseContext } from "../mutants/analyze.ts";
import { parseStrykerReport, type ScannedMutant, type StrykerReport } from "../mutants/stryker-report.ts";
import { StopRequested, type TargetContext } from "./context.ts";
import { AiInfraError } from "../ai/client.ts";
import { amountOfLogic, type RealisticBug } from "../mutants/realistic.ts";
import { findOwnTests, findTestsThatLoad } from "./own-tests.ts";
import { atSpot, chooseBugs, findSpots, mutatePatterns, spotsOfPass, type Spot } from "./focus.ts";
import { askTests, inventBugs, onlyCompiling } from "./plant-bugs.ts";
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

/** Decisions of one file that get StrykerJS bugs in one pass over the code. */
export const SPOTS_PER_PASS = 8;
/** Files StrykerJS scans together, sharing its first test run. */
const FILES_PER_SCAN = 6;
/** Files the AI invents bugs for at the same time. */
export const FILES_PER_PLANTING = 3;
/** One pass by the AI for this much logic (calls, calculations, branches), within limits. */
const LOGIC_PER_PASS = 40;
const MOST_PASSES = 8;
/** A file with less logic than this only holds data, types or a one-line helper. */
const LEAST_LOGIC = 3;

/** A source file worth planting bugs in. */
export interface FocusFile {
  path: string;
  category: Category;
  /** Files with more of it go first. */
  weight: number;
  /** How often the file is visited before it counts as done. */
  passes: number;
  /** Where StrykerJS may plant; empty when the AI invents the bugs. */
  spots: Spot[];
  /** Tests that import it directly; empty when only other code's tests reach it. */
  ownTests: string[];
  /** Every test that loads it, the closest first. Only filled in for the AI's bugs. */
  tests: string[];
}

/**
 * The files of a target with logic in them, in the order they are worked: category by category as
 * in the settings, the file with the most logic first. A file belongs to the first category that
 * matches it. For a PR (or a later night on main) only changed lines count.
 */
export async function focusFiles(ctx: TargetContext): Promise<FocusFile[]> {
  const noise = noiseContext(ctx.settings);
  const byAi = ctx.bugPlanter === "ai";
  const seen = new Set<string>();
  const out: FocusFile[] = [];
  for (const { category, pattern } of ctx.settings.categories) {
    const files: FocusFile[] = [];
    for (const path of await listCategoryFiles(ctx, pattern)) {
      if (seen.has(path)) continue;
      seen.add(path);
      const changed = ctx.changedLines ? (ctx.changedLines.get(path) ?? []) : null;
      const source = await readFile(join(ctx.root, path), "utf8");
      const spots = byAi ? [] : findSpots(path, source, noise, changed);
      const weight = byAi ? amountOfLogic(path, source, changed) : spots.length;
      if (weight < (byAi && !changed ? LEAST_LOGIC : 1)) continue;
      const passes = byAi ? Math.min(MOST_PASSES, Math.ceil(weight / LOGIC_PER_PASS)) : Math.ceil(weight / SPOTS_PER_PASS);
      // A PR is only its changed lines, checked once.
      files.push({ path, category, weight, passes: ctx.targetKind === "pr" ? 1 : passes, spots, ownTests: [], tests: [] });
    }
    out.push(...files.sort((a, b) => b.weight - a.weight || byCodeUnit(a.path, b.path)));
  }
  const tracked = await trackedFiles(ctx);
  const paths = out.map((f) => f.path);
  const own = await findOwnTests(ctx.root, tracked, paths);
  const all = byAi ? await findTestsThatLoad(ctx.root, tracked, paths) : new Map<string, string[]>();
  return out.map((f) => ({ ...f, ownTests: own.get(f.path) ?? [], tests: all.get(f.path) ?? [] }));
}

export type ScanOutcome = "scanned" | "failed" | "done";

const passKey = (pass: number) => `pass-${pass + 1}`;

export interface Todo {
  file: FocusFile;
  pass: number;
  serviceId: string | null;
}

interface PassCounts {
  mutants: number;
  missed: number;
  jobs: number;
}

/** What one pass over one file found. A file that is missing from the results failed. */
interface PassResult {
  bugs: (ScannedMutant & Partial<Pick<RealisticBug, "description" | "example">>)[];
  /** The missed bugs worth a test, at most `max`. */
  choose(missed: readonly ScannedMutant[], max: number): ScannedMutant[];
  /** Nothing is left to find in this file. */
  exhausted: boolean;
}

/**
 * Plant bugs in the next few files, save which ones the project's tests miss, and turn the best of
 * those into jobs. Every file gets one pass before any gets a second, so the night covers the whole
 * project first and then goes deeper. Returns "done" when nothing is left.
 */
export async function scanNextBatch(ctx: TargetContext, files: readonly FocusFile[]): Promise<ScanOutcome> {
  const { recorder } = ctx;
  const now = await lowestPass(ctx, files);
  if (now.length === 0) return "done";
  const pass = now[0]!.pass;
  // Files with tests of their own come apart from files that need every test which loads them.
  const tested = now.filter((t) => t.file.ownTests.length > 0);
  const byAi = ctx.bugPlanter === "ai";
  const batch = (tested.length > 0 && !byAi ? tested : now).slice(0, byAi ? FILES_PER_PLANTING : FILES_PER_SCAN);

  await recorder.event("scan.started", { category: batch[0]!.file.category, files: batch.length, names: batch.map((t) => t.file.path), pass: pass + 1 });
  const results = byAi ? await plantByAi(ctx, batch) : await plantByStryker(ctx, batch, !(await Q.listServices(ctx.db, ctx.targetId)).some((s) => s.scannedPieces.length > 0));

  const counts = { mutants: 0, missed: 0, jobs: 0 };
  for (const todo of batch) await saveResult(ctx, todo, results.get(todo.file.path), counts);
  await recorder.event("scan.done", { category: batch[0]!.file.category, services: results.size, names: [...results.keys()], pass: pass + 1, ...counts });
  return results.size === 0 ? "failed" : "scanned";
}

/** The files that still have a pass to do, only those with the fewest passes done, in work order. */
async function lowestPass(ctx: TargetContext, files: readonly FocusFile[], leaveOut: ReadonlySet<string> = new Set()): Promise<Todo[]> {
  const services = new Map((await Q.listServices(ctx.db, ctx.targetId)).map((s) => [s.path, s]));
  const open: Todo[] = [];
  for (const file of files) {
    const service = services.get(file.path);
    if (service?.scanned || leaveOut.has(file.path)) continue;
    open.push({ file, pass: service?.scannedPieces.length ?? 0, serviceId: service?.id ?? null });
  }
  const pass = Math.min(...open.map((t) => t.pass));
  return open.filter((t) => t.pass === pass);
}

/** Save one file's pass. Without a result the file failed and is not visited again. */
async function saveResult(ctx: TargetContext, todo: Todo, result: PassResult | undefined, counts: PassCounts): Promise<void> {
  const remembered = await Q.listVerdictFingerprints(ctx.db, ctx.repositoryId);
  const service = await registerService(ctx, todo.file);
  const allowed = await jobsAllowed(ctx);
  // One transaction: a kill here leaves the file unscanned, never scanned without its jobs.
  await ctx.db.transaction(async (tx) => {
    const inTx = tx as unknown as Q.Db;
    if (result) await savePass(ctx, inTx, service.id, todo, result, remembered, allowed, counts);
    await Q.updateService(inTx, service.id, {
      scannedPieces: [...service.scannedPieces, passKey(todo.pass)],
      scanned: !result || result.exhausted || todo.pass + 1 >= todo.file.passes,
    });
  });
}

// ---- the AI's bugs, one file at a time, for a target with lanes ---------------------------------

/** A file whose bugs are invented and wait for a lane to show them to the project's tests. */
export interface Planted {
  todo: Todo;
  bugs: RealisticBug[];
}

/** The next file to invent bugs for, leaving out the ones between two steps. */
export async function nextToPlant(ctx: TargetContext, files: readonly FocusFile[], inFlight: ReadonlySet<string>): Promise<Todo | undefined> {
  return (await lowestPass(ctx, files, inFlight))[0];
}

/** Invent one file's bugs. Null when the answer was no use: the file is left out. */
export async function plantOne(ctx: TargetContext, todo: Todo): Promise<Planted | null> {
  const { file, pass } = todo;
  await ctx.recorder.event("scan.started", { category: file.category, files: 1, names: [file.path], pass: pass + 1 });
  try {
    return { todo, bugs: await inventBugs(ctx, file, todo.serviceId, pass) };
  } catch (e) {
    if (!isFileProblem(e)) throw e;
    await leaveOut(ctx, file.path, e);
    await saveResult(ctx, todo, undefined, { mutants: 0, missed: 0, jobs: 0 });
    return null;
  }
}

/** Show a file's bugs to the project's tests in `lane`'s own checkout, and save the missed ones as jobs. */
export async function checkPlanted(lane: TargetContext, { todo, bugs }: Planted): Promise<void> {
  const { file, pass } = todo;
  const counts = { mutants: 0, missed: 0, jobs: 0 };
  let result: PassResult | undefined;
  try {
    result = resultOfAi(await askTests(lane, file, await onlyCompiling(lane, bugs)));
  } catch (e) {
    if (!isFileProblem(e)) throw e;
    await leaveOut(lane, file.path, e);
  }
  await saveResult(lane, todo, result, counts);
  if (!result) return;
  await lane.recorder.event("scan.done", { category: file.category, services: 1, names: [file.path], pass: pass + 1, ...counts });
  if (counts.jobs === 0) await lane.recorder.event("service.done", { service: file.path });
}

/** Everything but a stop and a broken connection to the AI is about this one file. */
const isFileProblem = (e: unknown): boolean => !(e instanceof StopRequested || e instanceof AiInfraError);

/** The AI ranks its bugs by the harm they do, so the first missed ones are the ones to work. */
const resultOfAi = (bugs: RealisticBug[]): PassResult => ({ bugs, choose: (missed, max) => missed.slice(0, max), exhausted: bugs.length === 0 });

/** One awkward file must not cost the others their turn: it is left out, and the log says why. */
const leaveOut = (ctx: TargetContext, file: string, error: unknown) =>
  ctx.recorder.event("scan.failed", { targetId: ctx.targetId, file, error: (error as Error).message.slice(-600) });

/** The AI invents the bugs of several files at once; then the project's tests see them one by one. */
async function plantByAi(ctx: TargetContext, batch: readonly Todo[]): Promise<Map<string, PassResult>> {
  const invented = await Promise.allSettled(batch.map((t) => inventBugs(ctx, t.file, t.serviceId, t.pass)));
  const results = new Map<string, PassResult>();
  for (const [i, answer] of invented.entries()) {
    const { file } = batch[i] as Todo;
    try {
      if (answer.status === "rejected") throw answer.reason;
      results.set(file.path, resultOfAi(await askTests(ctx, file, await onlyCompiling(ctx, answer.value))));
    } catch (e) {
      if (!isFileProblem(e)) throw e;
      await leaveOut(ctx, file.path, e);
    }
  }
  return results;
}

/** One StrykerJS run for the whole batch, at each file's most important decisions. */
async function plantByStryker(ctx: TargetContext, batch: readonly Todo[], first: boolean): Promise<Map<string, PassResult>> {
  const spotsOf = new Map(batch.map((t) => [t.file.path, spotsOfPass(t.file.spots, t.pass, SPOTS_PER_PASS)]));
  const spots = (t: Todo) => spotsOf.get(t.file.path) ?? [];
  const scan = (todos: readonly Todo[]) =>
    runStryker(
      ctx,
      todos.flatMap((t) => mutatePatterns(t.file.path, spots(t))),
      [...new Set(todos.flatMap((t) => t.file.ownTests))],
    );
  const results = new Map<string, PassResult>();
  const keep = (todos: readonly Todo[], scanned: readonly ScannedMutant[]) => {
    for (const t of todos) {
      results.set(t.file.path, {
        bugs: scanned.filter((m) => m.path === t.file.path && atSpot(m, spots(t))),
        choose: (missed, max) => chooseBugs(missed, spots(t), max),
        exhausted: false,
      });
    }
  };
  try {
    keep(batch, await scan(batch));
  } catch (e) {
    // Before anything was scanned this is a setup problem. Later it is one awkward file: scan them
    // one by one and leave out the one that fails.
    if (first) throw e;
    for (const todo of batch) {
      try {
        if (batch.length === 1) throw e;
        keep([todo], await scan([todo]));
      } catch (one) {
        await leaveOut(ctx, todo.file.path, one);
      }
    }
  }
  return results;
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
  result: PassResult,
  remembered: ReadonlySet<string>,
  allowed: number,
  counts: PassCounts,
): Promise<void> {
  // StrykerJS numbers mutants from zero in every scan, so each pass needs its own prefix.
  const idOf = (m: ScannedMutant) => `${passKey(todo.pass)}:${m.strykerId}`;
  const mine = result.bugs;
  const missed = mine.filter((m) => m.status !== "killed");
  const fresh = missed.filter((m) => !m.noise && !remembered.has(m.fingerprint));
  const chosen = result.choose(fresh, allowed);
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
      description: m.description ?? null,
      example: m.example ?? null,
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
