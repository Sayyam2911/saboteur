import { readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import * as Q from "@saboteur/db";
import { MAX_TRIES } from "@saboteur/shared";
import { AiOutputError } from "../ai/client.ts";
import { INSTRUCTIONS, buildMergerPack } from "../ai/prompts.ts";
import type { MergerResult } from "../ai/roles.ts";
import { shQuote, trimOutput } from "../exec/executor.ts";
import { buildTestCommand, changedPaths, snapshotTree, type TreeSnapshot } from "../judge/judge.ts";
import { testsOf } from "../judge/static.ts";
import { PlantError, withPlantedMutant, type PlantSpec } from "../mutants/plant.ts";
import { buildSourceMap, toOffset } from "../mutants/analyze.ts";
import type { TargetContext } from "./context.ts";
import { retryInfra } from "./job.ts";
import { isWorkbenchFile, readIfExists, realTestFileFor, restoreWorkbench, writeWorkbench } from "./workbench.ts";

type ServiceRow = Awaited<ReturnType<typeof Q.listServices>>[number];
type TestRow = Awaited<ReturnType<typeof Q.listTests>>[number];

export interface MergeOutcome {
  service: string;
  file: string;
  merged: string[];
  unmerged: string[];
  reason?: string;
}

/** The git HEAD version of a file ("" when the file is new). */
async function committedVersion(ctx: TargetContext, rel: string): Promise<string> {
  const res = await ctx.git.tryRun(`show ${shQuote(`HEAD:${rel}`)}`);
  return res.code === 0 ? res.stdout : "";
}

async function revertFile(ctx: TargetContext, rel: string, existedBefore: boolean): Promise<void> {
  if (existedBefore) await ctx.git.run(`checkout -q -- ${shQuote(rel)}`);
  else await rm(join(ctx.root, rel), { force: true });
}

/** Where and how to plant one stored mutant in the checkout. */
export async function specFor(ctx: TargetContext, service: ServiceRow, mutantId: string | null): Promise<PlantSpec | null> {
  if (!mutantId) return null;
  const [m] = await Q.getMutantsByIds(ctx.db, [mutantId]);
  if (!m) return null;
  const file = join(ctx.root, service.path);
  const map = buildSourceMap(await readFile(file, "utf8"));
  return {
    file,
    start: toOffset(map, m.line, m.column),
    end: toOffset(map, m.endLine, m.endColumn),
    original: m.original,
    replacement: m.replacement,
  };
}

/**
 * The merge check (docs/03-engine.md 3.6), in plain code: only the real test file changed, the
 * author's existing tests were only added to, every accepted test moved, the file's tests pass,
 * and each moved test still catches its bug. The whole suite runs once, after every file is merged.
 */
export async function checkMerge(
  ctx: TargetContext,
  service: ServiceRow,
  realFile: string,
  moved: TestRow[],
  before: TreeSnapshot,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const after = await snapshotTree(ctx.root, ctx.executor);
  const touched = changedPaths(before, after).filter((p) => p !== realFile && !isWorkbenchFile(p));
  if (touched.length > 0) return { ok: false, reason: `Changed files other than ${realFile}: ${touched.join(", ")}.` };

  const content = await readIfExists(join(ctx.root, realFile));
  if (!content) return { ok: false, reason: `${realFile} was not written.` };
  const originalTests = testsOf(realFile, await committedVersion(ctx, realFile));
  const nowByName = new Map(testsOf(realFile, content).map((t) => [t.name, t]));
  const lf = (s: string | undefined) => s?.replace(/\r\n/g, "\n");
  for (const t of originalTests) {
    if (lf(nowByName.get(t.name)?.text) !== lf(t.text)) {
      return { ok: false, reason: `The existing test "${t.name}" was changed or removed. Existing tests may only be added to.` };
    }
  }
  const missing = moved.filter((t) => !nowByName.has(t.name)).map((t) => t.name);
  if (missing.length > 0) return { ok: false, reason: `These accepted tests are missing from ${realFile}: ${missing.join("; ")}.` };

  const suite = await ctx.executor.exec(buildTestCommand(ctx.testCommand, realFile), { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs });
  if (suite.code !== 0) {
    return { ok: false, reason: `The tests in ${realFile} fail:\n${trimOutput([suite.stderr, suite.stdout].filter((s) => s.trim()).join("\n"))}` };
  }

  for (const t of moved) {
    const spec = await specFor(ctx, service, t.mutantId);
    if (!spec) continue;
    let res;
    try {
      res = await withPlantedMutant(spec, () =>
        ctx.executor.exec(buildTestCommand(ctx.testCommand, realFile, t.name), { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs }),
      );
    } catch (e) {
      if (e instanceof PlantError) continue; // an infrastructure problem, not the test's fault
      throw e;
    }
    if (res.code === 0) return { ok: false, reason: `The moved test "${t.name}" no longer catches its bug.` };
  }
  return { ok: true };
}

/** Merge one service's accepted tests into its real test file, in this checkout only. */
async function mergeService(ctx: TargetContext, service: ServiceRow): Promise<MergeOutcome | null> {
  const { db, recorder } = ctx;
  const live = await Q.listTests(db, { serviceId: service.id, states: ["workbench"] });
  if (live.length === 0 || !service.workbenchPath) return null;
  const existingFile = service.testFilePath && (await readIfExists(join(ctx.root, service.testFilePath))) ? service.testFilePath : null;
  const realFile = existingFile ?? realTestFileFor(service.workbenchPath);
  const outcome: MergeOutcome = { service: service.path, file: realFile, merged: [], unmerged: [] };

  const markMerged = async () => {
    outcome.merged = live.map((t) => t.name);
    await rm(join(ctx.root, service.workbenchPath as string), { force: true });
    await recorder.event("merge.done", { service: service.path, file: realFile, tests: outcome.merged });
  };

  // No real test file: the workbench is renamed to the project's usual name.
  if (!existingFile) {
    const before = await snapshotTree(ctx.root, ctx.executor);
    await rename(join(ctx.root, service.workbenchPath), join(ctx.root, realFile));
    const check = await checkMerge(ctx, service, realFile, live, before);
    if (check.ok) {
      await markMerged();
      return outcome;
    }
    await rename(join(ctx.root, realFile), join(ctx.root, service.workbenchPath));
    outcome.reason = check.reason;
    await recorder.event("merge.failed", { service: service.path, reason: check.reason, tries: 1 });
    for (const t of live) await Q.updateTest(db, t.id, { state: "unmerged" });
    outcome.unmerged = live.map((t) => t.name);
    await rm(join(ctx.root, service.workbenchPath), { force: true });
    return outcome;
  }

  let previousFailure: string | undefined;
  for (let tryNo = 1; tryNo <= MAX_TRIES; tryNo++) {
    const before = await snapshotTree(ctx.root, ctx.executor);
    try {
      const res = await retryInfra(ctx, "merger", () =>
        ctx.ai.run({
          role: "merger",
          instructions: INSTRUCTIONS.merger,
          pack: buildMergerPack({
            servicePath: service.path,
            realTestFile: realFile,
            realTestFileExists: true,
            workbenchPath: service.workbenchPath as string,
            testNames: live.map((t) => t.name),
            testCommand: ctx.testCommand,
            previousFailure,
          }),
          cwd: ctx.root,
          writablePaths: [realFile],
          timeoutSec: ctx.aiTimeoutSec,
        }),
      );
      void (res.output as unknown as MergerResult);
    } catch (e) {
      if (!(e instanceof AiOutputError)) throw e;
      previousFailure = e.message;
      await revertFile(ctx, realFile, true);
      await recorder.event("merge.try", { service: service.path, tryNo, ok: false, reason: e.message });
      continue;
    }
    const check = await checkMerge(ctx, service, realFile, live, before);
    await recorder.event("merge.try", { service: service.path, tryNo, ok: check.ok, reason: check.ok ? null : check.reason });
    if (check.ok) {
      await markMerged();
      return outcome;
    }
    previousFailure = check.reason;
    // Put the real test file and any stray changes back before the next try.
    for (const rel of changedPaths(before, await snapshotTree(ctx.root, ctx.executor))) {
      if (isWorkbenchFile(rel)) continue;
      const tracked = await ctx.git.tryRun(`ls-files --error-unmatch -- ${shQuote(rel)}`);
      if (tracked.code === 0) await ctx.git.run(`checkout -q -- ${shQuote(rel)}`);
      else await rm(join(ctx.root, rel), { force: true });
    }
  }

  // Three failed merges: the tests are not pushed; they stay in the database (ADR-0006).
  for (const t of live) await Q.updateTest(db, t.id, { state: "unmerged" });
  outcome.unmerged = live.map((t) => t.name);
  outcome.reason = previousFailure;
  await rm(join(ctx.root, service.workbenchPath), { force: true });
  await recorder.event("merge.failed", { service: service.path, reason: previousFailure ?? "", tries: MAX_TRIES });
  return outcome;
}

/** The files of the new tests that a failing run names in its output. */
const namedIn = (output: string, merges: readonly MergeOutcome[]) => merges.filter((m) => output.includes(m.file));

/**
 * Merge every file of the target, one per lane at a time, and collect the results in the target's
 * own checkout. Then the whole suite runs once with everything in it: a merged file that breaks it
 * is taken out again.
 */
export async function mergeTarget(ctx: TargetContext, lanes: readonly TargetContext[] = [ctx]): Promise<MergeOutcome[]> {
  const { db, recorder } = ctx;
  const live = new Set((await Q.listTests(db, { targetId: ctx.targetId, states: ["workbench"] })).map((t) => t.serviceId));
  const queue = (await Q.listServices(db, ctx.targetId)).filter((s) => live.has(s.id));
  const out: MergeOutcome[] = [];
  const rowsOf = new Map<MergeOutcome, string[]>();

  // Two source files can share one real test file: those are merged one after the other.
  const taken = new Map<string, Promise<unknown>>();
  let saving: Promise<unknown> = Promise.resolve();
  const mergeIn = async (lane: TargetContext, service: ServiceRow) => {
    await restoreWorkbench(db, lane.root, service);
    const tests = await Q.listTests(db, { serviceId: service.id, states: ["workbench"] });
    const realFile = service.testFilePath;
    if (lane !== ctx && realFile) {
      const content = await readIfExists(join(ctx.root, realFile));
      if (content) {
        await writeWorkbench(lane.root, realFile, content);
        await lane.git.add([realFile]); // what a failed try goes back to
      }
    }
    const outcome = await mergeService(lane, service);
    if (!outcome) return;
    if (outcome.merged.length > 0) {
      const content = await readIfExists(join(lane.root, outcome.file));
      await writeWorkbench(ctx.root, outcome.file, content);
      // One `git add` at a time: git locks its index.
      saving = saving.then(() => ctx.git.add([outcome.file]));
      await saving;
      for (const t of tests) await Q.updateTest(db, t.id, { state: "merged", mergedInto: outcome.file });
      await recorder.event("merge.done", { service: service.path, file: outcome.file, tests: outcome.merged });
    }
    rowsOf.set(outcome, tests.map((t) => t.id));
    out.push(outcome);
  };
  const settled = await Promise.allSettled(
    lanes.map(async (lane) => {
      for (let service = queue.shift(); service; service = queue.shift()) {
        const key = service.testFilePath ?? service.path;
        const mine = (taken.get(key) ?? Promise.resolve()).then(() => mergeIn(lane, service as ServiceRow));
        taken.set(key, mine.catch(() => {}));
        await mine;
      }
    }),
  );
  const failed = settled.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;

  const takeOut = async (m: MergeOutcome, reason: string) => {
    const tracked = (await ctx.git.tryRun(`cat-file -e ${shQuote(`HEAD:${m.file}`)}`)).code === 0;
    if (tracked) await ctx.git.run(`checkout -q HEAD -- ${shQuote(m.file)}`);
    else await ctx.git.run(`rm -q -f --ignore-unmatch -- ${shQuote(m.file)}`);
    // Every merge into this file goes with it.
    for (const other of out.filter((o) => o.file === m.file)) {
      for (const id of rowsOf.get(other) ?? []) await Q.updateTest(db, id, { state: "unmerged", mergedInto: null });
      other.unmerged = [...other.unmerged, ...other.merged];
      other.merged = [];
      other.reason = reason;
      await recorder.event("merge.failed", { service: other.service, reason, tries: 1 });
    }
  };
  for (;;) {
    const merged = out.filter((m) => m.merged.length > 0);
    if (merged.length === 0) return out;
    const suite = await ctx.executor.exec(ctx.testCommand, { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs });
    if (suite.code === 0) return out;
    const output = [suite.stderr, suite.stdout].join("\n");
    // Vitest may name passing files too, so each suspect also has to fail when run by itself.
    let removed = 0;
    for (const m of namedIn(output, merged)) {
      if (m.merged.length === 0) continue;
      const alone = await ctx.executor.exec(buildTestCommand(ctx.testCommand, m.file), { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs });
      if (alone.code === 0) continue;
      await takeOut(m, "the whole test suite fails with these tests in it");
      removed++;
    }
    if (removed > 0) continue;
    const again = await ctx.executor.exec(ctx.testCommand, { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs });
    if (again.code === 0) return out; // the first failure was a fluke
    for (const m of merged) if (m.merged.length > 0) await takeOut(m, `the whole test suite fails: ${trimOutput(output, 600)}`);
  }
}
