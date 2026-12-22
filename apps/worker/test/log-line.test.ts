import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Q from "@saboteur/db";
import { createTestDb } from "@saboteur/db/testing";
import { logLine } from "../src/engine/log-line.ts";
import { Recorder } from "../src/engine/recorder.ts";
import { localStamp } from "../src/run/time.ts";

const at = new Date("2026-12-23T09:30:05.123Z");
const IST = "Asia/Kolkata";

describe("localStamp", () => {
  it("gives the wall clock with its offset, on either side of UTC", () => {
    expect(localStamp(at, IST)).toBe("2026-12-23 15:00:05 +05:30");
    expect(localStamp(at, "UTC")).toBe("2026-12-23 09:30:05 +00:00");
    expect(localStamp(at, "America/New_York")).toBe("2026-12-23 04:30:05 -05:00");
    expect(localStamp(new Date("2026-12-23T18:30:00Z"), IST)).toBe("2026-12-24 00:00:00 +05:30");
  });
});

describe("logLine", () => {
  it("says when, who and what, with names instead of ids", () => {
    const nameOf = (id: string) => ({ t1: "PR #3", j1: "src/a.ts" })[id];
    expect(logLine(at, "target.started", { targetId: "t1", kind: "pr" }, IST, nameOf)).toBe("2026-12-23 15:00:05 +05:30  system       Started on PR #3");
    expect(logLine(at, "try.judged", { jobId: "j1", tryNo: 1, accepted: false, reason: "passes_with_bug: my_name" }, IST, nameOf)).toContain(
      "judge        Try 1 on src/a.ts rejected: passes with bug: my_name",
    );
    expect(logLine(at, "ai.session", { role: "file_writer", seconds: 75, cost: 0.1234 }, IST)).toContain("file-writer  Tirion session finished in 1m 15s, $0.123");
    expect(logLine(at, "run.started", { trigger: "manual", deadline: "2026-12-23T16:30:00Z" }, IST)).toContain("time limit 2026-12-23 22:00:00 +05:30");
    expect(logLine(at, "run.finished", { status: "partial", seconds: 25_260, restarts: 1, files: 40, accepted: 1, done: 3, total: 9, cost: 12.5, commands: 0 }, IST)).toContain(
      "Run finished (partial), 7h 1m from start to finish, picked up again 1 time, 40 files finished, 1 new test accepted, 3 of 9 missed bugs settled, $12.50 recorded AI cost, no commands from a person",
    );
  });

  it("keeps every event on one line of a bounded length, and logs events it has no words for", () => {
    const line = logLine(at, "baseline.failed", { targetId: "x" }, IST);
    expect(line).not.toContain("undefined");
    const long = logLine(at, "scan.failed", { file: "a.ts", error: `one\ntwo ${"x".repeat(2000)}` }, IST);
    expect(long).not.toContain("\n");
    expect(long.length).toBeLessThan(700);
    expect(logLine(at, "brand.new", { a: 1 }, IST)).toContain('brand.new {"a":1}');
  });

  it("has words for every event the worker writes", async () => {
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const files = (await readdir(src, { recursive: true })).filter((f) => f.endsWith(".ts"));
    const types = new Set<string>();
    for (const f of files) {
      for (const m of (await readFile(join(src, f), "utf8")).matchAll(/\.(?:event|note|aside)\((?:resumed \? )?"([a-z_.]+)"/g)) types.add(m[1]!);
    }
    expect(types.size).toBeGreaterThan(40);
    for (const type of types) expect(logLine(at, type, {}, IST), type).not.toContain(`${type} {`);
  });
});

describe("Recorder", () => {
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    vi.restoreAllMocks();
    await close?.();
    close = null;
  });

  async function newRun() {
    const t = await createTestDb();
    close = t.close;
    const [user] = await t.db.insert(Q.schema.users).values({ githubId: 1, login: "s", accessToken: "x" }).returning();
    const [repo] = await t.db.insert(Q.schema.repositories).values({ userId: user!.id, owner: "o", name: "r" }).returning();
    return { db: t.db, runId: (await Q.createRun(t.db, { repositoryId: repo!.id, trigger: "manual" })).id };
  }

  it("keeps events that happen at the same moment in order", async () => {
    const { db, runId } = await newRun();
    const dir = join(await mkdtemp(join(tmpdir(), "sab-log-")), runId);
    const recorder = new Recorder(db, runId, dir, { timeZone: IST });
    await Promise.all(Array.from({ length: 20 }, (_, i) => recorder.event("service.done", { service: `f${i}.ts` })));
    const lines = (await readFile(join(dir, "run.log"), "utf8")).split("\n").filter((l) => l && !l.startsWith("#"));
    expect(lines.map((l) => l.split(" ").at(-1))).toEqual(Array.from({ length: 20 }, (_, i) => `f${i}.ts`));
  });

  it("does not fail the run when the log cannot be written, and says so once", async () => {
    const { db, runId } = await newRun();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const parent = await mkdtemp(join(tmpdir(), "sab-log-"));
    const blocked = join(parent, "file");
    await writeFile(blocked, "");
    const recorder = new Recorder(db, runId, join(blocked, runId), { timeZone: IST });
    await recorder.event("service.done", { service: "a.ts" });
    await recorder.event("service.done", { service: "b.ts" });
    expect(await Q.listEvents(db, runId)).toHaveLength(2);
    expect(said).toHaveBeenCalledTimes(1);
  });
});
