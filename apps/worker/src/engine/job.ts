import { readFile, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import * as Q from "@saboteur/db";
import { JUDGE_CHECKS, MAX_SESSIONS, byCodeUnit, type JobStatus, type JsonValue } from "@saboteur/shared";
import { AiInfraError, AiOutputError, AiTimeout, type AiResult } from "../ai/client.ts";
import { INSTRUCTIONS, angleForTry, buildBugAnalystPack, buildFileWriterPack, type PreviousTry } from "../ai/prompts.ts";
import type { BugAnalystResult, FileWriterResult } from "../ai/roles.ts";
import { shQuote, trimOutput } from "../exec/executor.ts";
import { restoreLockfiles } from "../git/git.ts";
import { judgeTests, type Rejection, type TestsVerdict } from "../judge/judge-tests.ts";
import {
  JudgeInfraError,
  buildTestCommand,
  changedPaths,
  instructionFor,
  snapshotTree,
  type JudgeCheckResult,
  type TreeSnapshot,
} from "../judge/judge.ts";
import { collectImports, testsOf } from "../judge/static.ts";
import { projectConfig } from "../judge/tsconfig.ts";
import type { ExtractedTest } from "../judge/test-source.ts";
import { PlantError, withPlantedMutant, type PlantSpec } from "../mutants/plant.ts";
import { buildSourceMap, parse, toOffset } from "../mutants/analyze.ts";
import { StopRequested, type TargetContext } from "./context.ts";
import { dbWorkbench, isWorkbenchFile, readIfExists, removeTestFromSource, restoreWorkbench, writeWorkbench } from "./workbench.ts";

type JobRow = typeof Q.schema.jobs.$inferSelect;
type ServiceRow = typeof Q.schema.services.$inferSelect;
type MutantRow = typeof Q.schema.mutants.$inferSelect;
type AttemptRow = typeof Q.schema.attempts.$inferSelect;

/** `interrupted` leaves the bugs that are still open for later. */
export type FileOutcome = "done" | "interrupted";

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n…[${text.length - max} characters cut]`;

/**
 * Retry an outside failure (model, network) with backoff. It never counts as a try. Work the night
 * can do without gives a limit, so it cannot hold up the rest.
 */
export async function retryInfra<T>(ctx: TargetContext, what: string, fn: () => Promise<T>, maxRetries = Infinity): Promise<T> {
  let timeouts = 0;
  for (let n = 0; ; n++) {
    try {
      return await fn();
    } catch (e) {
      // One timeout may be the provider's; a second is a task this session cannot finish.
      if (e instanceof AiTimeout && ++timeouts > 1) throw new AiOutputError(`${what} timed out twice`);
      if (!(e instanceof AiInfraError) || !e.retryable) throw e;
      if (ctx.shouldStop()) throw new StopRequested();
      if (n >= maxRetries) throw new AiOutputError(`${what} failed ${n + 1} times: ${e.message}`);
      const waitMs = Math.min(5_000 * 2 ** n, 300_000);
      await ctx.recorder.event("infra.retry", { what, error: e.message, waitMs });
      await ctx.sleep(waitMs);
    }
  }
}

async function plantSpecOf(ctx: TargetContext, service: ServiceRow, m: MutantRow): Promise<PlantSpec> {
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

/** Read the project files a service imports directly, by relative path or path alias (capped). */
export async function readDirectImports(ctx: TargetContext, servicePath: string, source: string, maxChars = 20_000) {
  const out: { path: string; content: string }[] = [];
  const dir = posix.dirname(servicePath);
  const aliases = projectConfig(ctx.root, servicePath)?.aliases ?? [];
  for (const { specifier } of collectImports(parse(servicePath, source))) {
    const alias = aliases.find((a) => specifier.startsWith(a.prefix));
    if (!alias && !specifier.startsWith(".")) continue;
    const bases = alias ? alias.folders.map((f) => posix.join(f, specifier.slice(alias.prefix.length))) : [posix.join(dir, specifier)];
    for (const candidate of bases.flatMap((base) => [`${base}.ts`, `${base}.tsx`, posix.join(base, "index.ts"), base])) {
      const content = await readIfExists(join(ctx.root, candidate));
      if (content) {
        out.push({ path: candidate, content: clip(content, maxChars) });
        break;
      }
    }
  }
  return out.slice(0, 8);
}

/** Lets the writer find its type errors before the Judge does. Undefined for a project without TypeScript settings. */
function typeCheckCommand(root: string, file: string): string | undefined {
  const config = projectConfig(root, file);
  return config ? `npx tsc --noEmit -p ${config.path}` : undefined;
}

/** The Judge's checks as the dashboard shows them: all passed, or passed up to the one that failed. */
function checkResults(failed?: Rejection): JsonValue {
  const at = failed ? JUDGE_CHECKS.indexOf(failed.reason as (typeof JUDGE_CHECKS)[number]) : JUDGE_CHECKS.length;
  const results: JudgeCheckResult[] = JUDGE_CHECKS.slice(0, at).map((check) => ({ check, passed: true, detail: "ok" }));
  if (failed) results.push({ check: failed.reason as JudgeCheckResult["check"], passed: false, detail: failed.detail });
  return results as unknown as JsonValue;
}

/** What the next session is told about a bug's last try. */
function previousTry(attempt: AttemptRow, workbenchPath: string): PreviousTry {
  const reason = attempt.reasonCode ?? "unknown";
  let instruction: string;
  if (attempt.claim === "UNCATCHABLE") {
    instruction = `The previous try believed this bug cannot be caught by a test (reason: ${attempt.explanation ?? "none"}). Look again with fresh eyes. If you agree, answer UNCATCHABLE with your own reason; otherwise write the test.`;
  } else if (reason === "bad_output") {
    instruction = "Your last answer did not match the required result format. Answer again using the structured result.";
  } else {
    const failed = ((attempt.judgeResults ?? []) as unknown as JudgeCheckResult[]).find((r) => !r.passed);
    instruction = failed ? instructionFor(failed.check as never, failed.detail, workbenchPath) : (attempt.explanation ?? "The previous try did not produce an accepted test.");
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

/** One missed bug still waiting for its test. */
interface Bug {
  job: JobRow;
  mutant: MutantRow;
  spec: PlantSpec;
}

/** Does an earlier new test of this file already fail with this bug planted? */
async function alreadyCaught(ctx: TargetContext, workbenchPath: string, spec: PlantSpec): Promise<boolean> {
  const res = await withPlantedMutant(spec, () => runWhole(ctx, workbenchPath));
  return res.code !== 0; // a timeout or crash with the bug planted counts as caught
}

/**
 * Work every open bug of one file (docs/03-engine.md 3.2 - 3.5): one Tirion session gets them all
 * together and the Judge decides on each test by itself, so one weak test costs only its own bug.
 * What is still open goes to a second session with the reasons. A session interrupted by a stop
 * or a crash is not counted.
 */
export async function runFileJobs(ctx: TargetContext, serviceId: string): Promise<FileOutcome> {
  const { db, recorder } = ctx;
  const service = (await Q.listServices(db, ctx.targetId)).find((s) => s.id === serviceId);
  if (!service?.workbenchPath) throw new Error(`service ${serviceId} has no workbench path`);
  const jobs = (await Q.listJobs(db, ctx.targetId)).filter((j) => j.serviceId === serviceId && j.status === "pending");

  const finish = async (job: JobRow, status: JobStatus, reason: string | null, extra: Partial<JobRow> = {}) => {
    await Q.updateJob(db, job.id, { status, outcomeReason: reason, ...extra });
    await recorder.event("job.finished", { jobId: job.id, status, reason });
  };

  // Rebuild the workbench from the database so a half-written file can never be judged.
  const workbench = await restoreWorkbench(db, ctx.root, service);
  let open: Bug[] = [];
  for (const job of jobs) {
    await Q.updateJob(db, job.id, { status: "in_progress" });
    await recorder.event("job.started", { jobId: job.id, service: service.path, mutants: job.mutantIds, round: job.round });
    try {
      const [mutant] = await Q.getMutantsByIds(db, job.mutantIds.slice(0, 1));
      if (!mutant) throw new PlantError("its planted bug is no longer in the database");
      const spec = await plantSpecOf(ctx, service, mutant);
      if (workbench && (await alreadyCaught(ctx, service.workbenchPath, spec))) await finish(job, "already_covered", "an earlier new test already catches this bug");
      else open.push({ job, mutant, spec });
    } catch (e) {
      if (!(e instanceof PlantError)) throw e;
      // Infrastructure failure, not a try (docs/03-engine.md 3.4 "Planting one mutant").
      await recorder.event("job.infra", { jobId: job.id, error: e.message });
      await finish(job, "parked", `infrastructure: ${e.message}`);
    }
  }

  const refresh = async () => {
    const rows = new Map((await Q.listJobs(db, ctx.targetId)).map((j) => [j.id, j]));
    open = open.map((b) => ({ ...b, job: rows.get(b.job.id) ?? b.job })).filter((b) => b.job.status === "in_progress");
    for (const b of open) if (b.job.triesUsed >= MAX_SESSIONS) await finish(b.job, "parked", b.job.outcomeReason ?? "no accepted test");
    open = open.filter((b) => b.job.triesUsed < MAX_SESSIONS);
  };
  const putBack = async (reason: string): Promise<FileOutcome> => {
    await refresh();
    for (const b of open) await Q.updateJob(db, b.job.id, { status: "pending" });
    await recorder.event("job.interrupted", { service: service.path, reason });
    return "interrupted";
  };

  await refresh();
  while (open.length > 0) {
    if (ctx.shouldStop()) return putBack("stop");
    try {
      await runSession(ctx, service, open, finish);
    } catch (e) {
      if (e instanceof StopRequested || e instanceof JudgeInfraError) return putBack((e as Error).message);
      throw e;
    }
    await refresh();
  }
  return "done";
}

type Finish = (job: JobRow, status: JobStatus, reason: string | null, extra?: Partial<JobRow>) => Promise<void>;

async function runSession(ctx: TargetContext, service: ServiceRow, bugs: readonly Bug[], finish: Finish): Promise<void> {
  const { db, recorder } = ctx;
  const wb = service.workbenchPath as string;
  const wbAbs = join(ctx.root, wb);
  const previousWorkbench = await dbWorkbench(db, service.id);
  const angle = angleForTry(Math.max(...bugs.map((b) => b.job.triesUsed)) + 1);
  const source = await readFile(join(ctx.root, service.path), "utf8");
  const existingTestFile = service.testFilePath ? await readIfExists(join(ctx.root, service.testFilePath)) : "";

  const earlier = await Promise.all(bugs.map((b) => Q.listAttempts(db, b.job.id)));
  const pack = buildFileWriterPack({
    servicePath: service.path,
    serviceSource: source,
    bugs: bugs.map(({ mutant }, i) => {
      const last = [...(earlier[i] ?? [])].reverse().find((a) => a.counted);
      return {
        mutator: mutant.mutator,
        line: mutant.line,
        endLine: mutant.endLine,
        original: mutant.original,
        replacement: mutant.replacement,
        functionName: mutant.functionName,
        description: mutant.description,
        example: mutant.example,
        coveredBy: mutant.coveredBy,
        previous: last ? previousTry(last, wb) : undefined,
      };
    }),
    existingTestFile: service.testFilePath && existingTestFile ? { path: service.testFilePath, content: clip(existingTestFile, 30_000) } : undefined,
    imports: await readDirectImports(ctx, service.path, source),
    allowedImports: [...ctx.dependencies].sort(byCodeUnit),
    testCommand: ctx.testCommand,
    typeCheckCommand: typeCheckCommand(ctx.root, wb),
    workbenchPath: wb,
    workbenchContent: previousWorkbench,
    angle,
  });

  const before = await snapshotTree(ctx.root, ctx.executor);
  const attempts: AttemptRow[] = [];
  for (const [i, b] of bugs.entries()) {
    attempts.push(await Q.insertAttempt(db, { jobId: b.job.id, tryNo: (earlier[i]?.length ?? 0) + 1, angle, startedAt: new Date(), counted: true }));
  }
  await recorder.event("try.started", { service: service.path, bugs: bugs.length, tryNo: attempts[0]?.tryNo ?? 1, angle });

  const cleanUp = async () => {
    await restoreWorkbench(db, ctx.root, service);
    await revertStrayChanges(ctx, before, wb);
  };
  // The session's tokens and cost are shared by its bugs, so the sums stay right.
  let usage: Pick<AttemptRow, "modelTokens" | "modelCost"> = { modelTokens: null, modelCost: null };
  /** Close bug `i`'s try. Every counted try goes through here. */
  const close = async (i: number, patch: Partial<AttemptRow>, reason: string | null) => {
    const { job } = bugs[i] as Bug;
    const attempt = attempts[i] as AttemptRow;
    await Q.updateAttempt(db, attempt.id, { ...usage, ...patch, reasonCode: reason, endedAt: new Date(), counted: true });
    await Q.updateJob(db, job.id, { triesUsed: job.triesUsed + 1, outcomeReason: reason });
    await recorder.event("try.judged", { jobId: job.id, tryNo: attempt.tryNo, accepted: reason === null, reason });
  };

  try {
    let ai: AiResult;
    try {
      ai = await retryInfra(ctx, "file_writer", () =>
        ctx.ai.run({ role: "file_writer", instructions: INSTRUCTIONS.file_writer, pack, cwd: ctx.root, writablePaths: [wb], timeoutSec: ctx.aiTimeoutSec }),
      );
    } catch (e) {
      if (!(e instanceof AiOutputError)) throw e;
      await cleanUp();
      for (const i of bugs.keys()) await close(i, { errorExcerpt: e.message }, "bad_output");
      return;
    }
    // An `npm install` during the session is no reason to throw the tests away.
    await restoreLockfiles(ctx.git);
    usage = {
      modelTokens: ai.tokens === undefined ? null : Math.round(ai.tokens / bugs.length),
      modelCost: ai.cost === undefined ? null : String(ai.cost / bugs.length),
    };
    const answers = new Map((ai.output as unknown as FileWriterResult).bugs.map((a) => [a.bug - 1, a]));

    // Tests that fail on the real code because the code looks wrong are evidence, not new tests:
    // take them out of the file before the rest is judged.
    const evidence = new Map<number, { test: ExtractedTest; file: string; output: string }>();
    for (const [i, a] of answers) {
      if (a.result !== "POSSIBLE_REAL_BUG" || !a.testName || !bugs[i]) continue;
      const file = await readIfExists(wbAbs);
      const test = testsOf(wb, file).find((t) => t.name === a.testName);
      if (!test || testsOf(wb, previousWorkbench).some((t) => t.name === test.name)) continue;
      const run = await runWhole(ctx, wb, test.name);
      if (run.code === 0) continue; // the claim does not hold up: judge it like any test
      evidence.set(i, { test, file, output: trimOutput([run.stderr, run.stdout].filter((s) => s.trim()).join("\n")) });
      await writeWorkbench(ctx.root, wb, removeTestFromSource(wb, file, test.name));
    }

    const forJudge = [...bugs.keys()].filter((i) => !evidence.has(i));
    const nothingWritten = testsOf(wb, await readIfExists(wbAbs)).length === testsOf(wb, previousWorkbench).length;
    let verdict: TestsVerdict = { accepted: [], rejected: new Map() };
    if (forJudge.length > 0 && !(nothingWritten && forJudge.every((i) => answers.get(i)?.result === "UNCATCHABLE"))) {
      verdict = await judgeTests({
        root: ctx.root,
        workbenchRel: wb,
        previousWorkbench,
        existingTestFiles: service.testFilePath && existingTestFile ? [{ path: service.testFilePath, content: existingTestFile }] : [],
        bugs: forJudge.map((i) => ({ spec: (bugs[i] as Bug).spec, testName: answers.get(i)?.testName })),
        testCommand: ctx.testCommand,
        dependencies: ctx.dependencies,
        before,
        executor: ctx.executor,
        testTimeoutMs: ctx.testTimeoutMs,
      });
    }

    // Accepted tests first: they are saved with the finished file, whatever happens to the rest.
    const snapshot = await readIfExists(wbAbs);
    const settled = new Set<number>();
    for (const t of verdict.accepted) {
      const [first, ...others] = t.catches.map((n) => forJudge[n] as number);
      const { job, mutant } = bugs[first as number] as Bug;
      const row = await Q.insertTest(db, { jobId: job.id, serviceId: service.id, targetId: job.targetId, name: t.name, code: t.code, snapshot, mutantId: mutant.id, state: "workbench" });
      await close(first as number, { testCode: t.code, testName: t.name, explanation: answers.get(first as number)?.explanation ?? null, judgeResults: checkResults() }, null);
      await recorder.event("test.accepted", { jobId: job.id, testId: row.id, name: t.name });
      await finish(job, "accepted", null, { caughtMutantId: mutant.id });
      settled.add(first as number);
      for (const i of others) {
        await close(i, { testCode: t.code, testName: t.name, judgeResults: checkResults() }, null);
        await finish((bugs[i] as Bug).job, "already_covered", "a test for another bug in this file catches it too");
        settled.add(i);
      }
    }

    for (const [n, i] of forJudge.entries()) {
      if (settled.has(i)) continue;
      const { job } = bugs[i] as Bug;
      const answer = answers.get(i);
      if (answer?.result === "UNCATCHABLE") {
        await closeUncatchable(ctx, bugs[i] as Bug, answer.reason ?? answer.explanation, (patch, reason) => close(i, patch, reason), finish);
        continue;
      }
      const r: Rejection = verdict.rejected.get(n) ?? { reason: "passes_with_bug", detail: "No new test catches this bug." };
      if (r.reason === "infrastructure") {
        await Q.updateAttempt(db, (attempts[i] as AttemptRow).id, { ...usage, counted: false, endedAt: new Date(), reasonCode: "infrastructure" });
        await finish(job, "parked", `infrastructure: ${r.detail}`);
        continue;
      }
      await close(
        i,
        {
          testCode: r.code ?? null,
          testName: answer?.testName ?? null,
          explanation: answer?.explanation ?? null,
          judgeResults: checkResults(r),
          errorExcerpt: r.errorExcerpt ?? r.detail,
        },
        r.reason,
      );
    }
    await cleanUp();

    for (const [i, e] of evidence) {
      const answer = answers.get(i);
      await analyse(ctx, service, source, bugs[i] as Bug, { ...e, claim: answer?.reason ?? answer?.explanation ?? "" }, (patch, reason) => close(i, patch, reason), finish);
    }
    await cleanUp();
  } catch (e) {
    // Bugs that already have their verdict keep it; the others get another go without losing a try.
    const rows = await Promise.all(bugs.map((b) => Q.listAttempts(db, b.job.id)));
    for (const a of attempts) {
      const now = rows.flat().find((r) => r.id === a.id);
      if (now && !now.endedAt) await Q.updateAttempt(db, a.id, { counted: false, endedAt: new Date(), reasonCode: "interrupted" });
    }
    await cleanUp();
    throw e;
  }
}

type Close = (patch: Partial<AttemptRow>, reason: string | null) => Promise<void>;

/** UNCATCHABLE needs a second fresh session that agrees. */
async function closeUncatchable(ctx: TargetContext, { job, mutant }: Bug, reason: string, close: Close, finish: Finish): Promise<void> {
  const claims = job.uncatchableClaims + 1;
  await close({ claim: "UNCATCHABLE", explanation: reason }, "uncatchable_claim");
  await Q.updateJob(ctx.db, job.id, { uncatchableClaims: claims });
  if (claims < 2) return;
  if (mutant.fingerprint) {
    await Q.rememberVerdict(ctx.db, { repositoryId: ctx.repositoryId, fingerprint: mutant.fingerprint, verdict: "possibly_uncatchable", jobId: job.id });
  }
  await finish(job, "possibly_uncatchable", reason);
}

/** A sensible test fails on the real code: the Bug Analyst decides which of the two is wrong. */
async function analyse(
  ctx: TargetContext,
  service: ServiceRow,
  source: string,
  { job, mutant }: Bug,
  evidence: { test: ExtractedTest; file: string; output: string; claim: string },
  close: Close,
  finish: Finish,
): Promise<void> {
  const { db } = ctx;
  const { test, output } = evidence;
  const analyst = await retryInfra(ctx, "bug_analyst", () =>
    ctx.ai.run({
      role: "bug_analyst",
      instructions: INSTRUCTIONS.bug_analyst,
      pack: buildBugAnalystPack({ servicePath: service.path, serviceSource: source, testCode: test.text, errorOutput: output, claimReason: evidence.claim }),
      cwd: ctx.root,
      writablePaths: [],
      timeoutSec: ctx.aiTimeoutSec,
    }),
  );
  const a = analyst.output as unknown as BugAnalystResult;
  const patch = { testCode: test.text, testName: test.name, claim: "POSSIBLE_REAL_BUG", errorExcerpt: output };
  if (a.verdict === "bad_test") {
    // The analyst thinks the test was wrong: an ordinary failed try (docs/03-engine.md 3.5).
    await close({ ...patch, explanation: a.reasoning }, "fails_on_original");
    return;
  }
  const proving = await Q.insertTest(db, { jobId: job.id, serviceId: service.id, targetId: job.targetId, name: test.name, code: test.text, state: "proving", snapshot: evidence.file, mutantId: mutant.id });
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
  await close({ ...patch, explanation: evidence.claim }, "possible_real_bug");
  await ctx.recorder.event("bug.found", { jobId: job.id, verdict: a.verdict, summary: a.summary });
  await finish(job, "possible_real_bug", a.summary);
}
