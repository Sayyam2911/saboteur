import { readFile, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import * as Q from "@saboteur/db";
import { MAX_TRIES, byCodeUnit, type JobStatus, type JsonValue } from "@saboteur/shared";
import { AiInfraError, AiOutputError, type AiResult } from "../ai/client.ts";
import {
  INSTRUCTIONS,
  angleForTry,
  buildBugAnalystPack,
  buildTestWriterPack,
  type MutantView,
  type PreviousTry,
} from "../ai/prompts.ts";
import type { BugAnalystResult, TestWriterResult } from "../ai/roles.ts";
import { shQuote, trimOutput } from "../exec/executor.ts";
import { restoreLockfiles } from "../git/git.ts";
import {
  JudgeInfraError,
  buildTestCommand,
  changedPaths,
  instructionFor,
  judgeTest,
  snapshotTree,
  type JudgeCheckResult,
  type TreeSnapshot,
} from "../judge/judge.ts";
import { collectImports, testsOf } from "../judge/static.ts";
import { PlantError, withPlantedMutant, type PlantSpec } from "../mutants/plant.ts";
import { buildSourceMap, parse, toOffset } from "../mutants/analyze.ts";
import { StopRequested, type TargetContext } from "./context.ts";
import { dbWorkbench, isWorkbenchFile, readIfExists, restoreWorkbench } from "./workbench.ts";

type JobRow = typeof Q.schema.jobs.$inferSelect;
type ServiceRow = typeof Q.schema.services.$inferSelect;
type MutantRow = typeof Q.schema.mutants.$inferSelect;
type AttemptRow = typeof Q.schema.attempts.$inferSelect;

export type JobOutcome = JobStatus | "interrupted";

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n…[${text.length - max} characters cut]`;

/** Retry an outside failure (model, network) with backoff. It never counts as a try. */
export async function retryInfra<T>(ctx: TargetContext, what: string, fn: () => Promise<T>): Promise<T> {
  for (let n = 0; ; n++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof AiInfraError) || !e.retryable) throw e;
      if (ctx.shouldStop()) throw new StopRequested();
      const waitMs = Math.min(5_000 * 2 ** n, 300_000);
      await ctx.recorder.event("infra.retry", { what, error: e.message, waitMs });
      await ctx.sleep(waitMs);
    }
  }
}

async function plantSpecs(ctx: TargetContext, service: ServiceRow, mutants: MutantRow[]): Promise<PlantSpec[]> {
  const file = join(ctx.root, service.path);
  const map = buildSourceMap(await readFile(file, "utf8"));
  return mutants.map((m) => ({
    file,
    start: toOffset(map, m.line, m.column),
    end: toOffset(map, m.endLine, m.endColumn),
    original: m.original,
    replacement: m.replacement,
  }));
}

/** Resolve a service's direct relative imports to files and read them (capped). */
async function readDirectImports(ctx: TargetContext, servicePath: string, source: string) {
  const out: { path: string; content: string }[] = [];
  const dir = posix.dirname(servicePath);
  for (const { specifier } of collectImports(parse(servicePath, source))) {
    if (!specifier.startsWith(".")) continue;
    const base = posix.normalize(posix.join(dir, specifier));
    for (const candidate of [`${base}.ts`, `${base}.tsx`, posix.join(base, "index.ts"), base]) {
      const content = await readIfExists(join(ctx.root, candidate));
      if (content) {
        out.push({ path: candidate, content: clip(content, 20_000) });
        break;
      }
    }
  }
  return out.slice(0, 8);
}

function judgeFailureFromRow(attempt: AttemptRow, workbenchPath: string): PreviousTry {
  const results = (attempt.judgeResults ?? []) as unknown as JudgeCheckResult[];
  const failed = results.find((r) => !r.passed);
  const reason = attempt.reasonCode ?? failed?.check ?? "unknown";
  let instruction: string;
  if (attempt.claim === "UNCATCHABLE") {
    instruction = `The previous try believed this bug cannot be caught by a test (reason: ${attempt.explanation ?? "none"}). Look again with fresh eyes. If you agree, answer UNCATCHABLE with your own reason; otherwise write the test.`;
  } else if (reason === "bad_output") {
    instruction = "Your last answer did not match the required result format. Answer again using the structured result.";
  } else if (failed) {
    instruction = instructionFor(failed.check as never, failed.detail, workbenchPath);
  } else {
    instruction = attempt.explanation ?? "The previous try did not produce an accepted test.";
  }
  return {
    testCode: attempt.testCode ?? "",
    reasonCode: reason,
    instruction,
    errorExcerpt: attempt.errorExcerpt ?? "",
    claim: attempt.claim ?? undefined,
    claimReason: attempt.explanation ?? undefined,
  };
}

/** Undo anything a try changed outside the workbench, so one bad try can't spoil the next. */
async function revertStrayChanges(ctx: TargetContext, before: TreeSnapshot, workbenchPath: string): Promise<void> {
  const after = await snapshotTree(ctx.root, ctx.executor);
  for (const rel of changedPaths(before, after)) {
    if (rel === workbenchPath || isWorkbenchFile(rel)) continue;
    const res = await ctx.git.tryRun(`checkout -q -- ${shQuote(rel)}`);
    if (res.code !== 0) await rm(join(ctx.root, rel), { force: true });
  }
}

async function runWhole(ctx: TargetContext, workbenchPath: string, testName?: string) {
  return ctx.executor.exec(buildTestCommand(ctx.testCommand, workbenchPath, testName), {
    cwd: ctx.root,
    timeoutMs: ctx.testTimeoutMs,
  });
}

/** True when the workbench's earlier tests already fail with this mutant planted. */
async function alreadyCaught(ctx: TargetContext, service: ServiceRow, specs: PlantSpec[]): Promise<boolean> {
  const wb = service.workbenchPath;
  if (!wb) return false;
  if (!(await dbWorkbench(ctx.db, service.id))) return false;
  for (const spec of specs) {
    const res = await withPlantedMutant(spec, () => runWhole(ctx, wb));
    if (res.code !== 0) return true; // a timeout or crash with the bug planted counts as caught
  }
  return false;
}

interface TryOutcome {
  kind: "accepted" | "failed" | "terminal";
  status?: JobStatus;
  reason?: string;
}

/**
 * One job: one missed bug (or one group of no-coverage bugs) to one new test, with up to three
 * counted tries (docs/03-engine.md 3.2 - 3.5). A try interrupted by a stop or a crash is not counted.
 */
export async function runJob(ctx: TargetContext, jobId: string): Promise<JobOutcome> {
  const { db, recorder } = ctx;
  const job = await Q.getJob(db, jobId);
  if (!job) throw new Error(`job ${jobId} not found`);
  const [service] = (await Q.listServices(db, job.targetId)).filter((s) => s.id === job.serviceId);
  if (!service?.workbenchPath) throw new Error(`service of job ${jobId} has no workbench path`);
  const mutants = (await Q.getMutantsByIds(db, job.mutantIds)).sort(
    (a, b) => job.mutantIds.indexOf(a.id) - job.mutantIds.indexOf(b.id),
  );

  await Q.updateJob(db, jobId, { status: "in_progress" });
  await recorder.event("job.started", { jobId, service: service.path, mutants: mutants.map((m) => m.id), round: job.round });

  const finish = async (status: JobStatus, reason: string | null, extra: Partial<JobRow> = {}): Promise<JobOutcome> => {
    await Q.updateJob(db, jobId, { status, outcomeReason: reason, ...extra });
    await recorder.event("job.finished", { jobId, status, reason });
    return status;
  };

  // Rebuild the workbench from the database so a half-written file can never be judged.
  await restoreWorkbench(db, ctx.root, service);

  let specs: PlantSpec[];
  try {
    specs = await plantSpecs(ctx, service, mutants);
    if (await alreadyCaught(ctx, service, specs)) {
      return await finish("already_covered", "an earlier new test already catches this bug");
    }
  } catch (e) {
    if (e instanceof PlantError) {
      // Infrastructure failure, not a try (docs/03-engine.md 3.4 "Planting one mutant").
      await recorder.event("job.infra", { jobId, error: e.message });
      return await finish("parked", `infrastructure: ${e.message}`);
    }
    throw e;
  }

  let triesUsed = job.triesUsed;
  let lastReason = job.outcomeReason ?? "no accepted test";
  while (triesUsed < MAX_TRIES) {
    if (ctx.shouldStop()) {
      await Q.updateJob(db, jobId, { status: "pending" });
      await recorder.event("job.interrupted", { jobId, reason: "stop" });
      return "interrupted";
    }
    let outcome: TryOutcome;
    try {
      outcome = await runTry(ctx, job, service, mutants, specs, triesUsed + 1);
    } catch (e) {
      if (e instanceof StopRequested || e instanceof JudgeInfraError) {
        await Q.updateJob(db, jobId, { status: "pending" });
        await recorder.event("job.interrupted", { jobId, reason: (e as Error).message });
        return "interrupted";
      }
      throw e;
    }
    triesUsed = (await Q.getJob(db, jobId))?.triesUsed ?? triesUsed + 1;
    if (outcome.kind === "accepted") return "accepted";
    if (outcome.kind === "terminal") return outcome.status as JobStatus;
    lastReason = outcome.reason ?? lastReason;
  }
  return await finish("parked", lastReason);
}

async function runTry(
  ctx: TargetContext,
  job: JobRow,
  service: ServiceRow,
  mutants: MutantRow[],
  specs: PlantSpec[],
  tryNo: number,
): Promise<TryOutcome> {
  const { db, recorder } = ctx;
  const wb = service.workbenchPath as string;
  const previousAttempts = await Q.listAttempts(db, job.id);
  const lastCounted = [...previousAttempts].reverse().find((a) => a.counted);
  const angle = angleForTry(tryNo);
  const previousWorkbench = await dbWorkbench(db, service.id);

  const source = await readFile(join(ctx.root, service.path), "utf8");
  const existingTestFile = service.testFilePath ? await readIfExists(join(ctx.root, service.testFilePath)) : "";
  const noCoverage = job.queue === "no_coverage";
  const views: MutantView[] = mutants.map((m) => ({
    mutator: m.mutator,
    line: m.line,
    endLine: m.endLine,
    original: m.original,
    replacement: m.replacement,
    functionName: m.functionName,
  }));
  const coveredBy = [...new Set(mutants.flatMap((m) => m.coveredBy))];
  const coveringTests =
    coveredBy.length > 0
      ? `${coveredBy.map((n) => `- ${n}`).join("\n")}${existingTestFile ? `\n\nFull file ${service.testFilePath}:\n\`\`\`ts\n${clip(existingTestFile, 30_000)}\n\`\`\`` : ""}`
      : existingTestFile
        ? `\`\`\`ts\n${clip(existingTestFile, 30_000)}\n\`\`\``
        : "";

  const pack = buildTestWriterPack({
    servicePath: service.path,
    serviceSource: source,
    mutants: views,
    coveringTests,
    existingTestFile:
      noCoverage && service.testFilePath && existingTestFile
        ? { path: service.testFilePath, content: clip(existingTestFile, 30_000) }
        : undefined,
    imports: await readDirectImports(ctx, service.path, source),
    allowedImports: [...ctx.dependencies].sort(byCodeUnit),
    testCommand: ctx.testCommand,
    workbenchPath: wb,
    workbenchContent: previousWorkbench,
    angle,
    previous: lastCounted ? judgeFailureFromRow(lastCounted, wb) : undefined,
  });

  const before = await snapshotTree(ctx.root, ctx.executor);
  const attempt = await Q.insertAttempt(db, {
    jobId: job.id,
    tryNo: previousAttempts.length + 1,
    angle,
    startedAt: new Date(),
    counted: true,
  });
  await recorder.event("try.started", { jobId: job.id, tryNo: attempt.tryNo, angle });

  const closeUncounted = async (why: string) => {
    await Q.updateAttempt(db, attempt.id, { counted: false, endedAt: new Date(), reasonCode: why });
  };

  const failTry = async (patch: Partial<AttemptRow>, reason: string): Promise<TryOutcome> => {
    await Q.updateAttempt(db, attempt.id, { ...patch, endedAt: new Date(), counted: true });
    await Q.updateJob(db, job.id, { triesUsed: (await Q.getJob(db, job.id))!.triesUsed + 1, outcomeReason: reason });
    await restoreWorkbench(db, ctx.root, service);
    await revertStrayChanges(ctx, before, wb);
    await recorder.event("try.judged", { jobId: job.id, tryNo: attempt.tryNo, accepted: false, reason });
    return { kind: "failed", reason };
  };

  let ai: AiResult;
  try {
    ai = await retryInfra(ctx, "test_writer", () =>
      ctx.ai.run({
        role: "test_writer",
        instructions: INSTRUCTIONS.test_writer,
        pack,
        cwd: ctx.root,
        writablePaths: [wb],
        timeoutSec: ctx.aiTimeoutSec,
      }),
    );
  } catch (e) {
    if (e instanceof AiOutputError) {
      return failTry({ reasonCode: "bad_output", errorExcerpt: e.message }, "bad_output");
    }
    await closeUncounted("interrupted");
    throw e;
  }

  // An `npm install` during the session is no reason to throw the test away.
  await restoreLockfiles(ctx.git);
  const result = ai.output as unknown as TestWriterResult;
  const usage = { modelTokens: ai.tokens ?? null, modelCost: ai.cost === undefined ? null : String(ai.cost) };
  const wbAbs = join(ctx.root, wb);

  try {
    // ---- UNCATCHABLE: a second fresh try must agree -------------------------------------------
    if (result.result === "UNCATCHABLE") {
      const claims = (await Q.getJob(db, job.id))!.uncatchableClaims;
      await restoreWorkbench(db, ctx.root, service);
      await revertStrayChanges(ctx, before, wb);
      if (claims >= 1) {
        for (const m of mutants) {
          if (m.fingerprint) {
            await Q.rememberVerdict(db, {
              repositoryId: ctx.repositoryId,
              fingerprint: m.fingerprint,
              verdict: "possibly_uncatchable",
              jobId: job.id,
            });
          }
        }
        await Q.updateAttempt(db, attempt.id, {
          ...usage,
          claim: "UNCATCHABLE",
          explanation: result.reason ?? result.explanation,
          endedAt: new Date(),
        });
        await Q.updateJob(db, job.id, {
          status: "possibly_uncatchable",
          triesUsed: (await Q.getJob(db, job.id))!.triesUsed + 1,
          outcomeReason: result.reason ?? result.explanation,
        });
        await recorder.event("job.finished", { jobId: job.id, status: "possibly_uncatchable" });
        return { kind: "terminal", status: "possibly_uncatchable" };
      }
      await Q.updateJob(db, job.id, { uncatchableClaims: claims + 1 });
      return failTry(
        { ...usage, claim: "UNCATCHABLE", explanation: result.reason ?? result.explanation, reasonCode: "uncatchable_claim" },
        "uncatchable_claim",
      );
    }

    // ---- POSSIBLE_REAL_BUG: prove it fails on the real code, then ask the Bug Analyst ----------
    if (result.result === "POSSIBLE_REAL_BUG") {
      const code = await readIfExists(wbAbs);
      const prev = new Set(testsOf(wb, previousWorkbench).map((t) => t.name));
      const added = testsOf(wb, code).filter((t) => !prev.has(t.name));
      const only = added.length === 1 ? added[0] : undefined;
      const run = only ? await runWhole(ctx, wb, only.name) : null;
      if (only && run && run.code !== 0) {
        const errorOutput = trimOutput([run.stderr, run.stdout].filter((s) => s.trim()).join("\n"));
        const analyst = await retryInfra(ctx, "bug_analyst", () =>
          ctx.ai.run({
            role: "bug_analyst",
            instructions: INSTRUCTIONS.bug_analyst,
            pack: buildBugAnalystPack({
              servicePath: service.path,
              serviceSource: source,
              testCode: only.text,
              errorOutput,
              claimReason: result.reason ?? result.explanation,
            }),
            cwd: ctx.root,
            writablePaths: [],
            timeoutSec: ctx.aiTimeoutSec,
          }),
        );
        const a = analyst.output as unknown as BugAnalystResult;
        await restoreWorkbench(db, ctx.root, service);
        await revertStrayChanges(ctx, before, wb);
        if (a.verdict === "bad_test") {
          // The analyst thinks the test was wrong: an ordinary failed try (docs/03-engine.md 3.5).
          return failTry(
            { ...usage, testCode: only.text, testName: only.name, claim: "POSSIBLE_REAL_BUG", errorExcerpt: errorOutput, reasonCode: "fails_on_original", explanation: a.reasoning },
            "fails_on_original",
          );
        }
        const proving = await Q.insertTest(db, {
          jobId: job.id,
          serviceId: service.id,
          targetId: job.targetId,
          name: only.name,
          code: only.text,
          state: "proving",
          snapshot: code,
          mutantId: mutants[0]?.id,
        });
        await Q.insertAnalysis(db, {
          runId: ctx.runId,
          jobId: job.id,
          source: "engine",
          verdict: a.verdict,
          summary: a.summary,
          intentQuestion: a.intentQuestion,
          reasoning: a.reasoning,
          lines: a.lines,
          suggestedFix: a.suggestedFix,
          provingTestId: proving.id,
        });
        await Q.updateAttempt(db, attempt.id, {
          ...usage,
          testCode: only.text,
          testName: only.name,
          claim: "POSSIBLE_REAL_BUG",
          explanation: result.reason ?? result.explanation,
          errorExcerpt: errorOutput,
          endedAt: new Date(),
        });
        await Q.updateJob(db, job.id, {
          status: "possible_real_bug",
          triesUsed: (await Q.getJob(db, job.id))!.triesUsed + 1,
          outcomeReason: a.summary,
        });
        await recorder.event("bug.found", { jobId: job.id, verdict: a.verdict, summary: a.summary });
        await recorder.event("job.finished", { jobId: job.id, status: "possible_real_bug" });
        return { kind: "terminal", status: "possible_real_bug" };
      }
      // The claim does not hold up (no single new test, or it passes): judge it like any test.
    }

    // ---- TEST: the Judge decides --------------------------------------------------------------
    const verdict = await judgeTest({
      root: ctx.root,
      workbenchRel: wb,
      previousWorkbench,
      existingTestFiles: service.testFilePath && existingTestFile ? [{ path: service.testFilePath, content: existingTestFile }] : [],
      mutants: specs,
      testCommand: ctx.testCommand,
      dependencies: ctx.dependencies,
      before,
      executor: ctx.executor,
      testTimeoutMs: ctx.testTimeoutMs,
    });

    if (verdict.accepted && verdict.newTest) {
      const snapshot = await readFile(wbAbs, "utf8");
      const caught = mutants[verdict.killedMutant ?? 0];
      const test = await Q.insertTest(db, {
        jobId: job.id,
        serviceId: service.id,
        targetId: job.targetId,
        name: verdict.newTest.name,
        code: verdict.newTest.code,
        snapshot,
        mutantId: caught?.id,
        state: "workbench",
      });
      await Q.updateAttempt(db, attempt.id, {
        ...usage,
        testCode: verdict.newTest.code,
        testName: verdict.newTest.name,
        explanation: result.explanation,
        judgeResults: verdict.results as unknown as JsonValue,
        endedAt: new Date(),
        counted: true,
      });
      await Q.updateJob(db, job.id, {
        status: "accepted",
        triesUsed: (await Q.getJob(db, job.id))!.triesUsed + 1,
        outcomeReason: null,
        caughtMutantId: caught?.id ?? null,
      });
      await recorder.event("try.judged", { jobId: job.id, tryNo: attempt.tryNo, accepted: true });
      await recorder.event("test.accepted", { jobId: job.id, testId: test.id, name: verdict.newTest.name });
      await recorder.event("job.finished", { jobId: job.id, status: "accepted" });
      return { kind: "accepted" };
    }

    const code = await readIfExists(wbAbs);
    const fresh = testsOf(wb, code).find((t) => !testsOf(wb, previousWorkbench).some((p) => p.name === t.name));
    return failTry(
      {
        ...usage,
        testCode: fresh?.text ?? null,
        testName: result.testName ?? fresh?.name ?? null,
        explanation: result.explanation,
        judgeResults: verdict.results as unknown as JsonValue,
        errorExcerpt: verdict.errorExcerpt ?? verdict.failure?.detail ?? null,
        reasonCode: verdict.failure?.reason ?? null,
      },
      verdict.failure?.reason ?? "rejected",
    );
  } catch (e) {
    if (e instanceof StopRequested || e instanceof JudgeInfraError || e instanceof AiInfraError) {
      await closeUncounted("interrupted");
      await restoreWorkbench(db, ctx.root, service);
      await revertStrayChanges(ctx, before, wb);
    }
    throw e;
  }
}

