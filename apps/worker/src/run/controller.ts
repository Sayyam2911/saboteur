import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskJournalStore,
  type OmegaDurableTaskStepDefinition,
} from "@future-agi/omega-core";
import * as Q from "@saboteur/db";
import { resolveSettings, type JsonValue, type RunStatus } from "@saboteur/shared";
import type { AiClient } from "../ai/client.ts";
import type { TargetContext } from "../engine/context.ts";
import { reviewPr, recheckEarlierTests, type Rechecked } from "../engine/pr-review.ts";
import { Recorder } from "../engine/recorder.ts";
import { excludeSaboteurFiles, resolveTestCommand } from "../engine/scan.ts";
import { runTarget } from "../engine/target.ts";
import { upsertSummaryComment } from "../engine/publish.ts";
import type { Checkout, RunEnvironment } from "../env/environment.ts";
import type { GitHub } from "../github/client.ts";
import { Git, type ChangedLines } from "../git/git.ts";
import { loadDependencies } from "../judge/judge.ts";
import { buildReport, collectPrCommentInput, renderMainPrBody, renderPrComment } from "../report/report.ts";
import { runReporter } from "../report/reporter.ts";
import type { SonarClient } from "../sonar/client.ts";
import { localDate } from "./time.ts";

type Repo = NonNullable<Awaited<ReturnType<typeof Q.getRepository>>>;

/** Set by the "Stop run" command, in this process and in the database. */
export class RunSignals {
  stop = false;
}

export interface RunDeps {
  db: Q.Db;
  ai: AiClient;
  sonar: SonarClient;
  gh: GitHub;
  env: RunEnvironment;
  /** Omega's durable-task journal, in the same database (docs/06-durability.md). */
  journal: OmegaDurableTaskJournalStore;
  repo: Repo;
  /** Clone and push URL. Never contains a token. */
  repoUrl: string;
  /** Auth environment for git on the worker's machine (see `githubAuthEnv`). */
  gitEnv: Record<string, string>;
  authorEmail: string;
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** `runs/`: one readable log per run (N5). Null turns the file log off. */
  logsRoot: string | null;
  /** Base URL of the dashboard, for links in PR text. */
  reportBaseUrl: string | null;
  aiTimeoutSec: number;
  testTimeoutMs: number;
  scanConcurrency: number;
  signals: RunSignals;
}

interface TargetPlan {
  id: string;
  kind: "main" | "pr";
  prNumber: number | null;
  headSha: string;
  baseSha: string | null;
  baseRef: string;
  headRef: string;
  title: string;
  body: string;
  /** Why the target is not worked at all (a fork, or no new commits). */
  skip: string | null;
  fork: boolean;
}

const MAX_TARGET_ATTEMPTS = 3;
const FINISHED_TARGET = ["pushed", "done", "skipped", "baseline_failed"];
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value ?? null)) as JsonValue;

// ---- Omega phases ----------------------------------------------------------------------------

/**
 * One phase of a night is one Omega epoch. A phase that finished replays from the journal; one
 * that failed gets a new epoch; one interrupted by a crash is taken over (a single worker means
 * the earlier driver is gone). docs/06-durability.md 6.2.
 */
export async function phaseState(journal: OmegaDurableTaskJournalStore, taskId: string, phase: string) {
  const records = (await journal.list({ taskId })).filter((r) => r.epochId.startsWith(`${phase}#`));
  const numbers = records.map((r) => Number(r.epochId.split("#")[1]));
  const latest = numbers.length ? Math.max(...numbers) : 0;
  const latestRecords = records.filter((r) => r.epochId === `${phase}#${latest}`);
  const failed = latestRecords.some((r) => r.status === "failed");
  const attempt = latest === 0 ? 1 : failed ? latest + 1 : latest;
  const takeOver = !failed ? latestRecords.filter((r) => r.status === "started").map((r) => r.stepId) : [];
  return { attempt, takeOver };
}

export async function runPhase(deps: RunDeps, runId: string, phase: string, steps: OmegaDurableTaskStepDefinition[]) {
  const { attempt, takeOver } = await phaseState(deps.journal, runId, phase);
  const receipt = await runOmegaDurableTaskEpoch({
    taskId: runId,
    epochId: `${phase}#${attempt}`,
    steps,
    journal: deps.journal,
    claimLeaseMs: 12 * 3600_000,
    takeOverStepIds: takeOver,
  });
  return { attempt, receipt };
}

const resultOf = <T>(receipt: { steps: readonly { stepId: string; result?: JsonValue }[] }, stepId: string): T | undefined =>
  receipt.steps.find((s) => s.stepId === stepId)?.result as T | undefined;

// ---- planning the night ----------------------------------------------------------------------

async function planTargets(deps: RunDeps, runId: string): Promise<TargetPlan[]> {
  const { db, gh, repo } = deps;
  const settings = resolveSettings(repo.settings);
  const existing = await Q.listTargets(db, runId);
  const find = (kind: string, pr: number | null) => existing.find((t) => t.kind === kind && (t.prNumber ?? null) === pr);
  const plans: TargetPlan[] = [];

  const mainSha = await gh.getBranchSha(repo.defaultBranch);
  const fresh = await Q.getRepository(db, repo.id);
  const lastScanned = fresh?.lastScannedMainSha ?? null;
  const mainRow =
    find("main", null) ??
    (await Q.createTarget(db, { runId, kind: "main", baseSha: lastScanned, headSha: mainSha, branch: `saboteur/${localDate(deps.now(), settings.timezone)}` }));
  plans.push({
    id: mainRow.id,
    kind: "main",
    prNumber: null,
    headSha: mainSha,
    baseSha: lastScanned,
    baseRef: repo.defaultBranch,
    headRef: mainRow.branch ?? "",
    title: "",
    body: "",
    skip: lastScanned === mainSha ? "no new commits on the default branch since the last run" : null,
    fork: false,
  });

  const self = `${repo.owner}/${repo.name}`.toLowerCase();
  for (const pr of await gh.listOpenPulls()) {
    const fork = pr.headRepo.toLowerCase() !== self;
    const previous = await Q.getPrComment(db, repo.id, pr.number);
    // A PR with no new commits since Saboteur's last run is skipped (docs/04 4.1).
    if (!fork && previous?.lastRunHeadSha === pr.headSha) continue;
    const row =
      find("pr", pr.number) ??
      (await Q.createTarget(db, { runId, kind: "pr", prNumber: pr.number, baseSha: pr.baseSha, headSha: pr.headSha, branch: pr.headRef }));
    plans.push({
      id: row.id,
      kind: "pr",
      prNumber: pr.number,
      headSha: pr.headSha,
      baseSha: pr.baseSha,
      baseRef: pr.baseRef,
      headRef: pr.headRef,
      title: pr.title,
      body: pr.body,
      skip: fork ? "this PR comes from a fork, so Saboteur cannot push to it" : null,
      fork,
    });
  }
  return plans;
}

// ---- one target ------------------------------------------------------------------------------

function reportUrl(deps: RunDeps, runId: string): string | null {
  return deps.reportBaseUrl ? `${deps.reportBaseUrl.replace(/\/$/, "")}/runs/${runId}` : null;
}

/** Logs every AI session with its role, length and usage, whatever part of the night started it. */
function recordedAi(ai: AiClient, recorder: Recorder): AiClient {
  return {
    run: async (request) => {
      const startedAt = Date.now();
      const seconds = () => Math.round((Date.now() - startedAt) / 1000);
      try {
        const res = await ai.run(request);
        await recorder.event("ai.session", { role: request.role, seconds: seconds(), tokens: res.tokens ?? null, cost: res.cost ?? null });
        return res;
      } catch (e) {
        await recorder.event("ai.session", { role: request.role, seconds: seconds(), error: (e as Error).message.slice(0, 200) });
        throw e;
      }
    },
  };
}

async function openCtx(deps: RunDeps, runId: string, plan: TargetPlan, checkout: Checkout, recorder: Recorder, shouldStop: () => boolean, changed: ChangedLines | null): Promise<TargetContext> {
  const settings = resolveSettings(deps.repo.settings);
  await excludeSaboteurFiles(checkout.root);
  return {
    db: deps.db,
    recorder,
    ai: recordedAi(deps.ai, recorder),
    executor: checkout.executor,
    git: new Git(checkout.executor, checkout.root),
    root: checkout.root,
    runId,
    repositoryId: deps.repo.id,
    targetId: plan.id,
    targetKind: plan.kind,
    prNumber: plan.prNumber,
    changedLines: changed,
    settings,
    testCommand: await resolveTestCommand(checkout.root, settings),
    dependencies: await loadDependencies(checkout.root),
    shouldStop,
    sleep: deps.sleep,
    aiTimeoutSec: deps.aiTimeoutSec,
    testTimeoutMs: deps.testTimeoutMs,
    scanConcurrency: deps.scanConcurrency,
  };
}

const checkoutKey = (runId: string, plan: TargetPlan) => `${runId}-${plan.id}`;

async function skipTarget(deps: RunDeps, recorder: Recorder, plan: TargetPlan, reason: string) {
  await Q.updateTarget(deps.db, plan.id, { status: "skipped", skipReason: reason });
  await recorder.event("target.skipped", { targetId: plan.id, kind: plan.kind, pr: plan.prNumber, reason });
  return { status: "skipped", reason, complete: false };
}

/** Does any changed file belong to a category (and is not a test)? Otherwise there is nothing to scan. */
function hasCategoryCode(changed: ChangedLines, patterns: string[]): boolean {
  return [...changed.keys()].some((f) => !/\.(spec|test)\.tsx?$/.test(f) && patterns.some((p) => posix.matchesGlob(f, p)));
}

async function workTarget(deps: RunDeps, runId: string, plan: TargetPlan, recorder: Recorder, shouldStop: () => boolean) {
  const { db } = deps;
  const row = (await Q.listTargets(db, runId)).find((t) => t.id === plan.id);
  if (!row) throw new Error(`target ${plan.id} is missing`);
  if (FINISHED_TARGET.includes(row.status)) return { status: row.status, replayed: true, complete: row.status !== "skipped", rechecked: [] as Rechecked[] };
  if (plan.skip) return skipTarget(deps, recorder, plan, plan.skip);
  if (row.status === "pending" && shouldStop()) return skipTarget(deps, recorder, plan, "not reached before the run went to wrap-up");

  const checkout = await deps.env.open({ key: checkoutKey(runId, plan), repoUrl: deps.repoUrl, sha: plan.headSha });
  if (checkout.fresh && ["scanning", "working", "merging"].includes(row.status)) await Q.resetMergedTests(db, plan.id);

  const settings = resolveSettings(deps.repo.settings);
  const probe = new Git(checkout.executor, checkout.root);
  let changed: ChangedLines | null = null;
  try {
    if (plan.kind === "pr") changed = await probe.changedLinesRange(`origin/${plan.baseRef}...${plan.headSha}`);
    else if (plan.baseSha) changed = await probe.changedLines(plan.baseSha, plan.headSha);
  } catch (e) {
    // The earlier commit is no longer in the history (a force push): scan everything.
    await recorder.event("diff.fallback", { targetId: plan.id, error: (e as Error).message.split("\n")[0] ?? "" });
  }
  if (changed && !hasCategoryCode(changed, settings.categories.map((c) => c.pattern))) {
    // Remember the head, so this PR is not looked at again until it has new commits.
    if (plan.prNumber) await Q.upsertPrComment(db, { repositoryId: deps.repo.id, prNumber: plan.prNumber, body: "", lastRunHeadSha: plan.headSha });
    return skipTarget(deps, recorder, plan, "no code changes in the categories");
  }

  await Q.updateTarget(db, plan.id, { status: "scanning", headSha: plan.headSha });
  const ctx = await openCtx(deps, runId, plan, checkout, recorder, shouldStop, changed);
  const rechecked = plan.kind === "pr" ? await recheckEarlierTests(ctx) : [];
  const date = localDate(deps.now(), settings.timezone);
  const outcome = await runTarget(ctx, {
    sonar: deps.sonar,
    publish: {
      gh: deps.gh,
      remoteUrl: deps.repoUrl,
      gitEnv: deps.gitEnv,
      hostGit: checkout.hostGit,
      authorEmail: deps.authorEmail,
      kind: plan.kind,
      startSha: await ctx.git.head(),
      baseBranch: plan.baseRef,
      headBranch: plan.kind === "pr" ? plan.headRef : undefined,
      date,
      prTitle: `Saboteur: stronger tests (${date})`,
      prBody: async () => renderMainPrBody(await buildReport(db, runId), reportUrl(deps, runId)),
    },
  });
  if (outcome.status === "baseline_failed") return { status: "baseline_failed", reason: outcome.reason, complete: false, rechecked };
  return { status: outcome.publish.status, complete: outcome.complete, tests: outcome.publish.tests, commitSha: outcome.publish.commitSha ?? null, rechecked };
}

async function reviewTarget(deps: RunDeps, runId: string, plan: TargetPlan, recorder: Recorder, shouldStop: () => boolean) {
  const row = (await Q.listTargets(deps.db, runId)).find((t) => t.id === plan.id);
  if (!row || row.status === "skipped" || row.status === "baseline_failed" || shouldStop()) return { skipped: true };
  const checkout = await deps.env.open({ key: checkoutKey(runId, plan), repoUrl: deps.repoUrl, sha: plan.headSha });
  const ctx = await openCtx(deps, runId, plan, checkout, recorder, shouldStop, null);
  const res = await reviewPr(ctx, deps.gh, { number: plan.prNumber ?? 0, title: plan.title, body: plan.body });
  return { skipped: false, suspicions: res.suspicions, proven: res.proven };
}

async function commentOnPr(deps: RunDeps, runId: string, plan: TargetPlan, recorder: Recorder, rechecked: Rechecked[]) {
  if (plan.fork || plan.skip || !plan.prNumber) return { commented: false };
  const row = (await Q.listTargets(deps.db, runId)).find((t) => t.id === plan.id);
  if (!row) return { commented: false };
  if (row.status === "skipped") return { commented: false };
  const input = await collectPrCommentInput(deps.db, runId, plan.id, reportUrl(deps, runId));
  const body = renderPrComment({ ...input, rechecked });
  await upsertSummaryComment({ db: deps.db, recorder, repositoryId: deps.repo.id, sleep: deps.sleep }, deps.gh, plan.prNumber, body, row.commitSha ?? plan.headSha);
  return { commented: true };
}

async function advanceMain(deps: RunDeps, plan: TargetPlan, work: { complete?: boolean; status?: string } | undefined) {
  // Only a main target that completed moves the marker, so an interrupted run skips nothing.
  if (plan.kind === "main" && work?.complete && work.status !== "skipped" && work.status !== "baseline_failed") {
    await Q.setLastScannedMainSha(deps.db, deps.repo.id, plan.headSha);
    return { advanced: true };
  }
  return { advanced: false };
}

async function runOneTarget(deps: RunDeps, runId: string, plan: TargetPlan, recorder: Recorder, shouldStop: () => boolean): Promise<void> {
  for (;;) {
    const { attempt } = await phaseState(deps.journal, runId, `target:${plan.id}`);
    if (attempt > MAX_TARGET_ATTEMPTS) {
      await skipTarget(deps, recorder, plan, "error: the target kept failing; see the run log");
      await deps.env.release(checkoutKey(runId, plan));
      return;
    }
    const steps: OmegaDurableTaskStepDefinition[] = [
      { stepId: "work", stepKind: "activity", input: { targetId: plan.id }, handler: async () => ({ result: json(await workTarget(deps, runId, plan, recorder, shouldStop)) }) },
    ];
    if (plan.kind === "pr") {
      steps.push(
        { stepId: "review", stepKind: "activity", input: { targetId: plan.id }, handler: async () => ({ result: json(await reviewTarget(deps, runId, plan, recorder, shouldStop)) }) },
        {
          stepId: "comment",
          stepKind: "activity",
          input: { targetId: plan.id },
          handler: async ({ priorResults }) => ({
            result: json(await commentOnPr(deps, runId, plan, recorder, ((priorResults.work as { rechecked?: Rechecked[] } | undefined)?.rechecked) ?? [])),
          }),
        },
      );
    } else {
      steps.push({
        stepId: "advance",
        stepKind: "activity",
        input: { targetId: plan.id },
        handler: async ({ priorResults }) => ({ result: json(await advanceMain(deps, plan, priorResults.work as { complete?: boolean; status?: string } | undefined)) }),
      });
    }
    const { receipt } = await runPhase(deps, runId, `target:${plan.id}`, steps);
    if (receipt.status === "succeeded") {
      await deps.env.release(checkoutKey(runId, plan));
      return;
    }
    const failed = receipt.steps.find((s) => s.status === "failed");
    await recorder.event("target.failed", { targetId: plan.id, attempt, step: failed?.stepId ?? "", error: (failed?.error ?? "").split("\n")[0] ?? "" });
    await deps.sleep(Math.min(30_000 * 2 ** (attempt - 1), 10 * 60_000));
  }
}

// ---- the whole run ---------------------------------------------------------------------------

async function finalStatus(deps: RunDeps, runId: string): Promise<RunStatus> {
  const run = await Q.getRun(deps.db, runId);
  if (run?.stopRequested) return "stopped";
  const targets = await Q.listTargets(deps.db, runId);
  const events = await Q.listEvents(deps.db, runId);
  const wrapped = events.some((e) => e.type === "target.wrapup") || targets.some((t) => t.skipReason?.startsWith("not reached"));
  if (wrapped) return "partial";
  const worked = targets.filter((t) => t.skipReason !== "no new commits on the default branch since the last run");
  const errored = worked.filter((t) => t.skipReason?.startsWith("error:"));
  if (worked.length > 0 && errored.length === worked.length) return "failed";
  return "complete";
}

/**
 * One night, start to finish (docs/02-architecture.md "A night"). Safe to call again after a
 * crash: finished phases replay from Omega's journal and unfinished work resumes from the database.
 */
export async function executeRun(deps: RunDeps, runId: string): Promise<RunStatus> {
  const { db } = deps;
  const run = await Q.getRun(db, runId);
  if (!run) throw new Error(`run ${runId} not found`);
  const settings = resolveSettings(deps.repo.settings);
  const resumed = run.startedAt !== null;
  const started = run.startedAt ?? deps.now();
  const deadline = run.deadlineAt ?? new Date(started.getTime() + settings.timeLimitHours * 3600_000);
  const logDir = deps.logsRoot ? join(deps.logsRoot, runId) : null;
  if (!resumed) {
    await Q.updateRun(db, runId, { status: "preparing", startedAt: started, deadlineAt: deadline, logPath: logDir, omegaRunId: runId });
  }
  deps.signals.stop = run.stopRequested || deps.signals.stop;
  const recorder = new Recorder(db, runId, logDir);
  await recorder.event(resumed ? "worker.resumed" : "run.started", { trigger: run.trigger, deadline: deadline.toISOString() });

  const wrapUpAt = deadline.getTime() - settings.wrapUpMinutes * 60_000;
  const shouldStop = () => deps.signals.stop || deps.now().getTime() >= wrapUpAt;

  const prepare = await runPhase(deps, runId, "prepare", [
    { stepId: "plan", stepKind: "activity", input: { runId }, handler: async () => ({ result: json(await planTargets(deps, runId)) }) },
  ]);
  if (prepare.receipt.status !== "succeeded") {
    const error = prepare.receipt.steps.find((s) => s.status === "failed")?.error ?? "unknown";
    await Q.updateRun(db, runId, { status: "failed", endedAt: deps.now() });
    await recorder.event("run.finished", { status: "failed", error });
    throw new Error(`could not plan the night: ${error}`);
  }
  const plans = resultOf<TargetPlan[]>(prepare.receipt, "plan") ?? [];
  await Q.updateRun(db, runId, { status: "working" });
  await recorder.event("run.planned", { targets: plans.map((p) => ({ kind: p.kind, pr: p.prNumber, skip: p.skip })) });

  for (const plan of plans) {
    if (shouldStop()) await Q.updateRun(db, runId, { status: "wrapping_up" });
    await runOneTarget(deps, runId, plan, recorder, shouldStop);
  }

  const status = await finalStatus(deps, runId);
  const finish = await runPhase(deps, runId, "finish", [
    {
      stepId: "report",
      stepKind: "activity",
      input: { runId },
      handler: async () => {
        await Q.updateRun(db, runId, { status, endedAt: deps.now() });
        const report = await buildReport(db, runId);
        const dir = await mkdtemp(join(tmpdir(), "saboteur-reporter-"));
        try {
          Object.assign(report, await runReporter(db, recordedAi(deps.ai, recorder), runId, report, dir, deps.aiTimeoutSec, deps.sleep));
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
        await Q.updateRun(db, runId, { report: json(report) });
        await recorder.event("run.finished", { status });
        return { result: { status } };
      },
    },
  ]);
  if (finish.receipt.status !== "succeeded") {
    await recorder.event("run.report_failed", { error: finish.receipt.steps.find((s) => s.status === "failed")?.error ?? "" });
    await Q.updateRun(db, runId, { status, endedAt: deps.now() });
  }
  return status;
}
