import * as Q from "@saboteur/db";
import type { Category } from "@saboteur/shared";
import { nextReadyJob } from "../mutants/plan.ts";
import type { TargetContext } from "./context.ts";
import { runJob } from "./job.ts";
import { listCategoryFiles, scanNextBatch } from "./scan.ts";

type ServiceRow = Awaited<ReturnType<typeof Q.listServices>>[number];

export interface RoundHooks {
  /** Called once when a service has no jobs left (per-service SonarQube check, ADR-0007). */
  onServiceDone?(ctx: TargetContext, service: ServiceRow): Promise<void>;
}

export type CategoryResult = "complete" | "stopped";

/** A job that is interrupted by something outside the test this many times in a row is parked. */
const MAX_INFRA_INTERRUPTIONS = 3;
/** This many failed scans in a row mean something is broken, not one awkward piece of code. */
const MAX_FAILED_SCANS = 3;

async function pickNext(ctx: TargetContext, service: ServiceRow) {
  const jobs = (await Q.listJobs(ctx.db, ctx.targetId)).filter((j) => j.serviceId === service.id);
  const leading = await Q.getMutantsByIds(
    ctx.db,
    jobs.map((j) => j.mutantIds[0]).filter((id): id is string => Boolean(id)),
  );
  const byId = new Map(leading.map((m) => [m.id, m]));
  const next = nextReadyJob(
    jobs.map((j) => {
      const m = byId.get(j.mutantIds[0] ?? "");
      return {
        id: j.id,
        queue: j.queue as "survived" | "no_coverage",
        status: j.status,
        priority: m?.priority ?? 0,
        line: m?.line ?? 0,
      };
    }),
  );
  return next;
}

/**
 * Work one category: scan a small batch, run rounds until its jobs are done, scan the next batch.
 * Each round gives every service that has jobs one job, highest priority first
 * (docs/03-engine.md 3.1 and 3.2).
 */
export async function runCategory(
  ctx: TargetContext,
  category: Category,
  pattern: string,
  hooks: RoundHooks = {},
): Promise<CategoryResult> {
  const files = await listCategoryFiles(ctx, pattern);
  const interruptions = new Map<string, number>();
  let failedScans = 0;
  let round = Math.max(0, ...(await Q.listJobs(ctx.db, ctx.targetId)).map((j) => j.round));
  for (;;) {
    const services = (await Q.listServices(ctx.db, ctx.targetId)).filter((s) => s.category === category && !s.roundsDone);
    let worked = false;
    for (const service of services) {
      if (ctx.shouldStop()) return "stopped";
      const next = await pickNext(ctx, service);
      if (!next) {
        if (!service.scanned) continue; // more of this file is still to be scanned
        await Q.updateService(ctx.db, service.id, { roundsDone: true });
        await ctx.recorder.event("service.done", { service: service.path });
        await hooks.onServiceDone?.(ctx, service);
        continue;
      }
      if (!worked) round++;
      worked = true;
      await Q.updateJob(ctx.db, next.id, { round });
      const outcome = await runJob(ctx, next.id);
      if (outcome === "interrupted") {
        if (ctx.shouldStop()) return "stopped";
        const n = (interruptions.get(next.id) ?? 0) + 1;
        interruptions.set(next.id, n);
        if (n >= MAX_INFRA_INTERRUPTIONS) {
          await Q.updateJob(ctx.db, next.id, { status: "parked", outcomeReason: "infrastructure: interrupted repeatedly" });
          await ctx.recorder.event("job.finished", { jobId: next.id, status: "parked", reason: "infrastructure" });
        }
      } else {
        interruptions.delete(next.id);
      }
    }
    if (worked) continue;
    if (ctx.shouldStop()) return "stopped";
    const scan = await scanNextBatch(ctx, category, files);
    if (scan === "scanned") failedScans = 0;
    if (scan === "failed" && ++failedScans >= MAX_FAILED_SCANS) throw new Error(`${failedScans} scans in a row failed; see the run log`);
    if (scan !== "done") continue;
    const open = (await Q.listServices(ctx.db, ctx.targetId)).some((s) => s.category === category && !s.roundsDone);
    if (!open) return "complete";
  }
}

/** After the rounds: bugs the new tests catch, per service, for the report's before/after view. */
export async function updateCatchRates(ctx: TargetContext): Promise<void> {
  const jobs = await Q.listJobs(ctx.db, ctx.targetId);
  for (const service of await Q.listServices(ctx.db, ctx.targetId)) {
    const caught = jobs.filter(
      (j) => j.serviceId === service.id && (j.status === "accepted" || j.status === "already_covered"),
    ).length;
    await Q.updateService(ctx.db, service.id, { caughtAfter: Math.min(service.mutantsTotal, service.caughtBefore + caught) });
  }
}

/** On resume: interrupted jobs go back to pending and open tries are closed without counting. */
export async function recoverInterruptedWork(ctx: TargetContext): Promise<void> {
  const jobs = await Q.listJobs(ctx.db, ctx.targetId);
  const interrupted = jobs.filter((j) => j.status === "in_progress").map((j) => j.id);
  await Q.closeOpenAttempts(ctx.db, jobs.map((j) => j.id));
  await Q.requeueInterruptedJobs(ctx.db, ctx.targetId);
  if (interrupted.length > 0) await ctx.recorder.event("jobs.recovered", { jobs: interrupted });
}
