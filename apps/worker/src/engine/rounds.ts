import * as Q from "@saboteur/db";
import { StopRequested, type TargetContext } from "./context.ts";
import { runFileJobs } from "./job.ts";
import { FILES_PER_PLANTING, checkPlanted, focusFiles, nextToPlant, plantOne, scanNextBatch, type Planted, type ScanOutcome } from "./scan.ts";

type ServiceRow = Awaited<ReturnType<typeof Q.listServices>>[number];

export interface RoundHooks {
  /** Called in the lane that worked a file, once its open bugs are done (SonarQube, ADR-0007). */
  onServiceDone?(ctx: TargetContext, service: ServiceRow): Promise<void>;
  /** True while something else changes a file's new tests, so no lane may work it. */
  isHeld?(serviceId: string): boolean;
}

export type RoundsResult = "complete" | "stopped";

/** A file that is interrupted by something outside the tests this many times in a row is parked. */
const MAX_INFRA_INTERRUPTIONS = 3;
/** This many failed scans in a row mean something is broken, not one awkward file. */
const MAX_FAILED_SCANS = 3;
/**
 * Scan ahead until this many files wait for each lane, so no lane is ever idle for long. Invented bugs
 * that no lane has taken yet are lost when the run ends, so not many more than that.
 */
const FILES_AHEAD = 1;

/**
 * Scan and work the whole target (docs/03-engine.md 3.1 and 3.2). `lanes` are checkouts that each
 * work one file at a time. With lanes of their own, the scan runs ahead in the target's checkout
 * while they work; a target that is its own only lane takes turns. The AI's bugs are invented in the
 * target's checkout, which stays clean, and shown to the project's tests in the lanes.
 */
export async function runRounds(ctx: TargetContext, lanes: readonly TargetContext[], hooks: RoundHooks = {}): Promise<RoundsResult> {
  const files = await focusFiles(ctx);
  await ctx.recorder.event("files.chosen", { files: files.length, passes: files.reduce((n, f) => n + f.passes, 0) });
  const order = new Map(files.map((f, i) => [f.path, i]));
  /** The files with open bugs, the most important first. */
  const waiting = async (): Promise<ServiceRow[]> => {
    const open = new Set((await Q.listJobs(ctx.db, ctx.targetId)).filter((j) => j.status === "pending").map((j) => j.serviceId));
    return (await Q.listServices(ctx.db, ctx.targetId))
      .filter((s) => open.has(s.id))
      .sort((a, b) => a.scannedPieces.length - b.scannedPieces.length || (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0));
  };
  const interruptions = new Map<string, number>();
  const busy = new Set<string>();
  let failedScans = 0;
  let scanDone = false;
  let round = Math.max(0, ...(await Q.listJobs(ctx.db, ctx.targetId)).map((j) => j.round));
  let failure: Error | null = null;
  let wake: (() => void)[] = [];
  const changed = () => {
    for (const w of wake) w();
    wake = [];
  };
  const nextChange = () => new Promise<void>((r) => wake.push(r));
  const over = () => failure !== null || ctx.shouldStop();

  const scan = async () => {
    let outcome: ScanOutcome;
    try {
      outcome = await scanNextBatch(ctx, files);
    } catch (e) {
      if (e instanceof StopRequested) return; // the files stay unscanned for the next start
      throw e;
    }
    if (outcome === "done") scanDone = true;
    failedScans = outcome === "failed" ? failedScans + 1 : 0;
    if (failedScans >= MAX_FAILED_SCANS) throw new Error(`${failedScans} scans in a row failed; see the run log`);
  };

  const work = async (lane: TargetContext, service: ServiceRow) => {
    const jobs = (await Q.listJobs(ctx.db, ctx.targetId)).filter((j) => j.serviceId === service.id && j.status === "pending");
    if (jobs.length === 0) return; // finished by another lane a moment ago
    const mine = ++round;
    for (const j of jobs) await Q.updateJob(ctx.db, j.id, { round: mine });
    if ((await runFileJobs(lane, service.id)) === "done") {
      interruptions.delete(service.id);
      await ctx.recorder.event("service.done", { service: service.path });
      await hooks.onServiceDone?.(lane, service);
      return;
    }
    const n = (interruptions.get(service.id) ?? 0) + 1;
    interruptions.set(service.id, n);
    if (over() || n < MAX_INFRA_INTERRUPTIONS) return;
    for (const j of (await Q.listJobs(ctx.db, ctx.targetId)).filter((x) => x.serviceId === service.id && x.status === "pending")) {
      await Q.updateJob(ctx.db, j.id, { status: "parked", outcomeReason: "infrastructure: interrupted repeatedly" });
      await ctx.recorder.event("job.finished", { jobId: j.id, status: "parked", reason: "infrastructure" });
    }
  };

  /** Claim the next waiting file. Nothing awaits between the choice and the claim. */
  const claim = async (): Promise<ServiceRow | undefined> => {
    const next = (await waiting()).find((s) => !busy.has(s.id) && !hooks.isHeld?.(s.id));
    if (next) busy.add(next.id);
    return next;
  };
  const release = (id: string) => {
    busy.delete(id);
    changed();
  };

  if (lanes.length === 1 && lanes[0] === ctx) {
    while (!over()) {
      const next = await claim();
      if (next) await work(ctx, next).finally(() => release(next.id));
      else if (scanDone) break;
      else await scan();
    }
  } else {
    const guard = async (fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e) {
        failure ??= e as Error;
      } finally {
        changed();
      }
    };
    const scanner = async () => {
      while (!over() && !scanDone) {
        const change = nextChange();
        const ahead = (await waiting()).filter((s) => !busy.has(s.id)).length;
        if (ahead < lanes.length * FILES_AHEAD) {
          await scan();
          changed();
        } else await change;
      }
    };
    /** Invented bugs that wait for a lane, and the files between "being invented" and "saved". */
    const planted: Planted[] = [];
    const inFlight = new Set<string>();
    const planter = async () => {
      while (!over() && !scanDone) {
        const change = nextChange();
        // Asked before looking: a file saved in between may have another pass to do.
        const nothingInFlight = inFlight.size === 0;
        const ahead = planted.length + (await waiting()).filter((s) => !busy.has(s.id)).length;
        const todo = ahead < lanes.length * FILES_AHEAD ? await nextToPlant(ctx, files, inFlight) : undefined;
        if (!todo || inFlight.has(todo.file.path)) {
          if (ahead < lanes.length * FILES_AHEAD && nothingInFlight) scanDone = true;
          else if (!todo) await change;
          continue;
        }
        inFlight.add(todo.file.path);
        const result = await plantOne(ctx, todo);
        if (result) planted.push(result);
        else inFlight.delete(todo.file.path);
        failedScans = result ? 0 : failedScans + 1;
        if (failedScans >= MAX_FAILED_SCANS * FILES_PER_PLANTING) throw new Error(`no usable bugs for ${failedScans} files in a row; see the run log`);
        changed();
      }
    };
    const check = async (lane: TargetContext, item: Planted) => {
      try {
        await checkPlanted(lane, item);
      } finally {
        inFlight.delete(item.todo.file.path);
        changed();
      }
    };
    const untilStopped = async (fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e) {
        if (!(e instanceof StopRequested)) throw e; // the file stays as it was for the next start
      }
    };
    const inTurn = (lane: TargetContext, fn: () => Promise<void>) => (lane.inTurn ? lane.inTurn(fn) : fn());
    const workers = lanes.map((lane) =>
      guard(async () => {
        while (!over()) {
          // Taken before looking, so a file that turns up in between is not missed.
          const change = nextChange();
          const nothingToCome = scanDone;
          const next = await claim();
          const unchecked = next ? undefined : planted.shift();
          if (next) await inTurn(lane, () => work(lane, next)).finally(() => release(next.id));
          else if (unchecked) await untilStopped(() => inTurn(lane, () => check(lane, unchecked)));
          else if (nothingToCome) break;
          else await change;
        }
      }),
    );
    const scanners = ctx.bugPlanter === "ai" ? Array.from({ length: FILES_PER_PLANTING }, () => guard(() => untilStopped(planter))) : [guard(scanner)];
    await Promise.all([...scanners, ...workers]);
    if (failure) throw failure;
  }
  if (ctx.shouldStop()) return "stopped";
  for (const s of await Q.listServices(ctx.db, ctx.targetId)) await Q.updateService(ctx.db, s.id, { roundsDone: true });
  return "complete";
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
