import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { AiInfraError, type AiClient, type AiRequest, type AiResult } from "../src/ai/client.ts";
import { runCategory, updateCatchRates } from "../src/engine/rounds.ts";
import { strykerCommand } from "../src/engine/scan.ts";
import type { StrykerReport } from "../src/mutants/stryker-report.ts";
import { makeFixture, type Fixture } from "./helpers.ts";

const PATH = "src/refunds.service.ts";
const WORKBENCH = "src/refunds.service.saboteur.spec.ts";
const SOURCE = `export class Refunds {
  refund(paid: number, amount: number) {
    console.log("refunding", amount);
    if (amount > paid) {
      throw new Error("too much");
    }
    const timeout = 500 + 100;
    return paid - amount;
  }
}
export function helper(a: number) {
  return a + 1;
}
`;

function loc(needle: string) {
  const idx = SOURCE.indexOf(needle);
  const before = SOURCE.slice(0, idx).split("\n");
  const column = before[before.length - 1]!.length + 1;
  const line = before.length;
  return { start: { line, column }, end: { line, column: column + needle.length } };
}

const REPORT: StrykerReport = {
  files: {
    [PATH]: {
      source: SOURCE,
      mutants: [
        { id: "1", mutatorName: "EqualityOperator", replacement: ">=", status: "Survived", location: loc(">") },
        { id: "2", mutatorName: "StringLiteral", replacement: '""', status: "Survived", location: loc('"refunding"') },
        { id: "3", mutatorName: "StringLiteral", replacement: '""', status: "Survived", location: loc('"too much"') },
        { id: "4", mutatorName: "ArithmeticOperator", replacement: "500 - 100", status: "Survived", location: loc("500 + 100") },
        { id: "5", mutatorName: "ArithmeticOperator", replacement: "paid + amount", status: "NoCoverage", location: loc("paid - amount") },
        { id: "6", mutatorName: "ArithmeticOperator", replacement: "a - 1", status: "NoCoverage", location: loc("a + 1") },
        { id: "7", mutatorName: "ArithmeticOperator", replacement: "a * 1", status: "CompileError", location: loc("a + 1") },
        { id: "8", mutatorName: "ConditionalExpression", replacement: "false", status: "Killed", location: loc("amount > paid") },
      ],
    },
  },
};

const TESTS = [
  `import { expect, it } from "vitest";
import { Refunds } from "./refunds.service";

it("accepts a refund equal to the payment", () => {
  // kills-gte
  const refunds = new Refunds();
  expect(() => refunds.refund(500, 500)).not.toThrow();
});
`,
  `it("returns the remaining balance after a refund", () => {
  // kills-sub
  expect(new Refunds().refund(500, 120)).toBe(380);
  expect(new Refunds().refund(10, 10)).toBe(0);
});
`,
  `import { helper } from "./refunds.service";

it("helper adds one to its argument", () => {
  // kills-helper
  const results = [helper(41), helper(-1)];
  expect(results).toEqual([42, 0]);
});
`,
];
const NAMES = [
  "accepts a refund equal to the payment",
  "returns the remaining balance after a refund",
  "helper adds one to its argument",
];

/** Writes the next scripted test to the workbench each time it is asked, like a test writer would. */
class ScriptedWriter implements AiClient {
  calls = 0;
  async run(req: AiRequest): Promise<AiResult> {
    const i = this.calls++;
    const target = join(req.cwd, req.writablePaths[0]!);
    let current = "";
    try {
      current = await readFile(target, "utf8");
    } catch {
      // first test: no workbench yet
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, current ? `${current}\n${TESTS[i]}` : TESTS[i]!);
    return { output: { result: "TEST", testName: NAMES[i]!, explanation: "x" } };
  }
}

let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});

async function setup(ai: AiClient) {
  fx = await makeFixture(ai, { seedJob: false, files: { [PATH]: SOURCE }, servicePath: PATH, workbenchPath: WORKBENCH });
  fx.exec.onStryker = async () => {
    const out = join(fx!.root, "reports/mutation/mutation.json");
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(REPORT));
  };
  fx.exec.script = (_c, src, wb) => {
    if (src.includes("amount >= paid") && wb.includes("kills-gte")) return 1;
    if (src.includes("paid + amount") && wb.includes("kills-sub")) return 1;
    if (src.includes("a - 1") && wb.includes("kills-helper")) return 1;
    return 0;
  };
  return fx;
}

describe("scan and rounds", () => {
  it("plans jobs without noise, then works survived before no-coverage and records catch rates", async () => {
    const ai = new ScriptedWriter();
    const f = await setup(ai);
    const done: string[] = [];
    const result = await runCategory(f.ctx, "service", "src/**/*.service.ts", {
      onServiceDone: async (_c, s) => void done.push(s.path),
    });
    expect(result).toBe("complete");

    const [service] = await Q.listServices(f.ctx.db, f.ctx.targetId);
    expect(service?.path).toBe(PATH);
    expect(service?.workbenchPath).toBe(WORKBENCH);
    expect(service?.scanned).toBe(true);
    expect(done).toEqual([PATH]);

    const mutants = await Q.listMutants(f.ctx.db, service!.id);
    expect(mutants).toHaveLength(7); // the compile error is dropped
    expect(mutants.filter((m) => m.skipReason === "noise").map((m) => m.strykerId).sort()).toEqual(["2", "3", "4"]);

    const jobs = await Q.listJobs(f.ctx.db, f.ctx.targetId);
    expect([...jobs].sort((a, b) => a.round - b.round).map((j) => [j.queue, j.status, j.round])).toEqual([
      ["survived", "accepted", 1],
      ["no_coverage", "accepted", 2],
      ["no_coverage", "accepted", 3],
    ]);
    expect(ai.calls).toBe(3);

    await updateCatchRates(f.ctx);
    const [after] = await Q.listServices(f.ctx.db, f.ctx.targetId);
    // 1 killed before; 3 new tests; noise left out of the total.
    expect([after?.mutantsTotal, after?.caughtBefore, after?.caughtAfter]).toEqual([4, 1, 4]);
  });

  it("does not scan again on resume and skips finished jobs", async () => {
    const f = await setup(new ScriptedWriter());
    await runCategory(f.ctx, "service", "src/**/*.service.ts");
    let scans = 0;
    f.exec.onStryker = async () => void scans++;
    const calls = new ScriptedWriter();
    f.ctx.ai = calls;
    expect(await runCategory(f.ctx, "service", "src/**/*.service.ts")).toBe("complete");
    expect(scans).toBe(0);
    expect(calls.calls).toBe(0);
  });

  it("stops between jobs when a stop is requested and picks up where it left off", async () => {
    const ai = new ScriptedWriter();
    const f = await setup(ai);
    let allowed = 1;
    f.ctx.shouldStop = () => ai.calls >= allowed;
    expect(await runCategory(f.ctx, "service", "src/**/*.service.ts")).toBe("stopped");
    const statuses = async () => (await Q.listJobs(f.ctx.db, f.ctx.targetId)).map((j) => j.status).sort();
    expect(await statuses()).toEqual(["accepted", "pending", "pending"]);
    // Resume: the workbench on disk is rebuilt from the database, and work continues.
    allowed = 99;
    f.ctx.shouldStop = () => false;
    expect(await runCategory(f.ctx, "service", "src/**/*.service.ts")).toBe("complete");
    expect(await statuses()).toEqual(["accepted", "accepted", "accepted"]);
    expect(ai.calls).toBe(3);
  });

  it("parks a job whose model keeps being unavailable only when told the failure is permanent", async () => {
    const ai: AiClient = { run: async () => Promise.reject(new AiInfraError("no key", false)) };
    const f = await setup(ai);
    await expect(runCategory(f.ctx, "service", "src/**/*.service.ts")).rejects.toThrow("no key");
    // The job is not lost: its try was closed without counting.
    const jobs = await Q.listJobs(f.ctx.db, f.ctx.targetId);
    const attempts = (await Promise.all(jobs.map((j) => Q.listAttempts(f.ctx.db, j.id)))).flat();
    expect(attempts.map((a) => a.counted)).toEqual([false]);
    expect(jobs.every((j) => j.triesUsed === 0)).toBe(true);
  });
});

describe("scanning in batches", () => {
  /** Two functions of 100 lines each: two pieces, too big for one batch. */
  const fn = (name: string) => `export function ${name}(a: number) {\n${"  // line\n".repeat(97)}  return a + 1;\n}\n`;
  const BIG = "src/big.service.ts";

  it("works the first piece's jobs before it scans the second, and resumes after the pieces it has", async () => {
    const source = fn("first") + fn("second");
    const ai: AiClient = { run: async () => ({ output: { result: "UNCATCHABLE", explanation: "x", reason: "same" } }) };
    fx = await makeFixture(ai, { seedJob: false, files: { [BIG]: source }, servicePath: BIG, workbenchPath: "src/big.service.saboteur.spec.ts" });
    const f = fx;
    const jobsAtScan: string[][] = [];
    f.exec.onStryker = async () => {
      jobsAtScan.push((await Q.listJobs(f.ctx.db, f.ctx.targetId)).map((j) => j.status));
      const mutant = (line: number) => ({ id: "0", mutatorName: "ArithmeticOperator", replacement: "a - 1", status: "Survived", location: { start: { line, column: 10 }, end: { line, column: 15 } } });
      const out = join(f.root, "reports/mutation/mutation.json");
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify({ files: { [BIG]: { source, mutants: [mutant(jobsAtScan.length === 1 ? 99 : 199)] } } }));
    };
    let stop = false;
    f.ctx.shouldStop = () => stop;
    const run = f.ctx.recorder.event.bind(f.ctx.recorder);
    f.ctx.recorder.event = async (type, payload) => {
      if (type === "scan.done") stop = jobsAtScan.length === 1;
      return run(type, payload);
    };
    expect(await runCategory(f.ctx, "service", "src/**/*.service.ts")).toBe("stopped");
    const service = async () => (await Q.listServices(f.ctx.db, f.ctx.targetId))[0]!;
    expect((await service()).scannedPieces).toEqual(["1-100"]);
    expect((await service()).scanned).toBe(false);

    stop = false;
    expect(await runCategory(f.ctx, "service", "src/**/*.service.ts")).toBe("complete");
    expect(jobsAtScan).toHaveLength(2); // the first piece was not scanned again
    expect(jobsAtScan[1]).not.toContain("pending"); // and its job was done before the second scan
    expect((await service()).scanned).toBe(true);
    expect((await service()).mutantsTotal).toBe(2);
    expect((await Q.listMutants(f.ctx.db, (await service()).id)).map((m) => m.line)).toEqual([99, 199]);
  });
});

describe("a scan that fails", () => {
  const file = (n: string) => `export function ${n}(a: number) {\n${"  // line\n".repeat(147)}  return a + 1;\n}\n`;
  const setup = async (failing: (scan: number) => boolean) => {
    const ai: AiClient = { run: async () => Promise.reject(new Error("no job expected")) };
    fx = await makeFixture(ai, { seedJob: false, files: { "src/a.service.ts": file("a"), "src/b.service.ts": file("b"), "src/c.service.ts": file("c") } });
    let scan = 0;
    fx.exec.onStryker = async () => {
      if (failing(++scan)) return; // no report
      const out = join(fx!.root, "reports/mutation/mutation.json");
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify({ files: {} }));
    };
    return fx;
  };

  it("leaves that piece out and goes on once others were scanned", async () => {
    const f = await setup((n) => n === 2);
    expect(await runCategory(f.ctx, "service", "src/*.service.ts")).toBe("complete");
    expect((await Q.listServices(f.ctx.db, f.ctx.targetId)).every((s) => s.scanned)).toBe(true);
    expect((await Q.listEvents(f.ctx.db, f.ctx.runId)).filter((e) => e.type === "scan.failed")).toHaveLength(1);
  });

  it("stops the target when the very first scan fails", async () => {
    const f = await setup(() => true);
    await expect(runCategory(f.ctx, "service", "src/*.service.ts")).rejects.toThrow("StrykerJS produced no report");
  });
});

describe("strykerCommand", () => {
  it("scans per test, without tonight's tests, with all ranges in one --mutate list", () => {
    const cmd = strykerCommand("vitest", ["src/a.ts:1-5", "src/b.ts"], 4, ["src/a.test.ts"]);
    expect(cmd).toContain("--coverageAnalysis perTest");
    expect(cmd).toContain("--ignoreStatic");
    expect(cmd).toContain("--concurrency 4");
    expect(cmd).toContain('--ignorePatterns "**/*.saboteur.test.ts,**/*.saboteur.spec.ts"');
    expect(cmd).toContain('--mutate "src/a.ts:1-5,src/b.ts"');
    expect(cmd.match(/--mutate/g)).toHaveLength(1);
    expect(cmd).toContain('--testFiles "src/a.test.ts"');
    expect(cmd).not.toContain("jsonReporter");
    expect(strykerCommand("vitest", ["src/a.ts"], 2)).not.toContain("--testFiles");
  });
});
