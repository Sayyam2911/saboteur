import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { FixtureAi } from "../src/ai/fake.ts";
import { matchIssuesToTests, sonarCheckServices } from "../src/engine/sonar-check.ts";
import { NoSonar, SonarCloudClient, keyBatches, parseIssues, parseReportTask, type SonarClient, type SonarIssue } from "../src/sonar/client.ts";
import { GOOD_TEST, WORKBENCH, makeFixture, type Fixture } from "./helpers.ts";

const NAME = "allows a refund equal to the payment";
const IT_ONLY = `it("${NAME}", () => {\n  expect(canRefund(500, 500)).toBe(true);\n});\n`;
const WEAK = GOOD_TEST.replace("toBe(true);", "toBe(true); // TODO-weak");

/** Flags the line holding the marker, like SonarQube flagging a weak assertion. */
class MarkerSonar implements SonarClient {
  analyses = 0;
  async analyse(root: string, files: string[]): Promise<Map<string, SonarIssue[]>> {
    this.analyses++;
    const out = new Map<string, SonarIssue[]>();
    for (const f of files) {
      let text = "";
      try {
        text = await readFile(join(root, f), "utf8");
      } catch {
        // file removed
      }
      const idx = text.split("\n").findIndex((l) => l.includes("TODO-weak"));
      out.set(f, idx === -1 ? [] : [{ line: idx + 1, rule: "typescript:S2699", severity: "MAJOR", message: "Add at least one assertion" }]);
    }
    return out;
  }
  async gate() {
    return "OK";
  }
}

const check = async (f: Fixture, sonar: SonarClient, service: Awaited<ReturnType<typeof Q.listServices>>[number]) => {
  await sonarCheckServices(f.ctx, sonar, [service]);
  return (await Q.listServices(f.ctx.db, f.ctx.targetId))[0]?.sonarStatus;
};

let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});

async function withTest(ai: FixtureAi, code: string) {
  const f = (fx = await makeFixture(ai));
  const [mutant] = await Q.listMutants(f.ctx.db, f.serviceId);
  await writeFile(join(f.root, WORKBENCH), code);
  await Q.insertTest(f.ctx.db, {
    jobId: f.jobId,
    serviceId: f.serviceId,
    targetId: f.ctx.targetId,
    name: NAME,
    code: IT_ONLY,
    snapshot: code,
    mutantId: mutant!.id,
  });
  const [service] = await Q.listServices(f.ctx.db, f.ctx.targetId);
  return { f, service: service! };
}
const states = async (f: Fixture) => (await Q.listTests(f.ctx.db, { serviceId: f.serviceId })).map((t) => t.state);

describe("matching and parsing", () => {
  it("attributes an issue to the test whose lines hold it, and ignores the header", () => {
    const flagged = matchIssuesToTests("a.test.ts", WEAK, [
      { line: 5, rule: "r", severity: "MAJOR", message: "m" },
      { line: 1, rule: "r", severity: "MINOR", message: "import" },
    ]);
    expect(flagged).toEqual([{ testName: NAME, issues: [expect.objectContaining({ line: 5 })] }]);
  });

  it("reads the scanner's report-task file and the issues response", () => {
    expect(parseReportTask("projectKey=p\nceTaskId=AX1\nceTaskUrl=https://x/api/ce/task?id=AX1\n")).toMatchObject({ ceTaskId: "AX1" });
    const issues = parseIssues({ issues: [{ component: "p:src/a.test.ts", line: 4, rule: "r", severity: "MAJOR", message: "m" }] }, "p");
    expect(issues.get("src/a.test.ts")).toEqual([{ line: 4, rule: "r", severity: "MAJOR", message: "m" }]);
  });

  it("asks about a hundred files in several requests, none with an address too long for SonarQube", () => {
    const keys = Array.from({ length: 100 }, (_, n) => `owner_repo:src/lib/data/import/file-${n}.test.ts`);
    const batches = keyBatches(keys);
    expect(batches.length).toBeGreaterThan(1);
    expect(Math.max(...batches.map((b) => b.length))).toBeLessThanOrEqual(2_000);
    expect(batches.flatMap((b) => decodeURIComponent(b).split(","))).toEqual(keys);
  });

  it("treats a server error as SonarQube being unavailable", async () => {
    const client = new SonarCloudClient({
      host: "https://sonar.test",
      token: "t",
      organization: "o",
      projectKey: "p",
      executor: { exec: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }) },
      fetchFn: (async () => new Response("", { status: 503 })) as typeof fetch,
    });
    await expect(client.analyse("/does/not/exist", ["a.ts"])).rejects.toThrow();
  });
});

describe("sonarCheckServices", () => {
  it("passes a clean workbench without calling Tirion", async () => {
    const ai = new FixtureAi([]);
    const { f, service } = await withTest(ai, GOOD_TEST);
    expect(await check(f, new MarkerSonar(), service)).toBe("passed");
    expect(ai.calls).toHaveLength(0);
  });

  it("sends only the flagged test back, re-judges the fix, and re-checks", async () => {
    const ai = new FixtureAi([{ role: "test_writer", output: { result: "TEST", testName: NAME, explanation: "x" }, appendToWritable: IT_ONLY }]);
    const { f, service } = await withTest(ai, WEAK);
    const sonar = new MarkerSonar();
    expect(await check(f, sonar, service)).toBe("fixed");
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]?.pack).toContain("Add at least one assertion");
    expect(sonar.analyses).toBe(2);
    expect((await states(f)).sort()).toEqual(["dropped", "workbench"]);
    const text = await readFile(join(f.root, WORKBENCH), "utf8");
    expect(text).not.toContain("TODO-weak");
    expect(text).toContain(NAME);
    const [after] = await Q.listServices(f.ctx.db, f.ctx.targetId);
    expect([after?.sonarStatus, after?.sonarTries]).toEqual(["fixed", 1]);
  });

  it("drops a test that still fails after three tries and keeps the reasons", async () => {
    const ai = new FixtureAi([{ role: "test_writer", output: { result: "TEST", testName: NAME, explanation: "x" }, appendToWritable: IT_ONLY.replace("toBe(true);", "toBe(true); // TODO-weak") }]);
    const { f, service } = await withTest(ai, WEAK);
    expect(await check(f, new MarkerSonar(), service)).toBe("partial");
    expect(ai.calls).toHaveLength(3);
    expect(await states(f)).toEqual(expect.arrayContaining(["dropped"]));
    expect((await states(f)).filter((s) => s === "workbench")).toHaveLength(0);
    await expect(access(join(f.root, WORKBENCH))).rejects.toThrow();
    const dropped = (await Q.listTests(f.ctx.db, { serviceId: f.serviceId })).at(-1);
    expect(JSON.stringify(dropped?.sonarIssues)).toContain("S2699");
  });

  it("leaves the status pending when SonarQube is unavailable, without failing the run", async () => {
    const { f, service } = await withTest(new FixtureAi([]), GOOD_TEST);
    expect(await check(f, new NoSonar(), service)).toBe("pending");
    const events = (await Q.listEvents(f.ctx.db, f.ctx.runId)).map((e) => e.type);
    expect(events).toContain("sonar.unavailable");
  });
});

