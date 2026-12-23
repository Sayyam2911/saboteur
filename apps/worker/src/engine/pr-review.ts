import { rm } from "node:fs/promises";
import { join } from "node:path";
import * as Q from "@saboteur/db";
import type { GitHub, PullInfo } from "../github/client.ts";
import { AiCheckFailed, AiOutputError } from "../ai/client.ts";
import { INSTRUCTIONS, buildBugAnalystPack, buildProvingPack, buildReviewerPack } from "../ai/prompts.ts";
import type { BugAnalystResult, PrReviewerResult, TestWriterResult } from "../ai/roles.ts";
import { shQuote, trimOutput } from "../exec/executor.ts";
import { buildTestCommand, changedPaths, snapshotTree } from "../judge/judge.ts";
import { checkImports, checkReadsSource, checkSyntax, checkToStringOnImports, testsOf } from "../judge/static.ts";
import { describeBug } from "../mutants/realistic.ts";
import type { TargetContext } from "./context.ts";
import { retryInfra } from "./job.ts";
import { trackedFiles } from "./scan.ts";
import { findExistingTestFile, readIfExists, removeTestFromSource, workbenchPathFor, writeWorkbench } from "./workbench.ts";

export interface Rechecked {
  test: string;
  outcome: string;
}

/** A failing run that is really a broken test file, not a behaviour the code got wrong. */
const NOT_A_FAILURE = /SyntaxError|Cannot find module|Failed to resolve import|Transform failed|error TS\d+|ReferenceError: \w+ is not defined/;

const failureText = (r: { stdout: string; stderr: string }) => [r.stderr, r.stdout].filter((s) => s.trim()).join("\n");

/** Vitest and Jest both print `FAIL <file>` for a test that ran and failed; without it the runner itself broke. */
const TEST_RAN_AND_FAILED = /\bFAIL\b/;

/** Take one test out of its file. A file left without tests goes too: runners count an empty one as a failure. */
async function stageWithoutTest(ctx: TargetContext, rel: string, content: string, testName: string): Promise<void> {
  const next = removeTestFromSource(rel, content, testName);
  if (testsOf(rel, next).length === 0) {
    await ctx.git.run(`rm -q -f --ignore-unmatch -- ${shQuote(rel)}`);
    await rm(join(ctx.root, rel), { force: true });
    return;
  }
  await writeWorkbench(ctx.root, rel, next);
  await ctx.git.add([rel]);
}

/**
 * Docs 04-pr-runs.md 4.5: when a PR changed again, re-run the tests Saboteur put in it earlier.
 * A test that now fails goes to the Bug Analyst. Either way it is taken out of the real test file
 * (staged for the one commit), so the baseline can run: an out-of-date test is dropped and the
 * changed lines are scanned fresh; a test that exposes a bug is kept in the database as proof.
 * A test that could not be run at all proves nothing, so it stays where it is.
 */
export async function recheckEarlierTests(ctx: TargetContext): Promise<Rechecked[]> {
  const { db, recorder } = ctx;
  const earlier = await Q.listEarlierMergedPrTests(db, ctx.repositoryId, ctx.prNumber ?? -1, ctx.runId);
  const out: Rechecked[] = [];
  for (const { test, service } of earlier) {
    const file = test.mergedInto;
    if (!file) continue;
    const content = await readIfExists(join(ctx.root, file));
    const present = testsOf(file, content).find((t) => t.name === test.name);
    if (!present) {
      await Q.updateTest(db, test.id, { state: "dropped" });
      out.push({ test: test.name, outcome: "no longer in the PR" });
      continue;
    }
    const rerun = () => ctx.executor.exec(buildTestCommand(ctx.testCommand, file, test.name), { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs });
    let run = await rerun();
    // A test that timed out on a busy machine is no reason to take it out.
    if (run.code !== 0) run = await rerun();
    if (run.code === 0) {
      out.push({ test: test.name, outcome: "still passes" });
      continue;
    }
    const errorOutput = trimOutput(failureText(run));
    if (run.timedOut || !TEST_RAN_AND_FAILED.test(failureText(run))) {
      await recorder.event("recheck.skipped", { test: test.name, error: errorOutput });
      out.push({ test: test.name, outcome: "could not be run this time; left as it is" });
      continue;
    }
    const source = await readIfExists(join(ctx.root, service.path));
    const analyst = await retryInfra(ctx, "bug_analyst", () =>
      ctx.ai.run({
        role: "bug_analyst",
        instructions: INSTRUCTIONS.bug_analyst,
        pack: buildBugAnalystPack({
          servicePath: service.path,
          serviceSource: source,
          testCode: present.text,
          errorOutput,
          claimReason: "This test passed when it was added and fails after the PR author pushed new commits. Decide whether the test is out of date or the new code is wrong.",
        }),
        cwd: ctx.root,
        writablePaths: [],
        timeoutSec: ctx.aiTimeoutSec,
      }),
    );
    const a = analyst.output as unknown as BugAnalystResult;
    await stageWithoutTest(ctx, file, content, test.name);
    if (a.verdict === "bad_test") {
      await Q.updateTest(db, test.id, { state: "dropped" });
      out.push({ test: test.name, outcome: "out of date after the new commits; removed, and the changed lines are tested again" });
    } else {
      await Q.updateTest(db, test.id, { state: "proving" });
      await Q.insertAnalysis(db, {
        runId: ctx.runId,
        source: "engine",
        verdict: a.verdict,
        summary: a.summary,
        intentQuestion: a.intentQuestion,
        reasoning: a.reasoning,
        lines: a.lines,
        suggestedFix: a.suggestedFix,
        provingTestId: test.id,
      });
      out.push({ test: test.name, outcome: `fails after the new commits: ${a.summary}` });
    }
    await recorder.event("recheck.failed", { test: test.name, verdict: a.verdict });
  }
  return out;
}

export interface MissedBug {
  file: string;
  line: number;
  original: string;
  replacement: string;
}

/** Tonight's missed bugs in the changed lines, which often point at logic nobody checked. */
export async function missedBugsOf(ctx: TargetContext, limit = 40): Promise<string[]> {
  const out: string[] = [];
  for (const service of await Q.listServices(ctx.db, ctx.targetId)) {
    for (const m of await Q.listMutants(ctx.db, service.id)) {
      if (m.statusBefore === "killed" || m.skipReason === "noise") continue;
      out.push(`${service.path}:${m.line} ${describeBug({ ...m, line: undefined }, (t) => `\`${t}\``)} (${m.mutator})`);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export interface Suspicion {
  title: string;
  description: string;
  file: string;
  line: number;
}

/** Retries for a review's sessions. Main waits for the reviews, so none of them may go on for long. */
const REVIEW_RETRIES = 5;
const PROOF_RETRIES = 1;

type ProveOutcome = { proven: true; analysisId: string } | { proven: false; why: string };

/**
 * A suspicion becomes a proven problem only when Tirion writes a test that FAILS on the current
 * code, repeatedly, for a reason that is not a broken test file (docs/04 4.3). Then the Bug
 * Analyst explains it.
 */
export async function proveSuspicion(ctx: TargetContext, s: Suspicion): Promise<ProveOutcome> {
  const { db } = ctx;
  const wb = workbenchPathFor(s.file, await findExistingTestFile(ctx.root, s.file), await trackedFiles(ctx));
  const wbAbs = join(ctx.root, wb);
  const before = await snapshotTree(ctx.root, ctx.executor);
  const cleanup = async () => {
    await rm(wbAbs, { force: true });
    for (const rel of changedPaths(before, await snapshotTree(ctx.root, ctx.executor))) {
      if (rel === wb) continue;
      const res = await ctx.git.tryRun(`checkout -q -- ${shQuote(rel)}`);
      if (res.code !== 0) await rm(join(ctx.root, rel), { force: true });
    }
  };
  try {
    try {
      const ai = await retryInfra(ctx, "pr_proof", () =>
        ctx.ai.run({
          role: "test_writer",
          instructions: INSTRUCTIONS.test_writer,
          pack: buildProvingPack({ title: s.title, description: s.description, file: s.file, line: s.line, workbenchPath: wb, workbenchContent: "", testCommand: ctx.testCommand }),
          cwd: ctx.root,
          writablePaths: [wb],
          timeoutSec: ctx.aiTimeoutSec,
        }),
        PROOF_RETRIES,
      );
      const { result } = ai.output as unknown as TestWriterResult;
      if (result === "UNCATCHABLE") return { proven: false, why: "the writer could not show it with a test" };
    } catch (e) {
      // A proof is a test that fails, which Tirion takes for unfinished work. The test is judged below.
      if (!(e instanceof AiCheckFailed)) {
        if (e instanceof AiOutputError) return { proven: false, why: "bad output" };
        throw e;
      }
    }

    const code = await readIfExists(wbAbs);
    const tests = testsOf(wb, code);
    const only = tests.length === 1 ? tests[0] : undefined;
    if (!only) return { proven: false, why: `expected one test, found ${tests.length}` };
    const touched = changedPaths(before, await snapshotTree(ctx.root, ctx.executor)).filter((p) => p !== wb);
    if (touched.length > 0) return { proven: false, why: `changed other files: ${touched.join(", ")}` };
    const bad =
      checkSyntax(wb, code) ?? checkImports(wb, code, ctx.dependencies) ?? checkReadsSource(wb, code) ?? checkToStringOnImports(wb, code);
    if (bad) return { proven: false, why: `${bad.reason}: ${bad.detail}` };

    let lastOutput = "";
    for (let i = 0; i < 3; i++) {
      const run = await ctx.executor.exec(buildTestCommand(ctx.testCommand, wb, only.name), { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs });
      lastOutput = failureText(run);
      if (run.code === 0) return { proven: false, why: "the test passes on the current code" };
      if (NOT_A_FAILURE.test(lastOutput)) return { proven: false, why: "the test file is broken, not the code" };
    }

    const errorOutput = trimOutput(lastOutput);
    const source = await readIfExists(join(ctx.root, s.file));
    const analyst = await retryInfra(ctx, "bug_analyst", () =>
      ctx.ai.run({
        role: "bug_analyst",
        instructions: INSTRUCTIONS.bug_analyst,
        pack: buildBugAnalystPack({ servicePath: s.file, serviceSource: source, testCode: only.text, errorOutput, claimReason: `${s.title}: ${s.description}` }),
        cwd: ctx.root,
        writablePaths: [],
        timeoutSec: ctx.aiTimeoutSec,
      }),
      REVIEW_RETRIES,
    );
    const a = analyst.output as unknown as BugAnalystResult;
    if (a.verdict === "bad_test") return { proven: false, why: "the analyst found the test wrong" };

    const services = await Q.listServices(db, ctx.targetId);
    const service = services.find((x) => x.path === s.file) ?? services[0];
    const proving = service
      ? await Q.insertTest(db, { jobId: await anyJobId(ctx, service.id), serviceId: service.id, targetId: ctx.targetId, name: only.name, code: only.text, state: "proving", snapshot: code })
      : null;
    const analysis = await Q.insertAnalysis(db, {
      runId: ctx.runId,
      source: "pr_reviewer",
      verdict: a.verdict,
      summary: a.summary,
      intentQuestion: a.intentQuestion,
      reasoning: a.reasoning,
      lines: a.lines.length ? a.lines : [{ file: s.file, line: s.line }],
      suggestedFix: a.suggestedFix,
      provingTestId: proving?.id,
    });
    await ctx.recorder.event("bug.found", { source: "pr_reviewer", verdict: a.verdict, summary: a.summary });
    return { proven: true, analysisId: analysis.id };
  } finally {
    await cleanup();
  }
}

/** `tests.job_id` is required; a reviewer's proof has no job of its own, so it hangs off the target's first job. */
async function anyJobId(ctx: TargetContext, serviceId: string): Promise<string> {
  const jobs = await Q.listJobs(ctx.db, ctx.targetId);
  const job = jobs.find((j) => j.serviceId === serviceId) ?? jobs[0];
  if (job) return job.id;
  const [created] = await Q.insertJobs(ctx.db, [{ targetId: ctx.targetId, serviceId, mutantIds: [], queue: "survived", status: "possible_real_bug", outcomeReason: "reviewer proof" }]);
  return (created as { id: string }).id;
}

export interface ReviewResult {
  suspicions: number;
  proven: number;
  quiet: string[];
}

/** The PR reviewer, after the PR's tests are done. Reports only what a failing test proves. */
export async function reviewPr(ctx: TargetContext, gh: GitHub, pr: Pick<PullInfo, "number" | "title" | "body">): Promise<ReviewResult> {
  await ctx.recorder.event("review.started", { pr: pr.number });
  const diff = await gh.getPullDiff(pr.number);
  const missed = await missedBugsOf(ctx);
  const review = retryInfra(ctx, "pr_reviewer", () =>
    ctx.ai.run({
      role: "pr_reviewer",
      instructions: INSTRUCTIONS.pr_reviewer,
      pack: buildReviewerPack({ title: pr.title, description: pr.body, diff: trimOutput(diff, 60_000), missedBugs: missed }),
      cwd: ctx.root,
      writablePaths: [],
      timeoutSec: ctx.aiTimeoutSec,
    }),
    REVIEW_RETRIES,
  );
  const res = await review.catch((e: unknown) => {
    if (e instanceof AiOutputError) return null; // the PR's tests are done; it only goes without a review
    throw e;
  });
  if (!res) {
    await ctx.recorder.event("review.failed", { pr: pr.number });
    return { suspicions: 0, proven: 0, quiet: [] };
  }
  const suspicions = (res.output as unknown as PrReviewerResult).suspicions;
  const quiet: string[] = [];
  let proven = 0;
  for (const s of suspicions) {
    if (ctx.shouldStop()) break;
    const outcome = await proveSuspicion(ctx, s).catch((e: unknown): ProveOutcome => {
      if (e instanceof AiOutputError) return { proven: false, why: "no usable answer" };
      throw e;
    });
    if (outcome.proven) proven++;
    else quiet.push(`${s.title}: ${outcome.why}`); // unproven suspicions are never reported (ADR-0009)
  }
  await ctx.recorder.event("review.done", { pr: pr.number, suspicions: suspicions.length, proven, dropped: quiet });
  return { suspicions: suspicions.length, proven, quiet };
}
