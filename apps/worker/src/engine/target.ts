import * as Q from "@saboteur/db";
import { restoreLockfiles } from "../git/git.ts";
import type { SonarClient } from "../sonar/client.ts";
import { runSuite, type TargetContext } from "./context.ts";
import { mergeTarget, type MergeOutcome } from "./merge.ts";
import { publishTarget, type PublishInput, type PublishResult } from "./publish.ts";
import { recoverInterruptedWork, runRounds, updateCatchRates } from "./rounds.ts";
import { SONAR_BATCH, finalSonarCheck, sonarCheckServices, type FinalSonarResult } from "./sonar-check.ts";

export interface TargetOptions {
  sonar: SonarClient;
  /** Everything the push needs; `kind` and `startSha` say which target this is. */
  publish: PublishInput;
}

export type TargetOutcome =
  | { status: "baseline_failed"; reason: string }
  | {
      status: "finished";
      /** False when the run went to wrap-up before every job was worked. */
      complete: boolean;
      merges: MergeOutcome[];
      publish: PublishResult;
      finalSonar: FinalSonarResult;
    };

const FINISHED_TARGET = ["pushed", "done", "skipped", "baseline_failed"];

/** A checkout that may have been left mid-check becomes ready to run tests in. */
export async function prepareCheckout(ctx: TargetContext): Promise<void> {
  // A kill mid-check can leave a planted bug in a tracked file: put every one back first.
  await ctx.git.restoreTracked();
  const res = await ctx.executor.exec("npm install --no-audit --no-fund", { cwd: ctx.root, timeoutMs: 20 * 60_000 });
  if (res.code !== 0) throw new Error(`npm install failed: ${(res.stderr || res.stdout).slice(-400)}`);
  // Another npm version may rewrite the lockfile; that is not a change anyone made to the project.
  await restoreLockfiles(ctx.git);
}

/** The project's own tests must pass before any bug is planted. Once per target, also across restarts. */
async function checkBaseline(ctx: TargetContext): Promise<TargetOutcome | null> {
  const { db, recorder } = ctx;
  const events = await Q.listEvents(db, ctx.runId);
  const passed = events.some((e) => e.type === "baseline.passed" && (e.payload as { targetId?: string }).targetId === ctx.targetId);
  if (passed) return null;
  let baseline = await runSuite(ctx);
  if (baseline.code !== 0) {
    // Tests that time out on a busy machine pass on a second try; broken ones fail again.
    await recorder.event("baseline.retry", { targetId: ctx.targetId });
    baseline = await runSuite(ctx);
  }
  if (baseline.code !== 0) {
    const reason = "the existing tests fail before Saboteur changed anything";
    await Q.updateTarget(db, ctx.targetId, { status: "baseline_failed", skipReason: reason });
    await recorder.event("baseline.failed", { targetId: ctx.targetId, output: (baseline.stderr || baseline.stdout).slice(-3000) });
    return { status: "baseline_failed", reason };
  }
  await recorder.event("baseline.passed", { targetId: ctx.targetId });
  return null;
}

/**
 * One target from start to finish (docs/02-architecture.md "A night"): baseline, scan and rounds
 * with a SonarQube check on every file's new tests, wrap-up, merge, final SonarQube check,
 * and one commit pushed. Every step saves to the database first, so running it again after a
 * crash carries on where it stopped.
 */
export async function runTarget(ctx: TargetContext, options: TargetOptions): Promise<TargetOutcome> {
  const { db, recorder } = ctx;
  const [row] = (await Q.listTargets(db, ctx.runId)).filter((t) => t.id === ctx.targetId);
  if (row && FINISHED_TARGET.includes(row.status)) {
    throw new Error(`target ${ctx.targetId} is already ${row.status}`);
  }
  await recorder.event("target.started", { targetId: ctx.targetId, kind: ctx.targetKind, pr: ctx.prNumber ?? null });

  await prepareCheckout(ctx);

  const failure = await checkBaseline(ctx);
  if (failure) return failure;

  await Q.updateTarget(db, ctx.targetId, { status: "working" });
  await recoverInterruptedWork(ctx);

  const lanes = ctx.openLanes ? await ctx.openLanes() : [ctx];
  await recorder.event("lanes.ready", { lanes: lanes.length });
  /** Files with new tests whose bugs are all done and that SonarQube has not seen yet. */
  const checking = new Set<string>();
  let sonarDown = false;
  const uncheckedServices = async () => {
    const working = new Set((await Q.listJobs(db, ctx.targetId)).filter((j) => ["pending", "in_progress"].includes(j.status)).map((j) => j.serviceId));
    const withTests = new Set((await Q.listTests(db, { targetId: ctx.targetId, states: ["workbench"] })).map((t) => t.serviceId));
    return (await Q.listServices(db, ctx.targetId)).filter((s) => s.sonarStatus === "pending" && withTests.has(s.id) && !working.has(s.id) && !checking.has(s.id));
  };
  const result = await runRounds(ctx, lanes, {
    isHeld: (id) => checking.has(id),
    onServiceDone: async (lane, service) => {
      // New tests on a file checked in an earlier pass: it is checked again.
      if (service.sonarStatus !== "pending") await Q.updateService(db, service.id, { sonarStatus: "pending" });
      if (sonarDown) return; // tried again at wrap-up
      const unchecked = await uncheckedServices();
      const batch = unchecked.filter((s) => !checking.has(s.id));
      if (batch.length < SONAR_BATCH) return;
      for (const s of batch) checking.add(s.id);
      try {
        sonarDown = !(await sonarCheckServices(lane, options.sonar, batch));
      } finally {
        for (const s of batch) checking.delete(s.id);
      }
    },
  });
  const complete = result === "complete";

  // Wrap-up. Files not yet checked get their check now.
  if (!complete) await recorder.event("target.wrapup", { targetId: ctx.targetId });
  await sonarCheckServices(lanes[0] ?? ctx, options.sonar, await uncheckedServices());
  await updateCatchRates(ctx);

  await Q.updateTarget(db, ctx.targetId, { status: "merging" });
  const merges = await mergeTarget(ctx, lanes);
  const finalSonar = await finalSonarCheck(ctx, options.sonar, merges);

  const publish = await publishTarget(ctx, options.publish);
  const pushed = publish.status === "pushed";
  await Q.updateTarget(db, ctx.targetId, {
    status: pushed ? "pushed" : "done",
    skipReason:
      publish.status === "conflict"
        ? "the PR branch changed while Saboteur worked; the new tests were left unmerged"
        : publish.status === "push_failed"
          ? "the push failed; the commit is kept for a retry"
          : null,
  });
  await recorder.event("target.done", { targetId: ctx.targetId, complete, publish: publish.status });
  return { status: "finished", complete, merges, publish, finalSonar };
}
