import * as Q from "@saboteur/db";
import { resolveSettings } from "@saboteur/shared";
import { RunSignals, executeRun, openRecorder, type RunDeps } from "./run/controller.ts";
import { handleCommand, type Command, type CommandDeps, type CommandOutcome } from "./run/commands.ts";
import { nextNightlyStart } from "./run/time.ts";
import type { Recorder } from "./engine/recorder.ts";

type Repo = NonNullable<Awaited<ReturnType<typeof Q.getRepository>>>;

export interface WorkerOptions {
  db: Q.Db;
  workerId: string;
  pollMs: number;
  heartbeatMs: number;
  now(): Date;
  /** Builds everything a run needs for the repository (see `buildRunDeps`). */
  loadDeps(repo: Repo, signals: RunSignals): Promise<RunDeps>;
  execute?: (deps: RunDeps, runId: string) => Promise<unknown>;
  handle?: (deps: CommandDeps, cmd: Command) => Promise<CommandOutcome>;
  /** Wake the loop on `NOTIFY saboteur_commands`; polling is the fallback (docs/02). */
  subscribe?: (onNotify: () => void) => Promise<() => Promise<void> | void>;
  log?: (message: string, data?: Record<string, unknown>) => void;
  /** After this many failed attempts at one run it is marked failed instead of retried, once its time is up. */
  maxRunFailures?: number;
  retryDelayMs?: number;
}

interface ActiveRun {
  runId: string;
  signals: RunSignals;
  /** For what happens around the run: a stop, an error, a command from the dashboard. */
  recorder: Recorder;
  promise: Promise<void>;
}

/**
 * The worker process (docs/02-architecture.md): a heartbeat every few seconds, the command poller,
 * the scheduler, and one run at a time. On start it resumes any unfinished run, which is how a
 * killed worker carries on after Compose restarts it.
 */
export class Worker {
  private readonly o: WorkerOptions;
  private active: ActiveRun | null = null;
  private pumping = false;
  private again = false;
  private nextNightly: Date | null = null;
  /** The start time and zone `nextNightly` was worked out from; a settings change recomputes it. */
  private nightlyKey = "";
  private blockedUntil = 0;
  private readonly failures = new Map<string, number>();
  private timers: NodeJS.Timeout[] = [];
  private unsubscribe: (() => Promise<void> | void) | null = null;

  constructor(options: WorkerOptions) {
    this.o = options;
  }

  private log(message: string, data?: Record<string, unknown>) {
    this.o.log?.(message, data);
  }

  async start(): Promise<void> {
    // Commands picked by a worker that then died go back to pending: no click is lost.
    await Q.releasePickedCommands(this.o.db);
    await this.beat();
    this.timers.push(setInterval(() => void this.beat(), this.o.heartbeatMs));
    this.timers.push(setInterval(() => void this.pump(), this.o.pollMs));
    if (this.o.subscribe) this.unsubscribe = await this.o.subscribe(() => void this.pump());
    await this.pump();
  }

  /** `signal` is why the process ends, if it does: an unfinished run gets a line in its log. */
  async stop(signal?: string): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await this.unsubscribe?.();
    this.unsubscribe = null;
    if (signal) await this.note("worker.stopped", { signal });
  }

  /** A line in the log of the run that is going, if there is one. Never stops the worker's own work. */
  private async note(type: string, payload: Record<string, string>): Promise<void> {
    try {
      await this.active?.recorder.event(type, payload);
    } catch (e) {
      this.log("event not saved", { type, error: (e as Error).message });
    }
  }

  /** Resolves once no run is active and no pass of the loop is running. For tests and shutdown. */
  async whenIdle(): Promise<void> {
    while (this.active || this.pumping) {
      await (this.active?.promise ?? new Promise((r) => setTimeout(r, 5)));
    }
  }

  /** The heartbeat row the dashboard reads; silent for 30 seconds means the worker is down. */
  async beat(): Promise<void> {
    try {
      await Q.writeHeartbeat(this.o.db, this.o.workerId, this.active?.runId ?? null);
    } catch (e) {
      // Neon unreachable: keep trying on the next beat; nothing proceeds without saving.
      this.log("heartbeat failed", { error: (e as Error).message });
    }
  }

  async pump(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        try {
          await this.handleCommands();
          await this.maybeSchedule();
          await this.maybeStartRun();
        } catch (e) {
          this.log("loop error", { error: (e as Error).message });
        }
      } while (this.again);
    } finally {
      this.pumping = false;
    }
  }

  private async handleCommands(): Promise<void> {
    for (;;) {
      const cmd = await Q.claimNextCommand(this.o.db);
      if (!cmd) return;
      let error: string | undefined;
      await this.note("command.received", { command: cmd.type });
      try {
        const repo = await Q.getRepository(this.o.db, cmd.repositoryId);
        if (!repo) throw new Error("that repository is no longer monitored");
        const deps = await this.o.loadDeps(repo, new RunSignals());
        await (this.o.handle ?? handleCommand)(this.commandDeps(deps), cmd);
      } catch (e) {
        error = (e as Error).message;
        this.log("command failed", { type: cmd.type, error });
      }
      await Q.finishCommand(this.o.db, cmd.id, error);
    }
  }

  private commandDeps(d: RunDeps): CommandDeps {
    return {
      db: d.db,
      gh: d.gh,
      env: d.env,
      repo: d.repo,
      repoUrl: d.repoUrl,
      gitEnv: d.gitEnv,
      authorEmail: d.authorEmail,
      now: d.now,
      reportBaseUrl: d.reportBaseUrl,
      testTimeoutMs: d.testTimeoutMs,
      stopActiveRun: (id) => {
        if (this.active?.runId === id) this.active.signals.stop = true;
      },
    };
  }

  /** The nightly start. A run that is still going makes the next one wait: it is queued, not started. */
  private async maybeSchedule(): Promise<void> {
    const repo = await Q.getActiveRepository(this.o.db);
    if (!repo) return;
    const settings = resolveSettings(repo.settings);
    const now = this.o.now();
    const key = `${repo.id} ${settings.nightlyStart} ${settings.timezone}`;
    if (key !== this.nightlyKey) {
      // First pass, a new repository, or the start time or zone changed on the settings page.
      this.nightlyKey = key;
      this.nextNightly = nextNightlyStart(now, settings.nightlyStart, settings.timezone);
    }
    this.nextNightly ??= nextNightlyStart(now, settings.nightlyStart, settings.timezone);
    if (now.getTime() < this.nextNightly.getTime()) return;
    this.nextNightly = nextNightlyStart(now, settings.nightlyStart, settings.timezone);
    if (await Q.hasQueuedRun(this.o.db, repo.id)) return;
    const run = await Q.createRun(this.o.db, { repositoryId: repo.id, trigger: "nightly", status: "queued" });
    this.log("nightly run queued", { runId: run.id });
  }

  private async maybeStartRun(): Promise<void> {
    if (this.active || this.o.now().getTime() < this.blockedUntil) return;
    const repo = await Q.getActiveRepository(this.o.db);
    if (!repo) return;
    const run = await Q.findUnfinishedRun(this.o.db, repo.id);
    if (!run) return;
    const signals = new RunSignals();
    const deps = await this.o.loadDeps(repo, signals);
    const recorder = openRecorder(deps, run.id);
    this.log("starting run", { runId: run.id, resumed: run.startedAt !== null });
    const promise = (this.o.execute ?? executeRun)(deps, run.id).then(
      () => void this.failures.delete(run.id),
      async (e: Error) => {
        const n = (this.failures.get(run.id) ?? 0) + 1;
        this.failures.set(run.id, n);
        this.log("run error", { runId: run.id, attempt: n, error: e.message });
        try {
          // A run that already closed itself has said why, and is not tried again.
          const open = await Q.findUnfinishedRun(this.o.db, repo.id);
          if (open?.id !== run.id) return;
          await recorder.event("run.error", { attempt: n, error: e.message });
          // A connection that drops a few times in a long night must not end it: with time left the run goes on.
          const timeLeft = open.deadlineAt !== null && this.o.now().getTime() < open.deadlineAt.getTime();
          if (n >= (this.o.maxRunFailures ?? 3) && !timeLeft) {
            await Q.updateRun(this.o.db, run.id, { status: "failed", endedAt: this.o.now() });
          }
        } finally {
          this.blockedUntil = this.o.now().getTime() + (this.o.retryDelayMs ?? 30_000);
        }
      },
    );
    this.active = {
      runId: run.id,
      signals,
      recorder,
      promise: promise.finally(() => {
        this.active = null;
        void this.pump(); // the next queued run, if any
      }),
    };
    await this.beat();
  }
}
