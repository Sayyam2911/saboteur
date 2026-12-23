import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { DEFAULT_SETTINGS } from "@saboteur/shared";
import { AiInfraError, type AiClient, type AiRequest, type AiResult } from "../src/ai/client.ts";
import type { TargetContext } from "../src/engine/context.ts";
import { mergeTarget } from "../src/engine/merge.ts";
import { runRounds, updateCatchRates } from "../src/engine/rounds.ts";
import { strykerCommand } from "../src/engine/scan.ts";
import { LocalExecutor, type ExecResult, type Executor } from "../src/exec/executor.ts";
import { Git } from "../src/git/git.ts";
import { testsOf } from "../src/judge/static.ts";
import type { StrykerMutant } from "../src/mutants/stryker-report.ts";
import { makeFixture, type Fixture } from "./helpers.ts";

/** A file with `n` functions, each with one decision. */
const source = (n: number) => Array.from({ length: n }, (_, i) => `export function f${i}(a: number) {\n  if (a > ${i}) return "yes";\n  return "no";\n}\n`).join("");
const pathOf = (cmd: string) => /"([^"]+\.spec\.ts)"/.exec(cmd)?.[1];
const TEST = (i: number) => `it("f${i} says no at its limit", () => {\n  const kills = ${i};\n  expect(f${i}(${i})).toBe("no");\n${"  // step\n".repeat(i)}});\n`;

/**
 * Real git; StrykerJS says every bug survived; a workbench test "fails" when the function it names
 * has its condition replaced by `true`.
 */
class Project implements Executor {
  readonly real = new LocalExecutor();
  scans: string[] = [];
  onScan: ((cmd: string) => void) | null = null;
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }
  async exec(command: string, options?: Parameters<Executor["exec"]>[1]): Promise<ExecResult> {
    const ok = { code: 0, stdout: "", stderr: "", timedOut: false };
    if (command.startsWith("git ")) return this.real.exec(command, options);
    if (command.startsWith("npm install")) return ok;
    if (command.startsWith("npx stryker")) {
      this.scans.push(command);
      this.onScan?.(command);
      await this.writeReport(command);
      return ok;
    }
    const wb = pathOf(command);
    if (!wb) return ok;
    const src = await readFile(join(this.root, wb.replace(/(\.saboteur)?\.spec/, "")), "utf8");
    const only = /-t "([^"]+)"/.exec(command)?.[1];
    const tests = testsOf(wb, await readFile(join(this.root, wb), "utf8")).filter((t) => !only || t.name === only);
    const caught = tests.some((t) => new RegExp(`function f${/kills = (\d+)/.exec(t.text)?.[1]}\\(a: number\\) \\{\\n  if \\(true\\)`).test(src));
    return caught ? { ...ok, code: 1, stdout: "FAIL" } : ok;
  }
  private async writeReport(command: string): Promise<void> {
    const files: Record<string, { source: string; mutants: StrykerMutant[] }> = {};
    let id = 0;
    for (const m of /--mutate "([^"]+)"/.exec(command)![1]!.split(",")) {
      const [, path, line, from, to] = /^(.+?):(\d+):(\d+)-\d+:(\d+)$/.exec(m)!;
      files[path!] ??= { source: await readFile(join(this.root, path!), "utf8"), mutants: [] };
      const at = { line: Number(line) };
      files[path!]!.mutants.push({
        id: String(id++), mutatorName: "ConditionalExpression", replacement: "true", status: "Survived",
        location: { start: { ...at, column: Number(from) + 1 }, end: { ...at, column: Number(to) + 1 } },
      });
    }
    const out = join(this.root, "reports/mutation/mutation.json");
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify({ files }));
  }
}

/** Writes a good test for every bug it is asked about, except those `skip` names. */
class Writer implements AiClient {
  files: string[] = [];
  running = 0;
  most = 0;
  skip: (path: string, fn: number) => boolean = () => false;
  /**
   * The first `meet` calls wait until that many are running at once (or `meetMs` has passed), so
   * lanes that start some time apart, as on a busy machine, still overlap. Lanes that cannot run
   * together leave `most` lower and fail the test.
   */
  meet = 0;
  meetMs = 30_000;
  private started = 0;
  async run(req: AiRequest): Promise<AiResult> {
    const nth = ++this.started;
    this.most = Math.max(this.most, ++this.running);
    if (nth <= this.meet) {
      const until = Date.now() + this.meetMs;
      while (this.running < this.meet && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 30));
    const wb = req.writablePaths[0]!;
    this.files.push(wb);
    const asked = [...req.pack.matchAll(/^### Bug \d+: .* in f(\d+)$/gm)].map((m) => Number(m[1]));
    let text = await readFile(join(req.cwd, wb), "utf8").catch(() => 'import { expect, it } from "vitest";\n');
    for (const fn of asked) text += this.skip(wb, fn) ? TEST(fn).replace("kills = ", "misses = ") : TEST(fn);
    await writeFile(join(req.cwd, wb), text);
    this.running--;
    return { output: { bugs: asked.map((fn, i) => ({ bug: i + 1, result: "TEST", testName: `f${fn} says no at its limit`, explanation: "x" })) }, tokens: 300, cost: 0.3 };
  }
}

let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});

async function setup(ai: AiClient, sizes: Record<string, number>) {
  const files = Object.fromEntries(Object.entries(sizes).map(([name, n]) => [`src/${name}.ts`, source(n)]));
  fx = await makeFixture(ai, { seedJob: false, files });
  const project = new Project(fx.root);
  const ctx: TargetContext = {
    ...fx.ctx,
    executor: project,
    git: new Git(project, fx.root),
    settings: { ...DEFAULT_SETTINGS, categories: [{ category: "service", pattern: "src/**/*.ts" }] },
  };
  const lane = async (): Promise<TargetContext> => {
    const root = await mkdtemp(join(tmpdir(), "sab-lane-"));
    // No line-ending conversion (Git for Windows defaults to CRLF): a bug's position in the target's
    // files must be the same position in the lane's.
    await project.real.exec(`git clone -q -c core.autocrlf=false "${ctx.root}" "${root}"`);
    const exec = new Project(root);
    return { ...ctx, root, executor: exec, git: new Git(exec, root) };
  };
  const jobs = async () => Q.listJobs(ctx.db, ctx.targetId);
  const services = async () => Q.listServices(ctx.db, ctx.targetId);
  return { ctx, project, lane, jobs, services };
}

describe("rounds", () => {
  it("visits every file with its few best bugs before it goes deeper into any", async () => {
    const ai = new Writer();
    const { ctx, project, jobs, services } = await setup(ai, { big: 12, small: 2 });
    const done: string[] = [];
    expect(await runRounds(ctx, [ctx], { onServiceDone: async (_c, s) => void done.push(s.path) })).toBe("complete");
    expect(done).toEqual(["src/big.ts", "src/small.ts", "src/big.ts"]);
    expect(project.scans).toHaveLength(2); // both files together, then the rest of the big one
    expect((await jobs()).map((j) => j.status)).toEqual(Array(8).fill("accepted")); // 3 + 2, then 3 more
    expect((await services()).map((s) => [s.path, s.scannedPieces, s.scanned])).toEqual([
      ["src/big.ts", ["pass-1", "pass-2"], true],
      ["src/small.ts", ["pass-1"], true],
    ]);
    await updateCatchRates(ctx);
    expect((await services()).map((s) => [s.mutantsTotal, s.caughtAfter])).toEqual([[12, 6], [2, 2]]);
  });

  it("judges each test by itself: a weak one costs only its own bug, and gets one more session", async () => {
    const ai = new Writer();
    ai.skip = (_p, fn) => fn === 1;
    const { ctx, jobs } = await setup(ai, { a: 3 });
    await runRounds(ctx, [ctx]);
    expect((await jobs()).map((j) => j.status).sort()).toEqual(["accepted", "accepted", "parked"]);
    expect(ai.files).toHaveLength(2);
    const workbench = await readFile(join(ctx.root, "src/a.saboteur.spec.ts"), "utf8");
    expect(workbench).toContain("f0 says no");
    expect(workbench).not.toContain("f1 says no");
    const attempts = (await Promise.all((await jobs()).map((j) => Q.listAttempts(ctx.db, j.id)))).flat();
    expect(attempts.reduce((n, a) => n + (a.modelTokens ?? 0), 0)).toBe(600); // two sessions, shared out
  });

  it("works several files at once in separate checkouts and merges them into the target's own", async () => {
    const ai = new Writer();
    ai.meet = 3; // three lanes, so three sessions at the same time
    const { ctx, lane, jobs } = await setup(ai, { a: 2, b: 2, c: 2, d: 2 });
    const lanes = [await lane(), await lane(), await lane()];
    expect(await runRounds(ctx, lanes)).toBe("complete");
    expect(ai.most).toBe(3);
    expect((await jobs()).every((j) => j.status === "accepted")).toBe(true);
    const merges = await mergeTarget(ctx, lanes);
    expect(merges.flatMap((m) => m.merged)).toHaveLength(8);
    expect((await ctx.git.run("diff --cached --name-only")).trim().split("\n")).toEqual(["a", "b", "c", "d"].map((n) => `src/${n}.spec.ts`));
  });

  it("sends at most five bugs of a pull request to the AI, only on its changed lines", async () => {
    const { ctx, project, jobs } = await setup(new Writer(), { a: 12, b: 3 });
    ctx.targetKind = "pr";
    ctx.changedLines = new Map([["src/a.ts", [{ start: 1, end: 400 }]]]);
    expect(await runRounds(ctx, [ctx])).toBe("complete");
    expect(await jobs()).toHaveLength(5);
    expect(project.scans).toHaveLength(1);
    expect(project.scans[0]).not.toContain("src/b.ts");
  });

  it("stops between files when asked and picks up where it left off, without scanning again", async () => {
    const ai = new Writer();
    const { ctx, project, jobs } = await setup(ai, { a: 2, b: 2 });
    ctx.shouldStop = () => ai.files.length >= 1;
    expect(await runRounds(ctx, [ctx])).toBe("stopped");
    expect((await jobs()).map((j) => j.status).sort()).toEqual(["accepted", "accepted", "pending", "pending"]);
    ctx.shouldStop = () => false;
    expect(await runRounds(ctx, [ctx])).toBe("complete");
    expect((await jobs()).every((j) => j.status === "accepted")).toBe(true);
    expect(project.scans).toHaveLength(1);
  });

  it("ends with the error, in every lane, when the model is permanently unavailable", async () => {
    const { ctx, lane, jobs } = await setup({ run: async () => Promise.reject(new AiInfraError("no key", false)) }, { a: 1, b: 1 });
    await expect(runRounds(ctx, [await lane(), await lane()])).rejects.toThrow("no key");
    const attempts = (await Promise.all((await jobs()).map((j) => Q.listAttempts(ctx.db, j.id)))).flat();
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.every((a) => !a.counted)).toBe(true); // no try is lost
  });
});

describe("a scan that fails", () => {
  it("leaves out the one awkward file and keeps the others", async () => {
    const { ctx, project, services } = await setup(new Writer(), { a: 12, b: 11, c: 1 });
    project.onScan = (cmd) => {
      if (project.scans.length > 1 && cmd.includes("src/a.ts")) throw new Error("StrykerJS crashed");
    };
    expect(await runRounds(ctx, [ctx])).toBe("complete");
    expect((await services()).every((s) => s.scanned)).toBe(true);
    const failed = (await Q.listEvents(ctx.db, ctx.runId)).filter((e) => e.type === "scan.failed");
    expect(failed.map((e) => (e.payload as { file: string }).file)).toEqual(["src/a.ts"]);
    expect((await services()).find((s) => s.path === "src/b.ts")?.mutantsTotal).toBe(11);
  });

  it("stops the target when the very first scan fails", async () => {
    const { ctx, project } = await setup(new Writer(), { a: 1 });
    project.onScan = () => {
      throw new Error("StrykerJS is not installed");
    };
    await expect(runRounds(ctx, [ctx])).rejects.toThrow("StrykerJS is not installed");
  });
});

describe("strykerCommand", () => {
  it("scans per test, without tonight's tests, with all ranges in one --mutate list", () => {
    const cmd = strykerCommand("vitest", ["src/a.ts:1:2-1:5", "src/b.ts"], 4, ["src/a.test.ts"]);
    expect(cmd).toContain("--coverageAnalysis perTest");
    expect(cmd).toContain("--ignoreStatic");
    expect(cmd).toContain("--concurrency 4");
    expect(cmd).toContain('--ignorePatterns "**/*.saboteur.test.ts,**/*.saboteur.spec.ts"');
    expect(cmd).toContain('--mutate "src/a.ts:1:2-1:5,src/b.ts"');
    expect(cmd.match(/--mutate/g)).toHaveLength(1);
    expect(cmd).toContain('--testFiles "src/a.test.ts"');
    expect(strykerCommand("vitest", ["src/a.ts"], 2)).not.toContain("--testFiles");
  });
});
