import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { createTestDb } from "@saboteur/db/testing";
import { loadConfig } from "../src/config.ts";
import type { RunDeps, RunSignals } from "../src/run/controller.ts";
import { localDate, nextNightlyStart } from "../src/run/time.ts";
import { Worker } from "../src/worker.ts";

interface Harness {
  db: Q.Db;
  repoId: string;
  worker: Worker;
  executed: string[];
  signalsOf: Map<string, RunSignals>;
  clock: { now: Date };
  /** Holds every run open until released, like a night that takes hours. */
  gate: { open: boolean };
  close(): Promise<void>;
}
let h: Harness | null = null;
afterEach(async () => {
  await h?.worker.stop();
  await h?.close();
  h = null;
});

async function setup(opts: { fail?: boolean; maxRunFailures?: number; start?: Date; onExecute?: (x: Pick<Harness, "clock" | "executed">) => void } = {}): Promise<Harness> {
  const { db, close } = await createTestDb();
  const [user] = await db.insert(Q.schema.users).values({ githubId: 1, login: "s", accessToken: "x" }).returning();
  const [repo] = await db.insert(Q.schema.repositories).values({ userId: user!.id, owner: "o", name: "r" }).returning();
  const executed: string[] = [];
  const signalsOf = new Map<string, RunSignals>();
  const clock = { now: opts.start ?? new Date("2026-12-20T12:00:00Z") };
  const gate = { open: true };
  const worker = new Worker({
    db,
    workerId: "w1",
    pollMs: 60_000,
    heartbeatMs: 60_000,
    now: () => clock.now,
    maxRunFailures: opts.maxRunFailures,
    retryDelayMs: 0,
    loadDeps: async (r, signals) => ({ db, repo: r, signals, now: () => clock.now }) as unknown as RunDeps,
    execute: async (deps, runId) => {
      executed.push(runId);
      signalsOf.set(runId, deps.signals);
      opts.onExecute?.({ clock, executed });
      await Q.updateRun(db, runId, { status: "working", startedAt: clock.now }); // as executeRun does
      if (opts.fail) throw new Error("planning failed");
      while (!gate.open) await new Promise((r) => setTimeout(r, 5));
      await Q.updateRun(db, runId, { status: "complete", endedAt: clock.now });
    },
  });
  return { db, repoId: repo!.id, worker, executed, signalsOf, clock, gate, close };
}

const heartbeat = async (x: Harness) => (await x.db.select().from(Q.schema.workerHeartbeats))[0];
const commandRows = (x: Harness) => x.db.select().from(Q.schema.commands);

describe("Worker", () => {
  it("resumes a run a killed worker left unfinished, and says so in its heartbeat", async () => {
    const x = (h = await setup());
    x.gate.open = false;
    const run = await Q.createRun(x.db, { repositoryId: x.repoId, trigger: "nightly", status: "working", startedAt: new Date() });
    await x.worker.start();
    expect(x.executed).toEqual([run.id]);
    expect((await heartbeat(x))?.runId).toBe(run.id);
    x.gate.open = true;
    await x.worker.whenIdle();
    await x.worker.beat();
    expect((await heartbeat(x))?.runId).toBeNull();
    expect((await Q.getRun(x.db, run.id))?.status).toBe("complete");
  });

  it("starts a run on 'run now', refuses a second while one is going, and stops it on 'stop'", async () => {
    const x = (h = await setup());
    x.gate.open = false;
    await Q.enqueueCommand(x.db, { repositoryId: x.repoId, type: "run_now" });
    await x.worker.pump();
    expect(x.executed).toHaveLength(1);
    const runId = x.executed[0]!;

    await Q.enqueueCommand(x.db, { repositoryId: x.repoId, type: "run_now" });
    await Q.enqueueCommand(x.db, { repositoryId: x.repoId, type: "stop_run" });
    await x.worker.pump();
    const rows = await commandRows(x);
    expect(rows.map((r) => [r.type, r.status])).toEqual([["run_now", "done"], ["run_now", "failed"], ["stop_run", "done"]]);
    expect(rows[1]?.error).toContain("already going");
    expect(x.signalsOf.get(runId)?.stop).toBe(true);
    expect((await Q.getRun(x.db, runId))?.stopRequested).toBe(true);
    x.gate.open = true;
    await x.worker.whenIdle();
  });

  it("writes into the run's log that a person sent a command, and that the process stopped", async () => {
    const x = (h = await setup());
    const run = await Q.createRun(x.db, { repositoryId: x.repoId, trigger: "manual", status: "queued" });
    x.gate.open = false;
    await x.worker.start();
    await Q.enqueueCommand(x.db, { repositoryId: x.repoId, type: "stop_run" });
    await x.worker.pump();
    await x.worker.stop("SIGTERM");
    const saved = (await Q.listEvents(x.db, run.id)).map((e) => [e.type, e.payload]);
    expect(saved).toEqual([["command.received", { command: "stop_run" }], ["worker.stopped", { signal: "SIGTERM" }]]);
    x.gate.open = true;
    await x.worker.whenIdle();
    await x.worker.stop("SIGTERM"); // no run is going: nothing to write
    expect(await Q.listEvents(x.db, run.id)).toHaveLength(2);
  });

  it("puts picked commands back after a crash so no click is lost", async () => {
    const x = (h = await setup());
    await Q.enqueueCommand(x.db, { repositoryId: x.repoId, type: "run_now" });
    await Q.claimNextCommand(x.db); // picked by the worker that died
    await x.worker.start();
    await x.worker.whenIdle();
    expect(x.executed).toHaveLength(1);
    expect((await commandRows(x))[0]?.status).toBe("done");
  });

  it("queues the nightly run at the set time, and a second one waits behind a run still going", async () => {
    // 23:30 in Kolkata on 20 December; the nightly start is 01:00.
    const x = (h = await setup({ start: new Date("2026-12-20T18:00:00Z") }));
    await x.worker.start();
    await x.worker.pump();
    expect(x.executed).toHaveLength(0);

    x.gate.open = false;
    x.clock.now = new Date("2026-12-20T19:31:00Z");
    await x.worker.pump();
    expect(x.executed).toHaveLength(1);
    expect((await Q.getRun(x.db, x.executed[0]!))?.trigger).toBe("nightly");

    // The next night arrives while that run is still going: queued once, not started twice.
    x.clock.now = new Date("2026-12-21T19:31:00Z");
    await x.worker.pump();
    await x.worker.pump();
    expect(x.executed).toHaveLength(1);
    expect(await Q.hasQueuedRun(x.db, x.repoId)).toBe(true);
    x.gate.open = true;
    await x.worker.whenIdle();
    expect(x.executed).toHaveLength(2);
    expect((await Q.getRun(x.db, x.executed[1]!))?.trigger).toBe("nightly");
  });

  it("follows a new nightly start time from the settings page without a restart", async () => {
    // 23:30 in Kolkata; the default start is 01:00, then the user moves it to 23:45 the same night.
    const x = (h = await setup({ start: new Date("2026-12-20T18:00:00Z") }));
    await x.worker.start();
    expect(x.executed).toHaveLength(0);
    await Q.updateRepositorySettings(x.db, x.repoId, { nightlyStart: "23:45", timezone: "Asia/Kolkata" });
    x.clock.now = new Date("2026-12-20T18:01:00Z"); // the next poll, a few seconds later
    await x.worker.pump();
    expect(x.executed).toHaveLength(0);
    x.clock.now = new Date("2026-12-20T18:16:00Z"); // 23:46 in Kolkata
    await x.worker.pump();
    await x.worker.whenIdle();
    expect(x.executed).toHaveLength(1);
    expect((await Q.getRun(x.db, x.executed[0]!))?.trigger).toBe("nightly");
  });

  it("gives up on a run that keeps failing instead of looping", async () => {
    const x = (h = await setup({ fail: true, maxRunFailures: 2 }));
    const run = await Q.createRun(x.db, { repositoryId: x.repoId, trigger: "manual", status: "queued" });
    await x.worker.start();
    await x.worker.whenIdle();
    expect(x.executed).toEqual([run.id, run.id]);
    expect((await Q.getRun(x.db, run.id))?.status).toBe("failed");
    expect((await Q.listEvents(x.db, run.id)).filter((e) => e.type === "run.error")).toHaveLength(2);
  });

  it("never gives up on a run that still has time left", async () => {
    const deadlineAt = new Date("2026-12-20T13:00:00Z");
    const onExecute = ({ clock, executed }: Pick<Harness, "clock" | "executed">) => {
      if (executed.length === 5) clock.now = deadlineAt;
    };
    const x = (h = await setup({ fail: true, maxRunFailures: 2, onExecute }));
    const run = await Q.createRun(x.db, { repositoryId: x.repoId, trigger: "manual", status: "queued", deadlineAt });
    await x.worker.start();
    await x.worker.whenIdle();
    expect(x.executed).toHaveLength(5);
    expect((await Q.getRun(x.db, run.id))?.status).toBe("failed");
  });

  it("does nothing, and does not crash, when no repository is monitored", async () => {
    const { db, close } = await createTestDb();
    const worker = new Worker({ db, workerId: "w", pollMs: 60_000, heartbeatMs: 60_000, now: () => new Date(), loadDeps: async () => Promise.reject(new Error("unused")) });
    await expect(worker.start()).resolves.toBeUndefined();
    await expect(worker.whenIdle()).resolves.toBeUndefined();
    expect(await Q.getActiveRepository(db)).toBeNull();
    await worker.stop();
    await close();
  });
});

describe("time", () => {
  it("finds the next nightly start in the zone, strictly after now", () => {
    const ist = (after: string) => nextNightlyStart(new Date(after), "01:00", "Asia/Kolkata").toISOString();
    expect(ist("2026-12-20T18:00:00Z")).toBe("2026-12-20T19:30:00.000Z");
    expect(ist("2026-12-20T19:30:00Z")).toBe("2026-12-21T19:30:00.000Z");
    expect(ist("2026-12-20T20:00:00Z")).toBe("2026-12-21T19:30:00.000Z");
  });

  it("follows daylight saving", () => {
    const ny = (after: string) => nextNightlyStart(new Date(after), "01:00", "America/New_York").toISOString();
    expect(ny("2026-03-07T12:00:00Z")).toBe("2026-03-08T06:00:00.000Z"); // EST, before the clocks move
    expect(ny("2026-03-08T07:00:00Z")).toBe("2026-03-09T05:00:00.000Z"); // EDT afterwards
  });

  it("names the branch date in the repository's zone", () => {
    expect(localDate(new Date("2026-12-20T20:00:00Z"), "Asia/Kolkata")).toBe("2026-12-21");
    expect(localDate(new Date("2026-12-20T20:00:00Z"), "UTC")).toBe("2026-12-20");
  });
});

describe("loadConfig", () => {
  const base = { DATABASE_URL: "postgres://x", ENCRYPTION_KEY: "k" };
  it("applies defaults and reads overrides", () => {
    const c = loadConfig(base, "/app");
    expect(c).toMatchObject({ runEnv: "local", aiMode: "tirion", tirionModel: "google/gemini-3.8-flash", aiTimeoutSec: 1800, heartbeatMs: 5000, aiReplay: false });
    expect(loadConfig({ ...base, RUN_ENV: "docker", AI_REPLAY: "true", AI_TIMEOUT_SEC: "60" }, "/app")).toMatchObject({ runEnv: "docker", aiReplay: true, aiTimeoutSec: 60 });
  });
  it("refuses a missing or inconsistent setup with a clear message", () => {
    expect(() => loadConfig({}, "/app")).toThrow("DATABASE_URL");
    expect(() => loadConfig({ DATABASE_URL: "x" }, "/app")).toThrow("ENCRYPTION_KEY");
    expect(() => loadConfig({ DATABASE_URL: "x", GITHUB_TOKEN: "t" }, "/app")).not.toThrow();
    expect(() => loadConfig({ ...base, AI_MODE: "offline" }, "/app")).toThrow("OFFLINE_FIXTURES_DIR");
    expect(() => loadConfig({ ...base, RUN_ENV: "vm" }, "/app")).toThrow("RUN_ENV must be one of");
    expect(() => loadConfig({ ...base, POLL_MS: "-1" }, "/app")).toThrow("POLL_MS");
    expect(() => loadConfig({ ...base, REPORT_BASE_URL: "saboteur.example" }, "/app")).toThrow("REPORT_BASE_URL must be an http(s) address");
    expect(() => loadConfig({ ...base, SONAR_HOST_URL: "ftp://x" }, "/app")).toThrow("SONAR_HOST_URL");
    expect(loadConfig({ ...base, REPORT_BASE_URL: "https://s.example/" }, "/app").reportBaseUrl).toBe("https://s.example");
    expect(loadConfig({ ...base, REPORT_BASE_URL: " https://s.example/ " }, "/app").reportBaseUrl).toBe("https://s.example");
    expect(loadConfig({ ...base, REPORT_BASE_URL: "   " }, "/app").reportBaseUrl).toBeNull();
  });
});
