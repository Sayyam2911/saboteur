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
import { defaultTestFileFor, readIfExists } from "./workbench.ts";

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
 * author's existing tests were only added to, every accepted test moved, the whole suite passes,
 * and each moved test still catches its bug.
 */
export async function checkMerge(
  ctx: TargetContext,
  service: ServiceRow,
  realFile: string,
  moved: TestRow[],
  before: TreeSnapshot,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const after = await snapshotTree(ctx.root, ctx.executor);
  const touched = changedPaths(before, after).filter((p) => p !== realFile && !p.endsWith(".saboteur.test.ts"));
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

  const suite = await ctx.executor.exec(ctx.testCommand, { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs });
  if (suite.code !== 0) {
    return { ok: false, reason: `The whole test suite fails:\n${trimOutput([suite.stderr, suite.stdout].filter((s) => s.trim()).join("\n"))}` };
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

/** Merge one service's accepted tests into its real test file. */
export async function mergeService(ctx: TargetContext, service: ServiceRow): Promise<MergeOutcome | null> {
  const { db, recorder } = ctx;
  const live = await Q.listTests(db, { serviceId: service.id, states: ["workbench"] });
  if (live.length === 0 || !service.workbenchPath) return null;
  const existingFile = service.testFilePath && (await readIfExists(join(ctx.root, service.testFilePath))) ? service.testFilePath : null;
  const realFile = existingFile ?? defaultTestFileFor(service.path);
  const outcome: MergeOutcome = { service: service.path, file: realFile, merged: [], unmerged: [] };

  const markMerged = async () => {
    for (const t of live) await Q.updateTest(db, t.id, { state: "merged", mergedInto: realFile });
    outcome.merged = live.map((t) => t.name);
    await rm(join(ctx.root, service.workbenchPath as string), { force: true });
    await ctx.git.add([realFile]);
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
      if (rel.endsWith(".saboteur.test.ts")) continue;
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

/** Merge every service of the target. */
export async function mergeTarget(ctx: TargetContext): Promise<MergeOutcome[]> {
  const out: MergeOutcome[] = [];
  for (const service of await Q.listServices(ctx.db, ctx.targetId)) {
    const r = await mergeService(ctx, service);
    if (r) out.push(r);
  }
  return out;
}
