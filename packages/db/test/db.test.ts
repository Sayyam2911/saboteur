import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as q from "../src/queries.ts";
import * as schema from "../src/schema.ts";
import { createTestDb } from "../src/testing.ts";
import type { Db } from "../src/client.ts";

let db: Db;
let close: () => Promise<void>;
let repoId: string;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  const [user] = await db.insert(schema.users).values({ githubId: 1, login: "sayyam", accessToken: "x" }).returning();
  const [repo] = await db
    .insert(schema.repositories)
    .values({ userId: user!.id, owner: "o", name: "r" })
    .returning();
  repoId = repo!.id;
});
afterAll(async () => {
  await close();
});

describe("commands", () => {
  it("claims each pending command exactly once, oldest first", async () => {
    await q.enqueueCommand(db, { repositoryId: repoId, type: "run_now" });
    await q.enqueueCommand(db, { repositoryId: repoId, type: "stop_run" });
    const a = await q.claimNextCommand(db);
    const b = await q.claimNextCommand(db);
    const c = await q.claimNextCommand(db);
    expect(a?.type).toBe("run_now");
    expect(b?.type).toBe("stop_run");
    expect(c).toBeNull();
    await q.finishCommand(db, a!.id);
    await q.finishCommand(db, b!.id, "boom");
  });

  it("puts picked commands back after a crash", async () => {
    await q.enqueueCommand(db, { repositoryId: repoId, type: "run_now" });
    await q.claimNextCommand(db);
    await q.releasePickedCommands(db);
    expect((await q.claimNextCommand(db))?.type).toBe("run_now");
  });
});

describe("runs and journal", () => {
  it("finds only unfinished runs and keeps events in order", async () => {
    const done = await q.createRun(db, { repositoryId: repoId, trigger: "manual", status: "complete" });
    expect(await q.findUnfinishedRun(db, repoId)).toBeNull();
    const live = await q.createRun(db, { repositoryId: repoId, trigger: "nightly", status: "working" });
    expect((await q.findUnfinishedRun(db, repoId))?.id).toBe(live.id);
    await q.appendEvent(db, live.id, "run.started");
    await q.appendEvent(db, live.id, "job.started", { job: 1 });
    expect((await q.listEvents(db, live.id)).map((e) => e.type)).toEqual(["run.started", "job.started"]);
    expect(done.id).not.toBe(live.id);
  });

  it("numbers tests per service in acceptance order", async () => {
    const run = await q.createRun(db, { repositoryId: repoId, trigger: "manual" });
    const target = await q.createTarget(db, { runId: run.id, kind: "main" });
    const svc = await q.upsertService(db, { targetId: target.id, path: "src/a.service.ts", category: "service" });
    const [job] = await q.insertJobs(db, [{ targetId: target.id, serviceId: svc.id, mutantIds: [], queue: "survived" }]);
    const t1 = await q.insertTest(db, { jobId: job!.id, serviceId: svc.id, targetId: target.id, name: "a", code: "1" });
    const t2 = await q.insertTest(db, { jobId: job!.id, serviceId: svc.id, targetId: target.id, name: "b", code: "2" });
    expect([t1.seq, t2.seq]).toEqual([1, 2]);
    expect((await q.listTests(db, { serviceId: svc.id, states: ["workbench"] })).map((t) => t.name)).toEqual(["a", "b"]);
  });
});
