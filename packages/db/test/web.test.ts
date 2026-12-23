import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as q from "../src/queries.ts";
import { createTestDb } from "../src/testing.ts";
import type { Db } from "../src/client.ts";

let db: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
});
afterEach(async () => {
  await close();
});

const signIn = (token = "v1:a:b:c") => q.upsertUser(db, { githubId: 42, login: "sayyam", accessToken: token });

describe("sign-in and the monitored repository", () => {
  it("keeps one user row per GitHub account and replaces the token on a new sign-in", async () => {
    const first = await signIn("v1:old");
    const again = await signIn("v1:new");
    expect(again.id).toBe(first.id);
    expect((await q.getUserByGithubId(db, 42))?.accessToken).toBe("v1:new");
    expect(await q.getUserByGithubId(db, 7)).toBeNull();
  });

  it("monitors exactly one repository, and picking an old one again keeps its settings", async () => {
    const user = await signIn();
    const a = await q.chooseRepository(db, { userId: user.id, owner: "sayyam", name: "shop", defaultBranch: "main" });
    await q.updateRepositorySettings(db, a.id, { timeLimitHours: 8 });
    const b = await q.chooseRepository(db, { userId: user.id, owner: "sayyam", name: "blog", defaultBranch: "trunk" });
    expect((await q.getActiveRepositoryForUser(db, user.id))?.id).toBe(b.id);
    expect((await q.getRepository(db, a.id))?.active).toBe(false);

    const again = await q.chooseRepository(db, { userId: user.id, owner: "sayyam", name: "shop", defaultBranch: "main" });
    expect(again.id).toBe(a.id);
    expect(again.settings).toEqual({ timeLimitHours: 8 });
    expect((await q.getRepository(db, b.id))?.active).toBe(false);
    expect((await q.getActiveRepository(db))?.id).toBe(a.id);
  });
});

describe("dashboard reads", () => {
  async function repo() {
    const user = await signIn();
    return q.chooseRepository(db, { userId: user.id, owner: "o", name: "r", defaultBranch: "main" });
  }

  it("lists runs newest first and finds the latest one with a report", async () => {
    const r = await repo();
    const old = await q.createRun(db, {
      repositoryId: r.id,
      trigger: "nightly",
      status: "complete",
      report: { runId: "x", headline: { before: 50, after: 75 }, services: [{ path: "a", mutantsTotal: 4, caughtBefore: 2, caughtAfter: 3 }] },
    });
    const failed = await q.createRun(db, { repositoryId: r.id, trigger: "manual", status: "failed" });
    const runs = await q.listRuns(db, r.id);
    expect(runs.map((x) => x.id)).toEqual([failed.id, old.id]);
    expect(runs.map((x) => x.hasReport)).toEqual([false, true]);
    expect(runs[1]?.headline).toEqual({ before: 50, after: 75 });
    expect(runs[1]?.skyline).toEqual([{ total: 4, before: 2, after: 3 }]);
    expect(runs[0]?.skyline).toBeNull();
    expect((await q.latestReportedRun(db, r.id))?.id).toBe(old.id);
    expect(await q.activeRun(db, r.id)).toBeNull();
    const live = await q.createRun(db, { repositoryId: r.id, trigger: "manual", status: "working" });
    expect((await q.activeRun(db, r.id))?.id).toBe(live.id);
  });

  it("gives the last Sonar gate answer of every target, and only this run's", async () => {
    const r = await repo();
    const run = await q.createRun(db, { repositoryId: r.id, trigger: "nightly", status: "complete" });
    const other = await q.createRun(db, { repositoryId: r.id, trigger: "nightly", status: "complete" });
    const main = await q.createTarget(db, { runId: run.id, kind: "main" });
    const pr = await q.createTarget(db, { runId: run.id, kind: "pr", prNumber: 9 });
    await q.createTarget(db, { runId: run.id, kind: "pr", prNumber: 10 });
    expect(await q.sonarGates(db, run.id)).toEqual({});
    await q.appendEvent(db, run.id, "sonar.gate", { targetId: main.id, status: "ERROR" });
    await q.appendEvent(db, run.id, "sonar.gate", { targetId: pr.id, status: "ERROR" });
    await q.appendEvent(db, run.id, "sonar.gate", { targetId: pr.id, status: "OK" });
    await q.appendEvent(db, other.id, "sonar.gate", { targetId: main.id, status: "OK" });
    expect(await q.sonarGates(db, run.id)).toEqual({ main: "ERROR", 9: "OK" });
  });

  it("says when each target was worked on, leaving out the skipped ones", async () => {
    const r = await repo();
    const run = await q.createRun(db, { repositoryId: r.id, trigger: "nightly", status: "complete" });
    const main = await q.createTarget(db, { runId: run.id, kind: "main" });
    const pr = await q.createTarget(db, { runId: run.id, kind: "pr", prNumber: 9 });
    const skipped = await q.createTarget(db, { runId: run.id, kind: "pr", prNumber: 10 });
    const say = async (type: string, payload: Record<string, string | number>) => (await q.appendEvent(db, run.id, type, payload)).at.toISOString();
    await say("target.skipped", { targetId: skipped.id });
    const prStart = await say("target.started", { targetId: pr.id });
    const mainStart = await say("target.started", { targetId: main.id });
    await say("target.started", { targetId: pr.id }); // after a restart
    await say("target.done", { targetId: pr.id });
    const reviewed = await say("review.done", { pr: 9 });
    const wrapup = await say("target.wrapup", { targetId: main.id });
    const done = await say("target.done", { targetId: main.id });
    const spans = new Map((await q.targetSpans(db, run.id)).map((s) => [s.kind, s]));
    expect(spans.size).toBe(2);
    expect(spans.get("pr")).toEqual({ kind: "pr", start: prStart, end: reviewed, wrapup: null });
    expect(spans.get("main")).toEqual({ kind: "main", start: mainStart, end: done, wrapup });
  });

  it("shows the job in progress with its planted bug and newest try, and counts jobs", async () => {
    const r = await repo();
    const run = await q.createRun(db, { repositoryId: r.id, trigger: "manual", status: "working" });
    const target = await q.createTarget(db, { runId: run.id, kind: "main", status: "working" });
    const service = await q.upsertService(db, { targetId: target.id, path: "src/a.service.ts", category: "service" });
    await q.insertMutants(db, [
      { serviceId: service.id, strykerId: "1", line: 3, column: 1, endLine: 3, endColumn: 9, mutator: "EqualityOperator", original: ">", replacement: ">=", statusBefore: "survived" },
    ]);
    const [m] = await q.listMutants(db, service.id);
    expect(await q.currentJob(db, run.id)).toBeNull();
    const [job, done] = await q.insertJobs(db, [
      { targetId: target.id, serviceId: service.id, mutantIds: [m!.id], queue: "survived", status: "in_progress" },
      { targetId: target.id, serviceId: service.id, mutantIds: [], queue: "survived", status: "accepted" },
    ]);
    await q.insertAttempt(db, { jobId: job!.id, tryNo: 1, angle: "no_existing_tests", reasonCode: "passes_with_bug" });
    await q.insertAttempt(db, { jobId: job!.id, tryNo: 2, angle: "with_existing_tests" });
    const now = await q.currentJob(db, run.id);
    expect(now?.service.path).toBe("src/a.service.ts");
    expect(now?.mutants.map((x) => x.replacement)).toEqual([">="]);
    expect(now?.attempt?.tryNo).toBe(2);
    expect(done?.status).toBe("accepted");
    expect(await q.jobCounts(db, run.id)).toEqual({ in_progress: 1, accepted: 1 });
  });

  it("returns recent events newest first, optionally only after a time", async () => {
    const r = await repo();
    const run = await q.createRun(db, { repositoryId: r.id, trigger: "manual" });
    const first = await q.appendEvent(db, run.id, "run.started");
    await new Promise((res) => setTimeout(res, 5));
    await q.appendEvent(db, run.id, "scan.started");
    expect((await q.recentEvents(db, run.id)).map((e) => e.type)).toEqual(["scan.started", "run.started"]);
    expect((await q.recentEvents(db, run.id, 40, first.at)).map((e) => e.type)).toEqual(["scan.started"]);
  });

  it("reads the newest heartbeat and the commands still waiting", async () => {
    const r = await repo();
    expect(await q.latestHeartbeat(db)).toBeNull();
    await q.writeHeartbeat(db, "w1", null);
    expect((await q.latestHeartbeat(db))?.workerId).toBe("w1");
    await q.enqueueCommand(db, { repositoryId: r.id, type: "run_now" });
    const picked = await q.claimNextCommand(db);
    await q.enqueueCommand(db, { repositoryId: r.id, type: "stop_run" });
    expect((await q.listOpenCommands(db, r.id)).map((c) => c.type)).toEqual(["run_now", "stop_run"]);
    await q.finishCommand(db, picked!.id, "boom");
    expect((await q.listOpenCommands(db, r.id)).map((c) => c.type)).toEqual(["stop_run"]);
    expect((await q.listRecentCommands(db, r.id)).find((c) => c.type === "run_now")?.error).toBe("boom");
  });
});
