import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { AiCheckFailed, AiInfraError, type AiClient } from "../src/ai/client.ts";
import { FixtureAi, type Fixture as AiFixture } from "../src/ai/fake.ts";
import { proveSuspicion, recheckEarlierTests, reviewPr } from "../src/engine/pr-review.ts";
import type { GitHub } from "../src/github/client.ts";
import { GOOD_TEST, SERVICE_PATH, WORKBENCH, makeFixture, type Fixture } from "./helpers.ts";

const SPEC = "src/refund.service.spec.ts";
const PROOF = GOOD_TEST.replace("allows a refund equal to the payment", "proof of the boundary");
const ANALYST: AiFixture = {
  role: "bug_analyst",
  output: {
    verdict: "likely_bug",
    summary: "A refund equal to the payment is rejected",
    intentQuestion: "Should refund(500) on a 500 payment be allowed?",
    reasoning: "the comparison is strict",
    lines: [],
    suggestedFix: "use >=",
  },
};
const WRITER: AiFixture = { role: "test_writer", output: { result: "TEST", testName: "proof of the boundary", explanation: "e" }, appendToWritable: PROOF };
const suspicion = { title: "Equal refund rejected", description: "amount == paid is refused", file: SERVICE_PATH, line: 2 };

const exists = (p: string) => access(p).then(() => true, () => false);
let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});
const setup = async (ai: FixtureAi) => (fx = await makeFixture(ai));

describe("proveSuspicion", () => {
  it("proves a suspicion with a test that fails on the current code, and records it", async () => {
    const f = await setup(new FixtureAi([WRITER, ANALYST]));
    f.exec.script = (_c, _s, wb) => (wb.includes("proof of the boundary") ? 1 : 0);
    const out = await proveSuspicion(f.ctx, suspicion);
    expect(out.proven).toBe(true);
    expect(f.exec.testCalls).toHaveLength(3);
    const [analysis] = await Q.listAnalyses(f.ctx.db, f.ctx.runId);
    expect(analysis).toMatchObject({ source: "pr_reviewer", verdict: "likely_bug" });
    const tests = await Q.listTests(f.ctx.db, { targetId: f.ctx.targetId });
    expect(tests.map((t) => [t.name, t.state])).toEqual([["proof of the boundary", "proving"]]);
    expect(analysis?.provingTestId).toBe(tests[0]?.id);
    expect(await exists(join(f.root, WORKBENCH))).toBe(false);
  });

  /** Tirion writes the test, sees it fail, and ends the session as unfinished work. */
  const endsWith = (error: () => Error, writer = new FixtureAi([WRITER, ANALYST])) => {
    const calls: string[] = [];
    const run: AiClient["run"] = async (request) => {
      calls.push(request.role);
      const answer = await writer.run(request);
      if (request.role === "test_writer") throw error();
      return answer;
    };
    return { run, calls };
  };

  it("judges the written test when Tirion gives up because that test fails", async () => {
    const ai = endsWith(() => new AiCheckFailed("still failing"));
    const f = (fx = await makeFixture(ai));
    f.exec.script = (_c, _s, wb) => (wb.includes("proof of the boundary") ? 1 : 0);
    expect((await proveSuspicion(f.ctx, suspicion)).proven).toBe(true);
    expect(ai.calls).toEqual(["test_writer", "bug_analyst"]);
  });

  it("stops trying to prove a suspicion when the sessions keep failing", async () => {
    const ai = endsWith(() => new AiInfraError("tirion exited with 1"));
    const f = (fx = await makeFixture(ai));
    expect((await proveSuspicion(f.ctx, suspicion)).proven).toBe(false);
    expect(ai.calls).toEqual(["test_writer", "test_writer"]);
  });

  it("does not report a suspicion whose test passes", async () => {
    const f = await setup(new FixtureAi([WRITER, ANALYST]));
    const out = await proveSuspicion(f.ctx, suspicion);
    expect(out).toEqual({ proven: false, why: "the test passes on the current code" });
    expect(await Q.listAnalyses(f.ctx.db, f.ctx.runId)).toHaveLength(0);
    expect(await exists(join(f.root, WORKBENCH))).toBe(false);
  });

  it("does not report a test that is rejected by the static checks", async () => {
    const f = await setup(new FixtureAi([{ ...WRITER, appendToWritable: `import _ from "left-pad";\n${PROOF}` }, ANALYST]));
    f.exec.script = () => 1;
    const out = await proveSuspicion(f.ctx, suspicion);
    expect(out.proven).toBe(false);
    expect(f.exec.testCalls).toHaveLength(0);
  });

  it("drops a suspicion when the analyst says the test was wrong", async () => {
    const f = await setup(new FixtureAi([WRITER, { ...ANALYST, output: { ...(ANALYST.output as object), verdict: "bad_test" } }]));
    f.exec.script = () => 1;
    expect(await proveSuspicion(f.ctx, suspicion)).toEqual({ proven: false, why: "the analyst found the test wrong" });
    expect(await Q.listAnalyses(f.ctx.db, f.ctx.runId)).toHaveLength(0);
  });
});

describe("reviewPr", () => {
  it("reports only the suspicions a failing test proves", async () => {
    const reviewer: AiFixture = {
      role: "pr_reviewer",
      output: {
        suspicions: [
          { ...suspicion, title: "Equal refund rejected" },
          { title: "Naming looks odd", description: "maybe", file: SERVICE_PATH, line: 1 },
        ],
      },
    };
    const ai = new FixtureAi([
      reviewer,
      { role: "test_writer", match: "Naming looks odd", output: { result: "UNCATCHABLE", explanation: "x", reason: "cannot be shown" } },
      WRITER,
      ANALYST,
    ]);
    const f = await setup(ai);
    f.exec.script = (_c, _s, wb) => (wb.includes("proof of the boundary") ? 1 : 0);
    const gh = { getPullDiff: async () => "diff --git a/x b/x" } as unknown as GitHub;
    const res = await reviewPr(f.ctx, gh, { number: 4, title: "t", body: "" });
    expect([res.suspicions, res.proven]).toEqual([2, 1]);
    expect(res.quiet).toEqual(["Naming looks odd: the writer could not show it with a test"]);
    expect(await Q.listAnalyses(f.ctx.db, f.ctx.runId)).toHaveLength(1);
    expect(ai.calls[0]?.pack).toContain("diff --git a/x b/x");
    expect(ai.calls[0]?.writablePaths).toEqual([]);
  });
});

describe("recheckEarlierTests", () => {
  const OLD = `it("old boundary test", () => {\n  expect(canRefund(500, 500)).toBe(true);\n});\n`;
  const KEEP = `it("kept test", () => {\n  expect(canRefund(1, 2)).toBe(false);\n});\n`;

  async function seedEarlier(f: Fixture) {
    f.ctx.prNumber = 7;
    const [repo] = await f.ctx.db.select().from(Q.schema.repositories);
    const earlier = await Q.createRun(f.ctx.db, { repositoryId: repo!.id, trigger: "nightly", status: "complete" });
    const target = await Q.createTarget(f.ctx.db, { runId: earlier.id, kind: "pr", prNumber: 7, status: "pushed" });
    const service = await Q.upsertService(f.ctx.db, { targetId: target.id, path: SERVICE_PATH, category: "service" });
    const [job] = await Q.insertJobs(f.ctx.db, [{ targetId: target.id, serviceId: service.id, mutantIds: [], queue: "survived", status: "accepted" }]);
    const base = { jobId: job!.id, serviceId: service.id, targetId: target.id, state: "merged", mergedInto: SPEC };
    await Q.insertTest(f.ctx.db, { ...base, name: "old boundary test", code: OLD });
    await Q.insertTest(f.ctx.db, { ...base, name: "kept test", code: KEEP });
    await writeFile(join(f.root, SPEC), `import { it, expect } from "vitest";\nimport { canRefund } from "./refund.service";\n\n${OLD}\n${KEEP}`);
  }
  const states = async (f: Fixture) => (await Q.listTests(f.ctx.db, { states: ["merged", "dropped", "proving"] })).map((t) => [t.name, t.state]);

  it("removes an out-of-date test and keeps the ones that still pass", async () => {
    const f = await setup(new FixtureAi([{ ...ANALYST, output: { ...(ANALYST.output as object), verdict: "bad_test" } }]));
    await seedEarlier(f);
    f.exec.script = (cmd) => (cmd.includes("old boundary test") ? 1 : 0);
    const out = await recheckEarlierTests(f.ctx);
    expect(out.map((r) => r.test)).toEqual(["old boundary test", "kept test"]);
    expect(out[0]?.outcome).toContain("out of date");
    expect(out[1]?.outcome).toBe("still passes");
    const spec = await readFile(join(f.root, SPEC), "utf8");
    expect(spec).not.toContain("old boundary test");
    expect(spec).toContain("kept test");
    expect(await states(f)).toEqual([["old boundary test", "dropped"], ["kept test", "merged"]]);
    expect((await f.ctx.git.run("diff --cached --name-only")).trim()).toBe(SPEC);
    expect(await Q.listAnalyses(f.ctx.db, f.ctx.runId)).toHaveLength(0);
  });

  it("keeps a failing test as proof of a bug when the analyst blames the code", async () => {
    const f = await setup(new FixtureAi([ANALYST]));
    await seedEarlier(f);
    f.exec.script = (cmd) => (cmd.includes("old boundary test") ? 1 : 0);
    const out = await recheckEarlierTests(f.ctx);
    expect(out[0]?.outcome).toContain("fails after the new commits");
    expect(await states(f)).toEqual([["old boundary test", "proving"], ["kept test", "merged"]]);
    const [a] = await Q.listAnalyses(f.ctx.db, f.ctx.runId);
    expect(a?.source).toBe("engine");
    expect(a?.provingTestId).toBeTruthy();
  });

  it("deletes a test file that has no tests left, so the project's own run does not fail on it", async () => {
    const outdated = { ...ANALYST, output: { ...(ANALYST.output as object), verdict: "bad_test" } };
    const f = await setup(new FixtureAi([outdated, outdated]));
    await seedEarlier(f);
    f.exec.script = () => 1;
    await recheckEarlierTests(f.ctx);
    await expect(readFile(join(f.root, SPEC), "utf8")).rejects.toThrow("ENOENT");
    expect(await states(f)).toEqual([["old boundary test", "dropped"], ["kept test", "dropped"]]);
  });

  it("leaves a test alone when the test runner itself could not start", async () => {
    const ai = new FixtureAi([]);
    const f = await setup(ai);
    await seedEarlier(f);
    const before = await readFile(join(f.root, SPEC), "utf8");
    f.exec.exec = async () => ({ code: 127, stdout: "", stderr: "sh: 1: vitest: not found", timedOut: false });
    const out = await recheckEarlierTests(f.ctx);
    expect(out.map((r) => r.outcome)).toEqual(Array(2).fill("could not be run this time; left as it is"));
    expect(await readFile(join(f.root, SPEC), "utf8")).toBe(before);
    expect(await states(f)).toEqual([["old boundary test", "merged"], ["kept test", "merged"]]);
    expect(ai.calls).toHaveLength(0);
  });

  it("notes a test the author deleted, without calling Tirion", async () => {
    const ai = new FixtureAi([]);
    const f = await setup(ai);
    await seedEarlier(f);
    await writeFile(join(f.root, SPEC), `import { it } from "vitest";\n\n${KEEP}`);
    const out = await recheckEarlierTests(f.ctx);
    expect(out[0]).toEqual({ test: "old boundary test", outcome: "no longer in the PR" });
    expect(ai.calls).toHaveLength(0);
  });
});
