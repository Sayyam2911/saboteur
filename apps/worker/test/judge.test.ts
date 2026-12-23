import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { LocalExecutor, type ExecResult, type Executor } from "../src/exec/executor.ts";
import { stopAtFirstFailure } from "../src/engine/plant-bugs.ts";
import { buildTestCommand, judgeTest, snapshotTree, type JudgeInput } from "../src/judge/judge.ts";
import { checkImports, checkReadsSource } from "../src/judge/static.ts";

const SRC = "export function canRefund(paid: number, amount: number) {\n  return amount > paid ? false : true;\n}\n";
const WORKBENCH_REL = "src/refund.saboteur.test.ts";

const NEW_TEST = `import { expect, it } from "vitest";
import { canRefund } from "./refund";

it("allows a refund equal to the payment", () => {
  expect(canRefund(500, 500)).toBe(true);
});
`;

const PREVIOUS = `import { expect, it } from "vitest";
import { canRefund } from "./refund";

it("rejects a refund above the payment", () => {
  expect(canRefund(500, 600)).toBe(false);
});
`;

/** Runs git for real; "tests" are simulated by looking at the current source file. */
class FakeTestExecutor implements Executor {
  readonly real = new LocalExecutor();
  testCalls: string[] = [];
  /** Decides the exit code of a test command from the source on disk. */
  onTest: (cmd: string, src: string, call: number) => number = (_c, src) => (src.includes(">=") ? 1 : 0);
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
  }
  async exec(command: string, options?: Parameters<Executor["exec"]>[1]): Promise<ExecResult> {
    if (command.startsWith("git ")) return this.real.exec(command, options);
    this.testCalls.push(command);
    const src = await readFile(join(this.root, "src/refund.ts"), "utf8");
    const code = this.onTest(command, src, this.testCalls.length);
    return { code, stdout: code === 0 ? "ok" : "FAIL expected true", stderr: "", timedOut: false };
  }
}

let root: string;
let exec: FakeTestExecutor;

async function write(rel: string, content: string) {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), content);
}

async function input(over: Partial<JudgeInput> = {}): Promise<JudgeInput> {
  const start = SRC.indexOf(">");
  return {
    root,
    workbenchRel: WORKBENCH_REL,
    previousWorkbench: PREVIOUS,
    existingTestFiles: [],
    mutants: [{ file: join(root, "src/refund.ts"), start, end: start + 1, original: ">", replacement: ">=" }],
    testCommand: "npm test",
    dependencies: new Set(["lodash"]),
    before: await snapshotTree(root, exec),
    executor: exec,
    typecheck: false,
    ...over,
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sab-judge-"));
  exec = new FakeTestExecutor(root);
  await write("package.json", JSON.stringify({ name: "p", devDependencies: { lodash: "1" } }));
  await write("src/refund.ts", SRC);
  await write("src/other.ts", "export const x = 1;\n");
  await exec.real.exec("git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -q -m init", { cwd: root });
  await write(WORKBENCH_REL, PREVIOUS); // the last accepted workbench is untracked
});

describe("judgeTest", () => {
  it("accepts a test that passes on the real code and fails with the bug", async () => {
    const i = await input();
    await write(WORKBENCH_REL, PREVIOUS + "\n" + NEW_TEST.split("\n").slice(3).join("\n"));
    const verdict = await judgeTest(i);
    expect(verdict.accepted).toBe(true);
    expect(verdict.newTest?.name).toBe("allows a refund equal to the payment");
    expect(verdict.killedMutant).toBe(0);
    expect(verdict.results.every((r) => r.passed)).toBe(true);
    // 3 whole-file runs + 1 sanity run + 1 planted run
    expect(exec.testCalls).toHaveLength(5);
    expect(exec.testCalls.at(-1)).toContain("-t");
    expect(await readFile(join(root, "src/refund.ts"), "utf8")).toBe(SRC);
  });

  const withNewTest = (extra = "") => PREVIOUS + "\n" + NEW_TEST.split("\n").slice(3).join("\n") + extra;

  it("rejects a try that touched another file", async () => {
    const i = await input();
    await write(WORKBENCH_REL, withNewTest());
    await write("src/other.ts", "export const x = 2;\n");
    const v = await judgeTest(i);
    expect(v.failure?.reason).toBe("touched_other_files");
    expect(v.failure?.detail).toContain("src/other.ts");
    expect(exec.testCalls).toHaveLength(0);
  });

  it("rejects a try that changed an earlier test", async () => {
    const i = await input();
    await write(WORKBENCH_REL, withNewTest().replace("toBe(false)", "toBe(true)"));
    expect((await judgeTest(i)).failure?.reason).toBe("touched_other_files");
  });

  it("requires exactly one new test", async () => {
    const i = await input();
    await write(WORKBENCH_REL, withNewTest('\nit("another", () => { expect(canRefund(1, 0)).toBe(true); });\n'));
    const v = await judgeTest(i);
    expect(v.failure?.reason).toBe("touched_other_files");
    expect(v.failure?.detail).toContain("exactly one");
  });

  it("rejects syntax errors", async () => {
    const i = await input();
    await write(WORKBENCH_REL, withNewTest("\nit('x', () => {\n"));
    expect((await judgeTest(i)).failure?.reason).toBe("syntax");
  });

  it("rejects an import that is not a dependency", async () => {
    const i = await input();
    await write(WORKBENCH_REL, 'import _ from "left-pad";\n' + withNewTest());
    const v = await judgeTest(i);
    expect(v.failure?.reason).toBe("forbidden_import");
    expect(v.failure?.instruction).toContain("lodash");
  });

  it("rejects a test that reads source as text", async () => {
    const i = await input();
    const body = `import { readFileSync } from "node:fs";\nimport { it, expect } from "vitest";\nit("allows a refund equal to the payment", () => {\n  expect(readFileSync("src/refund.ts", "utf8")).toContain("amount > paid");\n});\n`;
    await write(WORKBENCH_REL, PREVIOUS + "\n" + body);
    expect((await judgeTest(i)).failure?.reason).toBe("reads_source");
  });

  it("rejects a near-copy of an earlier test", async () => {
    const i = await input();
    const copy = PREVIOUS.replace("rejects a refund above the payment", "rejects a bigger refund").replace("600", "700");
    await write(WORKBENCH_REL, PREVIOUS + "\n" + copy.split("\n").slice(3).join("\n"));
    expect((await judgeTest(i)).failure?.reason).toBe("duplicate");
  });

  it("reports fails_on_original with the real error output", async () => {
    const i = await input();
    await write(WORKBENCH_REL, withNewTest());
    exec.onTest = () => 1;
    const v = await judgeTest(i);
    expect(v.failure?.reason).toBe("fails_on_original");
    expect(v.errorExcerpt).toContain("FAIL expected true");
  });

  it("reports flaky when a later run fails", async () => {
    const i = await input();
    await write(WORKBENCH_REL, withNewTest());
    exec.onTest = (_c, _s, call) => (call === 2 ? 1 : 0);
    expect((await judgeTest(i)).failure?.reason).toBe("flaky");
  });

  it("reports passes_with_bug with the changed code", async () => {
    const i = await input();
    await write(WORKBENCH_REL, withNewTest());
    exec.onTest = () => 0;
    const v = await judgeTest(i);
    expect(v.failure?.reason).toBe("passes_with_bug");
    expect(v.failure?.instruction).toContain("`>` to `>=`");
  });

  it("accepts a group job when the test catches one of its mutants", async () => {
    const start = SRC.indexOf(">");
    const i = await input({
      mutants: [
        { file: join(root, "src/refund.ts"), start: 0, end: 6, original: "export", replacement: "export" },
        { file: join(root, "src/refund.ts"), start, end: start + 1, original: ">", replacement: ">=" },
      ],
    });
    await write(WORKBENCH_REL, withNewTest());
    const v = await judgeTest(i);
    expect(v.accepted).toBe(true);
    expect(v.killedMutant).toBe(1);
  });
});

describe("static checks", () => {
  it("allows relative, built-in and project imports", () => {
    const src = 'import a from "./a";\nimport { join } from "node:path";\nimport _ from "lodash/fp";\nimport { it } from "vitest";\n';
    expect(checkImports("t.ts", src, new Set(["lodash"]))).toBeNull();
  });

  it("rejects child_process and computed requires", () => {
    expect(checkImports("t.ts", 'import { exec } from "child_process";', new Set())?.reason).toBe("forbidden_import");
    expect(checkImports("t.ts", "const m = require(name);", new Set())?.reason).toBe("forbidden_import");
  });

  it("lets a test read a JSON fixture but not source", () => {
    const ok = 'import fs from "node:fs";\nconst d = fs.readFileSync("fixtures/a.json", "utf8");';
    const bad = 'import fs from "node:fs";\nconst d = fs.readFileSync(new URL("./a.ts", import.meta.url), "utf8");';
    expect(checkReadsSource("t.ts", ok)).toBeNull();
    expect(checkReadsSource("t.ts", bad)?.reason).toBe("reads_source");
    expect(checkReadsSource("t.ts", "const s = Function.prototype.toString.call(f);")?.reason).toBe("reads_source");
  });
});

describe("buildTestCommand", () => {
  it("stops a run with a planted bug at its first failure, where the runner can", () => {
    expect(stopAtFirstFailure("npx vitest run")).toBe("npx vitest run --bail=1");
    expect(stopAtFirstFailure("npx jest")).toBe("npx jest --bail");
    expect(stopAtFirstFailure("npm test")).toBe("npm test");
  });

  it("adds -- for npm scripts and escapes the test name for -t", () => {
    expect(buildTestCommand("npm test", "a.test.ts")).toBe('npm test -- "a.test.ts"');
    // The regex escape `\(` is written `\\(` inside double quotes so sh passes `\(` on.
    expect(buildTestCommand("npx vitest run", "a.test.ts", "adds (1)")).toBe('npx vitest run "a.test.ts" -t "adds \\\\(1\\\\)"');
  });
});
