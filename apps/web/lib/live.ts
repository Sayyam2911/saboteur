import "server-only";
import * as Q from "@saboteur/db";
import { TERMINAL_JOB_STATUSES } from "@saboteur/shared";
import { db } from "./db.ts";
import { describeEvent, judgeChecklist, workerUp, type LiveSnapshot } from "./live-view.ts";

/** Everything the live page shows, read straight from the journal. */
export async function liveSnapshot(repositoryId: string, now = new Date()): Promise<LiveSnapshot> {
  const d = db();
  const heartbeat = await Q.latestHeartbeat(d);
  const worker = { up: workerUp(heartbeat?.at ?? null, now), lastSeen: heartbeat?.at.toISOString() ?? null };
  const run = await Q.activeRun(d, repositoryId);
  if (!run) return { run: null, worker, job: null, counts: { done: 0, accepted: 0, waiting: 0, total: 0 }, events: [] };

  const [current, counts, events] = await Promise.all([Q.currentJob(d, run.id), Q.jobCounts(d, run.id), Q.recentEvents(d, run.id, 30)]);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const done = TERMINAL_JOB_STATUSES.reduce((n, s) => n + (counts[s] ?? 0), 0);
  return {
    run: {
      id: run.id,
      status: run.status,
      trigger: run.trigger,
      startedAt: run.startedAt?.toISOString() ?? null,
      deadlineAt: run.deadlineAt?.toISOString() ?? null,
      stopRequested: run.stopRequested,
    },
    worker,
    job: current
      ? {
          service: current.service.path,
          target: current.target.kind === "main" ? "main" : `PR #${current.target.prNumber}`,
          round: current.job.round,
          tryNo: current.attempt?.tryNo ?? null,
          angle: current.attempt?.angle ?? null,
          mutants: current.mutants.map((m) => ({ line: m.line, original: m.original, replacement: m.replacement, mutator: m.mutator, description: m.description })),
          checks: judgeChecklist(current.attempt?.judgeResults ?? null),
          testName: current.attempt?.testName ?? null,
        }
      : null,
    counts: { done, accepted: counts.accepted ?? 0, waiting: total - done, total },
    events: events.map((e) => ({ id: e.id, at: e.at.toISOString(), ...describeEvent(e.type, e.payload) })),
  };
}
