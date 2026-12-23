import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { DEFAULT_SETTINGS, byCodeUnit } from "@saboteur/shared";
import { AiOutputError, type AiClient, type AiRequest, type AiResult } from "../src/ai/client.ts";
import type { TargetContext } from "../src/engine/context.ts";
import { findTestsThatLoad } from "../src/engine/own-tests.ts";
import { runRounds } from "../src/engine/rounds.ts";
import { LocalExecutor, type ExecResult, type Executor } from "../src/exec/executor.ts";
import { Git } from "../src/git/git.ts";
import { patchSource } from "../src/mutants/plant.ts";
import { acceptBugs, amountOfLogic, describeBug, tooCheap, type ProposedBug } from "../src/mutants/realistic.ts";
import { makeFixture, type Fixture } from "./helpers.ts";

const SOURCE = `export function total(prices: number[], shipping: number): number {
  let sum = 0;
  for (const p of prices) {
    sum += p;
  }
  return sum + shipping;
}

export function label(name: string, schema: string): string {
  const clean = name.trim();
  if (schema !== "") {
    return schema + "." + clean;
  }
  return clean;
}
`;
const bug = (patch: Partial<ProposedBug>): ProposedBug => ({
  line: 6, original: "  return sum + shipping;", replacement: "  return sum;", kind: "Wrong calculation", effect: "With this bug, Shipping is never charged.", example: "[1], 2 gives 3; with the bug 1", ...patch,
});
const accept = (proposed: ProposedBug[], more: Partial<Parameters<typeof acceptBugs>[3]> = {}) =>
  acceptBugs("src/a.ts", SOURCE, proposed, { changed: null, taken: [], idPrefix: "ai-1-", ...more });

describe("acceptBugs", () => {
  it("turns a proposal into a bug that can be planted, with its effect in words", () => {
    const { bugs, refused } = accept([bug({})]);
    expect(refused).toEqual([]);
    expect(bugs[0]).toMatchObject({ line: 6, endLine: 6, functionName: "total", mutator: "Wrong calculation", description: "shipping is never charged" });
    expect(patchSource(SOURCE, bugs[0]!)).toContain("  return sum;\n}");
    expect(describeBug(bugs[0]!)).toBe("a bug where shipping is never charged (line 6)");
  });

  it("finds code copied with other spacing, and leaves unchanged lines out of the change", () => {
    const { bugs } = accept([bug({ line: 9, original: "const clean = name.trim();\nif (schema !== \"\") {\nreturn schema + \".\" + clean;", replacement: "const clean = name.trim();\nif (schema !== \"\") {\nreturn schema + clean;" })]);
    expect(bugs).toHaveLength(1);
    expect(patchSource(SOURCE, bugs[0]!)).toContain("return schema + clean;");
  });

  it("refuses what is cheap, unusable, twice in one place or not in the file, and says why", () => {
    const { bugs, refused } = accept([
      bug({}),
      bug({ replacement: "  return shipping;" }),
      bug({ line: 11, original: 'schema !== ""', replacement: 'schema === ""' }),
      bug({ line: 11, original: 'schema !== ""', replacement: "true" }),
      bug({ line: 2, original: "let sum = 0;", replacement: "let sum = 0; // start" }),
      bug({ line: 2, original: "let sum = 0;", replacement: "let sum = ;" }),
      bug({ original: "return nothing;" }),
    ]);
    expect(bugs).toHaveLength(1);
    expect(refused).toEqual([
      "line 6: another bug is already planted there",
      "line 11: it only flips an operator or a true/false",
      "line 11: it only fixes a condition to true or false",
      "line 2: it changes nothing but comments or layout",
      "line 2: the file does not parse with it",
      "line 6: its original code is not in the file",
    ]);
  });

  it("keeps a pull request's bugs on its changed lines", () => {
    expect(accept([bug({})], { changed: [{ start: 1, end: 2 }] }).refused).toEqual(["line 6: it is outside the changed lines"]);
    expect(accept([bug({})], { changed: [{ start: 6, end: 6 }] }).bugs).toHaveLength(1);
  });
});

describe("tooCheap", () => {
  it("allows a dropped check or a dropped input", () => {
    expect(tooCheap("if (a && b.schema === c.schema) x();", "if (a) x();")).toBeNull();
    expect(tooCheap("width * height", "width")).toBeNull();
    expect(tooCheap("a && !b", "a || b")).not.toBeNull();
  });
});

describe("amountOfLogic", () => {
  it("counts what runs inside functions, and nothing in a file of data", () => {
    expect(amountOfLogic("a.ts", "export const A = { x: 1, y: f(2) };\nexport type B = string;\n")).toBe(0);
    expect(amountOfLogic("a.ts", SOURCE)).toBeGreaterThan(5);
    expect(amountOfLogic("a.ts", SOURCE, [{ start: 2, end: 2 }])).toBe(0);
  });
});

let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});

async function write(root: string, files: Record<string, string>) {
  for (const [f, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, f)), { recursive: true });
    await writeFile(join(root, f), text);
  }
}

describe("findTestsThatLoad", () => {
  it("follows imports from the tests to the file, the closest test first", async () => {
    const root = await mkdtemp(join(tmpdir(), "sab-load-"));
    const files = {
      "src/deep.ts": "export const d = 1;",
      "src/index.ts": 'export * from "./deep";',
      "src/user.ts": 'import { d } from "@/index";\nexport const u = d;',
      "src/alone.ts": "export const x = 1;",
      "test/user.test.ts": 'import { u } from "../src/user";',
      "src/deep.test.ts": 'import { d } from "./deep";',
    };
    await write(root, files);
    const found = await findTestsThatLoad(root, Object.keys(files), ["src/deep.ts", "src/alone.ts"]);
    expect(found.get("src/deep.ts")).toEqual(["src/deep.test.ts"]);
    expect(found.get("src/alone.ts")).toEqual([]);
    const viaFolder = await findTestsThatLoad(root, [...Object.keys(files), "src/sub/index.ts"], ["src/user.ts"]);
    expect(viaFolder.get("src/user.ts")).toEqual(["test/user.test.ts"]);
  });
});

/** The project's one test notices a wrong label and nothing else; a new test notices missing shipping. */
class Project implements Executor {
  readonly real = new LocalExecutor();
  commands: string[] = [];
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }
  async exec(command: string, options?: Parameters<Executor["exec"]>[1]): Promise<ExecResult> {
    if (command.startsWith("git ")) return this.real.exec(command, options);
    this.commands.push(command);
    const name = /src\/(\w+)\./.exec(command)?.[1] ?? "a";
    const src = await readFile(join(this.root, `src/${name}.ts`), "utf8");
    const label = command.includes(`${name}.test.ts`) && !src.includes('schema + "." + clean');
    const shipping = command.includes(".saboteur.") && !src.includes("sum + shipping");
    return { code: label || shipping ? 1 : 0, stdout: label || shipping ? "FAIL" : "", stderr: "", timedOut: false };
  }
}

const NEW_TEST = 'import { expect, it } from "vitest";\nimport { total } from "./a";\n\nit("adds shipping to the total", () => {\n  expect(total([1], 2)).toBe(3);\n});\n';

class Ai implements AiClient {
  asked: AiRequest[] = [];
  answers: (ProposedBug[] | Error)[];
  constructor(answers: (ProposedBug[] | Error)[]) {
    this.answers = answers;
  }
  async run(req: AiRequest): Promise<AiResult> {
    this.asked.push(req);
    if (req.role === "bug_planter") {
      const answer = this.answers.shift() ?? [];
      if (answer instanceof Error) throw answer;
      return { output: { bugs: answer.map((b) => ({ ...b })) } };
    }
    await writeFile(join(req.cwd, req.writablePaths[0]!), NEW_TEST);
    return { output: { bugs: [{ bug: 1, result: "TEST", testName: "adds shipping to the total", explanation: "x" }] } };
  }
}

const LABEL_BUG = bug({ line: 12, original: '    return schema + "." + clean;', replacement: "    return schema + clean;", kind: "Wrong value used", effect: "names run together", example: "x" });

async function setup(ai: AiClient, files: Record<string, string> = {}) {
  fx = await makeFixture(ai, { seedJob: false, files: { "src/a.ts": SOURCE, "src/a.test.ts": 'import { label } from "./a";\n', ...files } });
  const project = new Project(fx.root);
  const ctx: TargetContext = {
    ...fx.ctx,
    bugPlanter: "ai",
    executor: project,
    git: new Git(project, fx.root),
    settings: { ...DEFAULT_SETTINGS, categories: [{ category: "service", pattern: "src/**/*.ts" }] },
  };
  return { ctx, project };
}

describe("rounds with bugs the AI invents", () => {
  it("sends only the bugs the project's tests miss to the test writer, and tells it what goes wrong", async () => {
    const ai = new Ai([[LABEL_BUG, bug({})]]);
    const { ctx } = await setup(ai);
    expect(await runRounds(ctx, [ctx])).toBe("complete");
    expect(ai.asked.map((r) => r.role)).toEqual(["bug_planter", "file_writer"]);
    expect(ai.asked[1]!.pack).toContain("With this bug, shipping is never charged.");
    const [service] = await Q.listServices(ctx.db, ctx.targetId);
    expect(service).toMatchObject({ mutantsTotal: 2, caughtBefore: 1, scanned: true });
    const mutants = await Q.listMutants(ctx.db, service!.id);
    expect(mutants.map((m) => [m.statusBefore, m.description])).toEqual([["survived", "shipping is never charged"], ["killed", "names run together"]]);
    expect((await Q.listJobs(ctx.db, ctx.targetId)).map((j) => j.status)).toEqual(["accepted"]);
    expect(await readFile(join(ctx.root, "src/a.ts"), "utf8")).toBe(SOURCE);
  });

  it("refuses bugs the compiler would report", async () => {
    const ai = new Ai([[bug({ replacement: "  return sum + delivery;" })]]);
    const { ctx } = await setup(ai, { "tsconfig.json": '{"compilerOptions":{"strict":true,"skipLibCheck":true,"types":[]}}' });
    await runRounds(ctx, [ctx]);
    expect(await Q.listJobs(ctx.db, ctx.targetId)).toEqual([]);
    expect((await Q.listEvents(ctx.db, ctx.runId)).map((e) => e.type)).toContain("bug.refused");
  });

  it("leaves out a file whose answer is no use and goes on with the others", async () => {
    const ai = new Ai([new AiOutputError("nonsense"), []]);
    const { ctx } = await setup(ai, { "src/b.ts": SOURCE });
    expect(await runRounds(ctx, [ctx])).toBe("complete");
    expect((await Q.listServices(ctx.db, ctx.targetId)).every((s) => s.scanned)).toBe(true);
    expect((await Q.listEvents(ctx.db, ctx.runId)).filter((e) => e.type === "scan.failed")).toHaveLength(1);
  });

  it("invents bugs ahead in a clean checkout while the lanes check them and write tests, every file and pass once", async () => {
    // Enough logic for two passes over each file.
    const long = `${SOURCE}export function many(n: number): number {\n${"  n = Math.abs(n) + 1;\n".repeat(20)}  return n;\n}\n`;
    const names = ["a", "b", "c", "d"];
    const files = Object.fromEntries(names.flatMap((n) => [[`src/${n}.ts`, long], [`src/${n}.test.ts`, `import { label } from "./${n}";\n`]]));
    const planted: string[] = [];
    let dirty = false;
    const ai: AiClient = {
      run: async (req) => {
        if (req.role === "bug_planter") {
          const file = /for `([^`]+)`/.exec(req.pack)![1]!;
          planted.push(file);
          await new Promise((r) => setTimeout(r, 20));
          dirty ||= (await readFile(join(req.cwd, file), "utf8")) !== long;
          return { output: { bugs: req.pack.includes("Already planted") ? [{ ...LABEL_BUG }] : [{ ...LABEL_BUG, line: 2, original: "  let sum = 0;", replacement: "  let sum = 5;" }, { ...bug({}) }] } };
        }
        await writeFile(join(req.cwd, req.writablePaths[0]!), NEW_TEST);
        return { output: { bugs: [1, 2].map((b) => ({ bug: b, result: "TEST", testName: "adds shipping to the total", explanation: "x" })) } };
      },
    };
    const { ctx } = await setup(ai, files);
    const lanes = await Promise.all(
      [1, 2].map(async () => {
        const root = await mkdtemp(join(tmpdir(), "sab-lane-"));
        // No line-ending conversion: the planted bugs' positions come from the target's own files.
        await new LocalExecutor().exec(`git clone -q -c core.autocrlf=false "${ctx.root}" "${root}"`);
        const exec = new Project(root);
        return { ...ctx, root, executor: exec, git: new Git(exec, root) };
      }),
    );
    expect(await runRounds(ctx, lanes)).toBe("complete");
    expect(dirty).toBe(false);
    expect([...planted].sort(byCodeUnit)).toEqual(names.flatMap((n) => [`src/${n}.ts`, `src/${n}.ts`]));
    expect(new Set(planted.slice(0, 4)).size).toBe(4); // every file once before any gets its second pass
    const services = await Q.listServices(ctx.db, ctx.targetId);
    expect(services.map((s) => [s.scanned, s.scannedPieces.length, s.mutantsTotal, s.caughtBefore])).toEqual(names.map(() => [true, 2, 3, 1]));
    expect((await Q.listJobs(ctx.db, ctx.targetId)).filter((j) => j.status === "accepted")).toHaveLength(4);
  });
});
