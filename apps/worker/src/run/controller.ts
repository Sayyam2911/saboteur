import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskJournalStore,
  type OmegaDurableTaskStepDefinition,
} from "@future-agi/omega-core";
import * as Q from "@saboteur/db";
import { TERMINAL_JOB_STATUSES, resolveSettings, type JsonValue, type RunStatus } from "@saboteur/shared";
import type { AiClient, AiUsage } from "../ai/client.ts";
import type { BugPlanter, TargetContext } from "../engine/context.ts";
import { reviewPr, recheckEarlierTests, type Rechecked } from "../engine/pr-review.ts";
import { Recorder } from "../engine/recorder.ts";
import { excludeSaboteurFiles, resolveTestCommand } from "../engine/scan.ts";
import { prepareCheckout, runTarget } from "../engine/target.ts";
import { upsertSummaryComment } from "../engine/publish.ts";
import type { Checkout, RunEnvironment } from "../env/environment.ts";
import type { GitHub } from "../github/client.ts";
import { Slots } from "./slots.ts";
import { Git, type ChangedLines, type GitAuth } from "../git/git.ts";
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
  gitEnv: GitAuth;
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
  bugPlanter: BugPlanter;
  /** Files of main worked at once, and pull requests worked at once. */
  parallelFiles: number;
  /** Recorded AI cost, in dollars, at which a run goes to wrap-up. Null: no limit. */
  maxRunCost: number | null;
  /** How long the run's log may stay quiet before a "still working" line. Default two minutes. */
  quietMs?: number;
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
/** A long AI session logs nothing until it ends: after this long without a line, one says how far the run is. */
const QUIET_MS = 2 * 60_000;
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

async function planTargets(deps: RunDeps, runId: string, recorder: Recorder): Promise<TargetPlan[]> {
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
  const main: TargetPlan = {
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
  };

  const self = `${repo.owner}/${repo.name}`.toLowerCase();
  const unchanged: number[] = [];
  for (const pr of await gh.listOpenPulls()) {
    if (pr.headRef.startsWith("saboteur/")) continue; // Saboteur's own tests
    const fork = pr.headRepo.toLowerCase() !== self;
    const previous = await Q.getPrComment(db, repo.id, pr.number);
    // A PR with no new commits since Saboteur's last run is skipped (docs/04 4.1).
    if (!fork && previous?.lastRunHeadSha === pr.headSha) {
      unchanged.push(pr.number);
      continue;
    }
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
  if (unchanged.length > 0) await recorder.event("pulls.unchanged", { prs: unchanged });
  // Pull requests first: they are small, and someone is waiting to merge them.
  return [...plans, main];
}

// ---- one target ------------------------------------------------------------------------------

function reportUrl(deps: RunDeps, runId: string): string | null {
  return deps.reportBaseUrl ? `${deps.reportBaseUrl.replace(/\/$/, "")}/runs/${runId}` : null;
}

/** What a run's AI sessions have cost so far, over restarts too. */
class Spending {
  total = 0;
  static async of(db: Q.Db, runId: string): Promise<Spending> {
    const spending = new Spending();
    for (const e of await Q.listEvents(db, runId)) {
      if (e.type === "ai.session") spending.add((e.payload as { cost?: unknown }).cost);
    }
    return spending;
  }
  add(cost: unknown): void {
    if (typeof cost === "number") this.total += cost;
  }
}

/** What SonarQube's quality gate said about the finished branch, if it was asked. */
async function gateStatus(db: Q.Db, runId: string, targetId: string): Promise<string | null> {
  const last = (await Q.listEvents(db, runId)).filter((e) => e.type === "sonar.gate" && (e.payload as { targetId?: unknown }).targetId === targetId).at(-1);
  return last ? String((last.payload as { status?: unknown }).status) : null;
}

/** The run's journal: the `events` table and its folder in `runs/`. */
export function openRecorder(deps: Pick<RunDeps, "db" | "repo" | "logsRoot">, runId: string): Recorder {
  return new Recorder(deps.db, runId, deps.logsRoot ? join(deps.logsRoot, runId) : null, {
    timeZone: resolveSettings(deps.repo.settings).timezone,
    title: `${deps.repo.owner}/${deps.repo.name}`,
  });
}

/** How far the run is, for the log. */
async function progressOf(db: Q.Db, runId: string) {
  const counts = await Q.jobCounts(db, runId);
  const finished = (await Q.listEvents(db, runId)).filter((e) => e.type === "service.done");
  return {
    files: new Set(finished.map((e) => (e.payload as { service?: unknown }).service)).size,
    total: Object.values(counts).reduce((a, b) => a + b, 0),
    done: TERMINAL_JOB_STATUSES.reduce((n, s) => n + (counts[s] ?? 0), 0),
    accepted: counts.accepted ?? 0,
  };
}

const secondsBetween = (from: Date, to: Date): number => Math.max(0, Math.round((to.getTime() - from.getTime()) / 1000));

/** What the last line of the log says about the whole run: its length, restarts and human hands. */
async function wholeRun(db: Q.Db, runId: string, spending: Spending) {
  const events = await Q.listEvents(db, runId);
  const count = (type: string) => events.filter((e) => e.type === type).length;
  const [first] = events;
  return {
    seconds: first ? secondsBetween(first.at, await Q.databaseTime(db)) : 0,
    ...(await progressOf(db, runId)),
    cost: spending.total,
    restarts: count("worker.resumed"),
    commands: count("command.received"),
  };
}

/** Logs every AI session with its role, length and usage, whatever part of the night started it. */
function recordedAi(ai: AiClient, recorder: Recorder, spending: Spending): AiClient {
  return {
    run: async (request) => {
      const startedAt = Date.now();
      const session = { role: request.role };
      recorder.sessions.add(session);
      await recorder.aside("ai.started", session);
      const seconds = () => Math.round((Date.now() - startedAt) / 1000);
      try {
        const res = await ai.run(request);
        spending.add(res.cost);
        await recorder.event("ai.session", { role: request.role, seconds: seconds(), tokens: res.tokens ?? null, cost: res.cost ?? null });
        return res;
      } catch (e) {
        const used = (e as { usage?: AiUsage }).usage; // a failed session costs money too
        spending.add(used?.cost);
        await recorder.event("ai.session", { role: request.role, seconds: seconds(), tokens: used?.tokens ?? null, cost: used?.cost ?? null, error: (e as Error).message.slice(0, 200) });
        throw e;
      } finally {
        recorder.sessions.delete(session);
      }
    },
  };
}

/** What every target of one run shares. */
interface Night {
  recorder: Recorder;
  spending: Spending;
  /** What the pull requests and main's lanes share. Null when only one thing runs at a time. */
  slots: Slots | null;
  /** One whole test suite at a time, across all targets. */
  suites: Slots;
  shouldStop(): boolean;
}

async function openCtx(deps: RunDeps, runId: string, plan: TargetPlan, checkout: Checkout, night: Night, changed: ChangedLines | null): Promise<TargetContext> {
  const { recorder, shouldStop } = night;
  const settings = resolveSettings(deps.repo.settings);
  await excludeSaboteurFiles(checkout.root);
  return {
    db: deps.db,
    recorder,
    ai: recordedAi(deps.ai, recorder, night.spending),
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
    inSuite: (fn) => night.suites.use(fn),
    sleep: deps.sleep,
    aiTimeoutSec: deps.aiTimeoutSec,
    testTimeoutMs: deps.testTimeoutMs,
    scanConcurrency: deps.scanConcurrency,
    bugPlanter: deps.bugPlanter,
  };
}

const checkoutKey = (runId: string, plan: TargetPlan) => `${runId}-${plan.id}`;
const laneKey = (runId: string, plan: TargetPlan, lane: number) => `${checkoutKey(runId, plan)}-lane${lane}`;

/** Only main is big enough to be worth several checkouts: pull requests run side by side instead. */
const lanesOf = (deps: RunDeps, plan: TargetPlan) => (plan.kind === "main" && deps.parallelFiles > 1 ? deps.parallelFiles : 0);

/** One checkout and container per file worked at once, so no lane sees another's planted bugs. */
async function openLanes(deps: RunDeps, runId: string, plan: TargetPlan, night: Night): Promise<TargetContext[]> {
  return Promise.all(
    Array.from({ length: lanesOf(deps, plan) }, async (_, i) => {
      const checkout = await deps.env.open({ key: laneKey(runId, plan, i + 1), repoUrl: deps.repoUrl, sha: plan.headSha });
      const ctx = await openCtx(deps, runId, plan, checkout, night, null);
      await prepareCheckout(ctx);
      const { slots } = night;
      return slots ? { ...ctx, inTurn: (fn: () => Promise<void>) => slots.use(fn) } : ctx;
    }),
  );
}

async function releaseTarget(deps: RunDeps, runId: string, plan: TargetPlan): Promise<void> {
  for (let i = 1; i <= lanesOf(deps, plan); i++) await deps.env.release(laneKey(runId, plan, i));
  await deps.env.release(checkoutKey(runId, plan));
}

async function skipTarget(deps: RunDeps, recorder: Recorder, plan: TargetPlan, reason: string) {
  await Q.updateTarget(deps.db, plan.id, { status: "skipped", skipReason: reason });
  await recorder.event("target.skipped", { targetId: plan.id, kind: plan.kind, pr: plan.prNumber, reason });
  return { status: "skipped", reason, complete: false };
}

/** Does any changed file belong to a category (and is not a test)? Otherwise there is nothing to scan. */
function hasCategoryCode(changed: ChangedLines, patterns: string[]): boolean {
  return [...changed.keys()].some((f) => !/\.(spec|test)\.tsx?$/.test(f) && patterns.some((p) => posix.matchesGlob(f, p)));
}

async function workTarget(deps: RunDeps, runId: string, plan: TargetPlan, night: Night) {
  const { db } = deps;
  const { recorder, shouldStop } = night;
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
  const ctx = await openCtx(deps, runId, plan, checkout, night, changed);
  if (lanesOf(deps, plan) > 0) ctx.openLanes = () => openLanes(deps, runId, plan, night);
  // Tests can only run once the project's dependencies are there.
  if (plan.kind === "pr") await prepareCheckout(ctx);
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
      // Main starts at its planned commit even when an earlier try already committed on top of it:
      // that commit may still need its pull request.
      startSha: plan.kind === "main" ? plan.headSha : await ctx.git.head(),
      baseBranch: plan.baseRef,
      headBranch: plan.kind === "pr" ? plan.headRef : undefined,
      date,
      prTitle: `Saboteur: stronger tests (${date})`,
      prBody: async () => renderMainPrBody(await buildReport(db, runId), reportUrl(deps, runId), await gateStatus(db, runId, plan.id)),
    },
  });
  if (outcome.status === "baseline_failed") return { status: "baseline_failed", reason: outcome.reason, complete: false, rechecked };
  return { status: outcome.publish.status, complete: outcome.complete, tests: outcome.publish.tests, commitSha: outcome.publish.commitSha ?? null, rechecked };
}

async function reviewTarget(deps: RunDeps, runId: string, plan: TargetPlan, night: Night) {
  const row = (await Q.listTargets(deps.db, runId)).find((t) => t.id === plan.id);
  if (!row || row.status === "skipped" || row.status === "baseline_failed" || night.shouldStop()) return { skipped: true };
  const checkout = await deps.env.open({ key: checkoutKey(runId, plan), repoUrl: deps.repoUrl, sha: plan.headSha });
  const ctx = await openCtx(deps, runId, plan, checkout, night, null);
  const res = await reviewPr(ctx, deps.gh, { number: plan.prNumber ?? 0, title: plan.title, body: plan.body });
  return { skipped: false, suspicions: res.suspicions, proven: res.proven };
}

/** The head this night has dealt with. One it could not check in full is looked at again next night. */
function seenHead(row: { status: string; commitSha: string | null }, plan: TargetPlan, unchecked: readonly string[]): string {
  return row.status === "baseline_failed" || unchecked.length > 0 ? "" : (row.commitSha ?? plan.headSha);
}

async function commentOnPr(deps: RunDeps, runId: string, plan: TargetPlan, recorder: Recorder, rechecked: Rechecked[]) {
  if (plan.fork || plan.skip || !plan.prNumber) return { commented: false };
  const row = (await Q.listTargets(deps.db, runId)).find((t) => t.id === plan.id);
  if (!row) return { commented: false };
  if (row.status === "skipped") return { commented: false };
  const input = await collectPrCommentInput(deps.db, runId, plan.id, reportUrl(deps, runId));
  const body = renderPrComment({ ...input, rechecked });
  await upsertSummaryComment({ db: deps.db, recorder, repositoryId: deps.repo.id, sleep: deps.sleep }, deps.gh, plan.prNumber, body, seenHead(row, plan, input.unchecked ?? []));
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

async function runOneTarget(deps: RunDeps, runId: string, plan: TargetPlan, night: Night): Promise<void> {
  const { recorder } = night;
  let lastTries = 0;
  for (;;) {
    const { attempt } = await phaseState(deps.journal, runId, `target:${plan.id}`);
    // Main is the rest of the night: while there is time it picks up where it failed, and at
    // wrap-up it still gets its tries to push what it has.
    const isLastTry = plan.kind === "pr" || night.shouldStop();
    if (isLastTry) lastTries++;
    if (isLastTry && (plan.kind === "pr" ? attempt : lastTries) > MAX_TARGET_ATTEMPTS) {
      await skipTarget(deps, recorder, plan, "error: the target kept failing; see the run log");
      await releaseTarget(deps, runId, plan);
      return;
    }
    const work = () => workTarget(deps, runId, plan, night);
    const steps: OmegaDurableTaskStepDefinition[] = [
      { stepId: "work", stepKind: "activity", input: { targetId: plan.id }, handler: async () => ({ result: json(await (plan.kind === "pr" && night.slots ? night.slots.use(work) : work())) }) },
    ];
    if (plan.kind === "pr") {
      steps.push(
        { stepId: "review", stepKind: "activity", input: { targetId: plan.id }, handler: async () => ({ result: json(await reviewTarget(deps, runId, plan, night)) }) },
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
      await releaseTarget(deps, runId, plan);
      return;
    }
    const failed = receipt.steps.find((s) => s.status === "failed");
    await recorder.event("target.failed", { targetId: plan.id, attempt, step: failed?.stepId ?? "", error: (failed?.error ?? "").split("\n")[0] ?? "" });
    await deps.sleep(Math.min(30_000 * 2 ** (attempt - 1), plan.kind === "main" ? 2 * 60_000 : 10 * 60_000));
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
  const untested = targets.filter((t) => t.status === "baseline_failed");
  // A night in which nothing could be tested did not complete.
  if (worked.length > 0 && errored.length + untested.length === worked.length) return "failed";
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
  const recorder = openRecorder(deps, runId);
  const limits = { trigger: run.trigger, deadline: deadline.toISOString() };
  if (resumed) {
    const last = (await Q.recentEvents(db, runId, 1))[0];
    const silentSeconds = last ? secondsBetween(last.at, await Q.databaseTime(db)) : null;
    await recorder.event("worker.resumed", { ...limits, silentSeconds, ...(await progressOf(db, runId)) });
  } else await recorder.event("run.started", limits);
  const spending = await Spending.of(db, runId);
  const quietMs = deps.quietMs ?? QUIET_MS;
  const progress = setInterval(() => {
    if (recorder.quietFor() < quietMs) return;
    const now = { seconds: secondsBetween(started, deps.now()), cost: spending.total, sessions: [...recorder.sessions].map((s) => s.role) };
    // Only a line in the log: when the database cannot be reached, the work itself says so.
    void progressOf(db, runId).then((p) => recorder.aside("run.progress", { ...now, ...p })).catch(() => {});
  }, quietMs / 4);
  try {
    return await workNight(deps, runId, recorder, spending, deadline);
  } finally {
    clearInterval(progress);
  }
}

/** The night itself, once its journal is open: plan, work every target, report. */
async function workNight(deps: RunDeps, runId: string, recorder: Recorder, spending: Spending, deadline: Date): Promise<RunStatus> {
  const { db } = deps;
  const settings = resolveSettings(deps.repo.settings);

  const wrapUpAt = deadline.getTime() - settings.wrapUpMinutes * 60_000;
  let limitLogged = false;
  const overBudget = () => {
    if (deps.maxRunCost === null || spending.total < deps.maxRunCost) return false;
    if (!limitLogged) {
      limitLogged = true;
      void recorder.event("budget.reached", { recordedCost: spending.total, limit: deps.maxRunCost }).catch(() => {});
    }
    return true;
  };
  const shouldStop = () => deps.signals.stop || deps.now().getTime() >= wrapUpAt || overBudget();
  const slots = deps.parallelFiles > 1 ? new Slots(deps.parallelFiles) : null;
  const night: Night = { recorder, spending, slots, suites: new Slots(1), shouldStop };

  const prepare = await runPhase(deps, runId, "prepare", [
    { stepId: "plan", stepKind: "activity", input: { runId }, handler: async () => ({ result: json(await planTargets(deps, runId, recorder)) }) },
  ]);
  if (prepare.receipt.status !== "succeeded") {
    const error = prepare.receipt.steps.find((s) => s.status === "failed")?.error ?? "unknown";
    await Q.updateRun(db, runId, { status: "failed", endedAt: deps.now() });
    await recorder.event("run.finished", { status: "failed", error, ...(await wholeRun(db, runId, spending)) });
    throw new Error(`could not plan the night: ${error}`);
  }
  const plans = resultOf<TargetPlan[]>(prepare.receipt, "plan") ?? [];
  for (const p of plans) recorder.name(p.id, p.kind === "main" ? "main" : `PR #${p.prNumber}`);
  await Q.updateRun(db, runId, { status: "working" });
  await recorder.event("run.planned", { targets: plans.map((p) => ({ kind: p.kind, pr: p.prNumber, skip: p.skip })) });

  const work = async (plan: TargetPlan) => {
    if (shouldStop()) await Q.updateRun(db, runId, { status: "wrapping_up" });
    await runOneTarget(deps, runId, plan, night);
  };
  const pulls = plans.filter((p) => p.kind === "pr");
  const mains = plans.filter((p) => p.kind === "main");
  // The pull requests share the slots and are finished, comments included, before main starts: someone
  // is waiting to merge them, and main can use every slot for the rest of the night.
  if (slots) {
    const crashed = (await Promise.allSettled(pulls.map((p) => work(p)))).find((r) => r.status === "rejected");
    if (crashed) throw crashed.reason;
  } else {
    for (const plan of pulls) await work(plan);
  }
  for (const plan of mains) await work(plan);

  const status = await finalStatus(deps, runId);
  // The status comes last: a run counts as open until its report and its closing line are saved, so
  // a stop during the Reporter's session is picked up again like any other.
  const close = async (report: JsonValue | null) => {
    await recorder.event("run.finished", { status, ...(await wholeRun(db, runId, spending)) });
    await Q.updateRun(db, runId, { status, endedAt: deps.now(), ...(report === null ? {} : { report }) });
  };
  const finish = await runPhase(deps, runId, "finish", [
    {
      stepId: "report",
      stepKind: "activity",
      input: { runId },
      handler: async () => {
        const report = await buildReport(db, runId, { status, endedAt: deps.now() });
        const dir = await mkdtemp(join(tmpdir(), "saboteur-reporter-"));
        try {
          Object.assign(report, await runReporter(db, recordedAi(deps.ai, recorder, spending), runId, report, dir, deps.aiTimeoutSec, deps.sleep));
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
        await close(json(report));
        return { result: { status } };
      },
    },
  ]);
  if (finish.receipt.status !== "succeeded") {
    await recorder.event("run.report_failed", { error: finish.receipt.steps.find((s) => s.status === "failed")?.error ?? "" });
    await close(null);
  }
  return status;
}
