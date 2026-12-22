import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import type { JsonValue } from "@saboteur/shared";
import { AiInfraError, type AiClient } from "../src/ai/client.ts";
import { FixtureAi, type Fixture as AiFixture } from "../src/ai/fake.ts";
import { runFileJobs } from "../src/engine/job.ts";
import { GOOD_TEST, SERVICE_PATH, WORKBENCH, makeFixture, type Fixture } from "./helpers.ts";

const GOOD = { result: "TEST", testName: "allows a refund equal to the payment", explanation: "boundary" } as const;
const BAD_TEST = `import { expect, it } from "vitest";
import { canRefund } from "./refund.service";

it("allows a small refund", () => {
  expect(canRefund(100, 50)).toBe(true);
});
`;
const BAD = { result: "TEST", testName: "allows a small refund", explanation: "weak" } as const;

let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});

async function setup(ai: AiClient) {
  fx = await makeFixture(ai);
  return fx;
}
/** The one job's status after its file was worked. */
const work = async (f: Fixture) => {
  const outcome = await runFileJobs(f.ctx, f.serviceId);
  return outcome === "done" ? (await job(f)).status : outcome;
};
const bugs = (...answers: JsonValue[]) => ({ bugs: answers.map((a, i) => ({ bug: i + 1, ...(a as object) })) });
const job = async (f: Fixture) => (await Q.getJob(f.ctx.db, f.jobId))!;

describe("runFileJobs", () => {
  it("accepts a good test on the first try and saves it to the database", async () => {
    const ai = new FixtureAi([{ role: "file_writer", output: bugs(GOOD), appendToWritable: GOOD_TEST }]);
    const f = await setup(ai);
    expect(await work(f)).toBe("accepted");
    const j = await job(f);
    expect([j.status, j.triesUsed]).toEqual(["accepted", 1]);
    const tests = await Q.listTests(f.ctx.db, { serviceId: f.serviceId });
    expect(tests).toHaveLength(1);
    expect(tests[0]?.state).toBe("workbench");
    expect(tests[0]?.snapshot).toContain("allows a refund equal");
    expect(await readFile(join(f.root, WORKBENCH), "utf8")).toBe(GOOD_TEST);
    expect(await readFile(join(f.root, SERVICE_PATH), "utf8")).toContain("amount > paid");
    const events = (await Q.listEvents(f.ctx.db, f.ctx.runId)).map((e) => e.type);
    expect(events).toEqual(expect.arrayContaining(["job.started", "try.started", "try.judged", "test.accepted", "job.finished"]));
  });

  it("retries with the failure record and angle, then accepts", async () => {
    const fixtures: AiFixture[] = [
      { role: "file_writer", match: "Judge reason: passes_with_bug", output: bugs(GOOD), appendToWritable: GOOD_TEST },
      { role: "file_writer", output: bugs(BAD), appendToWritable: BAD_TEST },
    ];
    const ai = new FixtureAi(fixtures);
    const f = await setup(ai);
    expect(await work(f)).toBe("accepted");
    const attempts = await Q.listAttempts(f.ctx.db, f.jobId);
    expect(attempts.map((a) => [a.tryNo, a.angle, a.reasonCode])).toEqual([
      [1, "no_existing_tests", "passes_with_bug"],
      [2, "with_existing_tests", null],
    ]);
    expect(ai.calls[1]?.pack).toContain("allows a small refund"); // the previous test is shown
    expect((await job(f)).triesUsed).toBe(2);
    // The failed try's test never reached the workbench.
    expect(await readFile(join(f.root, WORKBENCH), "utf8")).not.toContain("small refund");
  });

  it("parks the job after two counted sessions and keeps the last reason", async () => {
    const f = await setup(new FixtureAi([{ role: "file_writer", output: bugs(BAD), appendToWritable: BAD_TEST }]));
    expect(await work(f)).toBe("parked");
    const j = await job(f);
    expect([j.status, j.triesUsed, j.outcomeReason]).toEqual(["parked", 2, "passes_with_bug"]);
    expect(await Q.listTests(f.ctx.db, { serviceId: f.serviceId })).toHaveLength(0);
  });

  it("skips Tirion when an earlier workbench test already catches the bug", async () => {
    const ai = new FixtureAi([]);
    const f = await setup(ai);
    const [first] = await Q.listJobs(f.ctx.db, f.ctx.targetId);
    const done = await Q.insertTest(f.ctx.db, {
      jobId: first!.id,
      serviceId: f.serviceId,
      targetId: f.ctx.targetId,
      name: "allows a refund equal to the payment",
      code: "x",
      snapshot: GOOD_TEST,
    });
    expect(done.state).toBe("workbench");
    const [second] = await Q.insertJobs(f.ctx.db, [
      { targetId: f.ctx.targetId, serviceId: f.serviceId, mutantIds: first!.mutantIds, queue: "survived" },
    ]);
    await Q.updateJob(f.ctx.db, first!.id, { status: "accepted" });
    await runFileJobs(f.ctx, f.serviceId);
    expect((await Q.getJob(f.ctx.db, second!.id))?.status).toBe("already_covered");
    expect(ai.calls).toHaveLength(0);
  });

  it("needs a second agreeing try before calling a bug possibly uncatchable", async () => {
    const ai = new FixtureAi([{ role: "file_writer", output: bugs({ result: "UNCATCHABLE", explanation: "x", reason: "no observable effect" }) }]);
    const f = await setup(ai);
    expect(await work(f)).toBe("possibly_uncatchable");
    expect(ai.calls).toHaveLength(2);
    expect(ai.calls[1]?.pack).toContain("believed this bug cannot be caught");
    const remembered = await Q.listVerdictFingerprints(f.ctx.db, f.ctx.repositoryId);
    expect(remembered.has("fp-1")).toBe(true);
  });

  it("sends a failing sensible test to the Bug Analyst and keeps it as a proving test", async () => {
    const PROVING = GOOD_TEST.replace("allows a refund equal to the payment", "proving test of the boundary");
    const ai = new FixtureAi([
      { role: "file_writer", output: bugs({ result: "POSSIBLE_REAL_BUG", testName: "proving test of the boundary", explanation: "e", reason: "equal refund rejected" }), appendToWritable: PROVING },
      {
        role: "bug_analyst",
        output: {
          verdict: "likely_bug",
          summary: "A refund equal to the payment is rejected",
          intentQuestion: "Should refund(500) on a 500 payment be allowed?",
          reasoning: "the comparison is strict",
          lines: [{ file: SERVICE_PATH, line: 2 }],
          suggestedFix: "use >=",
        },
      },
    ]);
    const f = await setup(ai);
    f.exec.script = (_c, _s, workbench) => (workbench.includes("proving test") ? 1 : 0);
    expect(await work(f)).toBe("possible_real_bug");
    const analyses = await Q.listAnalyses(f.ctx.db, f.ctx.runId);
    expect(analyses).toHaveLength(1);
    expect(analyses[0]?.intentQuestion).toContain("500 payment");
    const tests = await Q.listTests(f.ctx.db, { serviceId: f.serviceId });
    expect(tests.map((t) => t.state)).toEqual(["proving"]);
    expect(analyses[0]?.provingTestId).toBe(tests[0]?.id);
    // The proving test is not left in the workbench: it fails on the real code.
    await expect(readFile(join(f.root, WORKBENCH), "utf8")).rejects.toThrow();
  });

  it("turns a bad_test verdict into an ordinary failed try", async () => {
    const ai = new FixtureAi([
      { role: "file_writer", output: bugs({ result: "POSSIBLE_REAL_BUG", testName: "proving test x", explanation: "e", reason: "r" }), appendToWritable: GOOD_TEST.replace("allows a refund equal to the payment", "proving test x") },
      { role: "bug_analyst", output: { verdict: "bad_test", summary: "s", intentQuestion: "q?", reasoning: "test is wrong", lines: [], suggestedFix: "" } },
    ]);
    const f = await setup(ai);
    f.exec.script = (_c, _s, wb) => (wb.includes("proving test") ? 1 : 0);
    expect(await work(f)).toBe("parked");
    expect((await job(f)).triesUsed).toBe(2);
    expect(await Q.listAnalyses(f.ctx.db, f.ctx.runId)).toHaveLength(0);
  });

  it("does not start a try once a stop is requested", async () => {
    const ai = new FixtureAi([]);
    const f = await setup(ai);
    f.ctx.shouldStop = () => true;
    expect(await work(f)).toBe("interrupted");
    expect((await job(f)).status).toBe("pending");
    expect(ai.calls).toHaveLength(0);
  });

  it("waits and retries when the model is unreachable, without counting a try", async () => {
    let failures = 2;
    const inner = new FixtureAi([{ role: "file_writer", output: bugs(GOOD), appendToWritable: GOOD_TEST }]);
    const ai: AiClient = {
      run: async (r) => {
        if (failures-- > 0) throw new AiInfraError("connection lost");
        return inner.run(r);
      },
    };
    const f = await setup(ai);
    const waits: number[] = [];
    f.ctx.sleep = async (ms) => void waits.push(ms);
    expect(await work(f)).toBe("accepted");
    expect(waits).toEqual([5000, 10000]);
    expect((await job(f)).triesUsed).toBe(1);
    expect(await Q.listAttempts(f.ctx.db, f.jobId)).toHaveLength(1);
  });
});
