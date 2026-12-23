import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import type { AiClient, AiRequest, AiResult } from "../src/ai/client.ts";
import { formatLikeProject } from "../src/engine/format.ts";
import { mergeTarget } from "../src/engine/merge.ts";
import { GOOD_TEST, WORKBENCH, makeFixture, type Fixture } from "./helpers.ts";

const SPEC = "src/refund.service.spec.ts";
const EXISTING = `import { expect, it } from "vitest";
import { canRefund } from "./refund.service";

it("rejects a refund above the payment", () => {
  expect(canRefund(500, 600)).toBe(false);
});
`;
const NEW_IT = `
it("allows a refund equal to the payment", () => {
  expect(canRefund(500, 500)).toBe(true);
});
`;
const MERGER_OUT = { merged: ["allows a refund equal to the payment"], targetFile: SPEC, notes: "" };

let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});

const exists = (p: string) => access(p).then(() => true, () => false);

/** Accept one test in the database and put the workbench on disk, as a finished night would have. */
async function withAcceptedTest(f: Fixture) {
  const [mutant] = await Q.listMutants(f.ctx.db, f.serviceId);
  await writeFile(join(f.root, WORKBENCH), GOOD_TEST);
  await Q.insertTest(f.ctx.db, {
    jobId: f.jobId,
    serviceId: f.serviceId,
    targetId: f.ctx.targetId,
    name: "allows a refund equal to the payment",
    code: "it(...)",
    snapshot: GOOD_TEST,
    mutantId: mutant!.id,
  });
  f.exec.extraFiles = [SPEC];
}

const states = async (f: Fixture) => (await Q.listTests(f.ctx.db, { serviceId: f.serviceId })).map((t) => t.state);

describe("mergeTarget", () => {
  it("renames the workbench when the service has no test file", async () => {
    const ai: AiClient = { run: async () => Promise.reject(new Error("the merger must not be called")) };
    const f = (fx = await makeFixture(ai));
    await withAcceptedTest(f);
    const out = await mergeTarget(f.ctx);
    expect(out).toEqual([expect.objectContaining({ file: SPEC, merged: ["allows a refund equal to the payment"], unmerged: [] })]);
    expect(await readFile(join(f.root, SPEC), "utf8")).toBe(GOOD_TEST);
    expect(await exists(join(f.root, WORKBENCH))).toBe(false);
    expect(await states(f)).toEqual(["merged"]);
    expect((await f.ctx.git.run("diff --cached --name-only")).trim()).toBe(SPEC);
  });

  /** Stands in for the project's Prettier: `edit` is what it makes of the test file. */
  async function withPrettier(f: Fixture, edit: (text: string) => string) {
    await writeFile(join(f.root, "package.json"), JSON.stringify({ devDependencies: { prettier: "^3.0.0" } }));
    const exec = f.exec.exec.bind(f.exec);
    f.exec.exec = async (command, options) => {
      if (!command.startsWith("npx --no-install prettier --write")) return exec(command, options);
      await writeFile(join(f.root, SPEC), edit(await readFile(join(f.root, SPEC), "utf8")));
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    };
  }

  it("lays the new test file out with the project's Prettier", async () => {
    const f = (fx = await makeFixture({ run: async () => Promise.reject(new Error("not called")) }));
    await withAcceptedTest(f);
    await withPrettier(f, (text) => text.replaceAll("  expect", "    expect"));
    const [out] = await mergeTarget(f.ctx);
    expect(out?.unmerged).toEqual([]);
    expect(await readFile(join(f.root, SPEC), "utf8")).toContain("\n    expect(");
  });

  it("undoes a layout that changes one of the author's tests", async () => {
    const f = (fx = await makeFixture({ run: async () => Promise.reject(new Error("not called")) }));
    await writeFile(join(f.root, SPEC), EXISTING + NEW_IT);
    await withPrettier(f, (text) => text.replaceAll("  expect", "    expect"));
    await formatLikeProject(f.ctx, SPEC, EXISTING);
    expect(await readFile(join(f.root, SPEC), "utf8")).toBe(EXISTING + NEW_IT);
  });

  it("has the merger add to an existing test file and checks the result", async () => {
    let calls = 0;
    const ai: AiClient = {
      run: async (req: AiRequest): Promise<AiResult> => {
        calls++;
        const file = join(req.cwd, SPEC);
        await writeFile(file, (await readFile(file, "utf8")) + NEW_IT);
        return { output: MERGER_OUT };
      },
    };
    const f = (fx = await makeFixture(ai, { files: { [SPEC]: EXISTING } }));
    await f.exec.real.exec("git add -A && git -c user.name=t -c user.email=t@t commit -q -m spec", { cwd: f.root });
    await Q.updateService(f.ctx.db, f.serviceId, { testFilePath: SPEC });
    await withAcceptedTest(f);
    const out = await mergeTarget(f.ctx);
    expect(calls).toBe(1);
    expect(out[0]?.merged).toEqual(["allows a refund equal to the payment"]);
    const spec = await readFile(join(f.root, SPEC), "utf8");
    expect(spec).toContain("rejects a refund above the payment");
    expect(spec).toContain("allows a refund equal");
    expect(await states(f)).toEqual(["merged"]);
    expect(await exists(join(f.root, WORKBENCH))).toBe(false);
  });

  it("restores the real file and leaves the tests unmerged when the merger damages existing tests", async () => {
    let calls = 0;
    const ai: AiClient = {
      run: async (req: AiRequest): Promise<AiResult> => {
        calls++;
        // Weakens the author's test and drops the new one.
        await writeFile(join(req.cwd, SPEC), EXISTING.replace("toBe(false)", "toBe(true)"));
        return { output: MERGER_OUT };
      },
    };
    const f = (fx = await makeFixture(ai, { files: { [SPEC]: EXISTING } }));
    await f.exec.real.exec("git add -A && git -c user.name=t -c user.email=t@t commit -q -m spec", { cwd: f.root });
    await Q.updateService(f.ctx.db, f.serviceId, { testFilePath: SPEC });
    await withAcceptedTest(f);
    const out = await mergeTarget(f.ctx);
    expect(calls).toBe(3);
    expect(out[0]?.unmerged).toEqual(["allows a refund equal to the payment"]);
    expect(out[0]?.reason).toContain("existing test");
    expect((await readFile(join(f.root, SPEC), "utf8")).replace(/\r\n/g, "\n")).toBe(EXISTING);
    expect(await states(f)).toEqual(["unmerged"]);
    expect(await exists(join(f.root, WORKBENCH))).toBe(false);
  });

  it("retries when the merger touches another file, giving it the reason", async () => {
    const packs: string[] = [];
    const ai: AiClient = {
      run: async (req: AiRequest): Promise<AiResult> => {
        packs.push(req.pack);
        const file = join(req.cwd, SPEC);
        await writeFile(file, (await readFile(file, "utf8")) + NEW_IT);
        if (packs.length === 1) await writeFile(join(req.cwd, "src/other.ts"), "export const y = 1;\n");
        return { output: MERGER_OUT };
      },
    };
    const f = (fx = await makeFixture(ai, { files: { [SPEC]: EXISTING } }));
    await f.exec.real.exec("git add -A && git -c user.name=t -c user.email=t@t commit -q -m spec", { cwd: f.root });
    await Q.updateService(f.ctx.db, f.serviceId, { testFilePath: SPEC });
    await withAcceptedTest(f);
    const out = await mergeTarget(f.ctx);
    expect(packs).toHaveLength(2);
    expect(packs[1]).toContain("Changed files other than");
    expect(out[0]?.merged).toHaveLength(1);
    expect(await exists(join(f.root, "src/other.ts"))).toBe(false);
  });
});
