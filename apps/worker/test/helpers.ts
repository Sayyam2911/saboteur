import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as Q from "@saboteur/db";
import { createTestDb } from "@saboteur/db/testing";
import { DEFAULT_SETTINGS } from "@saboteur/shared";
import type { AiClient } from "../src/ai/client.ts";
import { StopRequested, type TargetContext } from "../src/engine/context.ts";
import { Recorder } from "../src/engine/recorder.ts";
import { LocalExecutor, type ExecResult, type Executor } from "../src/exec/executor.ts";
import { Git } from "../src/git/git.ts";

export const SRC = "export function canRefund(paid: number, amount: number) {\n  return amount > paid ? false : true;\n}\n";
export const SERVICE_PATH = "src/refund.service.ts";
export const WORKBENCH = "src/refund.service.saboteur.spec.ts";

export const GOOD_TEST = `import { expect, it } from "vitest";
import { canRefund } from "./refund.service";

it("allows a refund equal to the payment", () => {
  expect(canRefund(500, 500)).toBe(true);
});
`;

/** Real git, simulated test runs: a run "fails" when the source holds `>=` and the workbench has the boundary test. */
export class SimExecutor implements Executor {
  readonly real = new LocalExecutor();
  testCalls: string[] = [];
  /** Override to script exit codes; defaults to a faithful simulation. */
  script: ((cmd: string, src: string, workbench: string, call: number) => number) | null = null;
  /** More files whose content counts as part of "the tests" in `script` (e.g. a real spec file). */
  extraFiles: string[] = [];
  /** Answers `npx stryker run` by writing a report; set by tests that scan. */
  onStryker: (() => Promise<void>) | null = null;
  private readonly root: string;
  private readonly servicePath: string;
  private readonly workbenchPath: string;
  constructor(root: string, servicePath = SERVICE_PATH, workbenchPath = WORKBENCH) {
    this.root = root;
    this.servicePath = servicePath;
    this.workbenchPath = workbenchPath;
  }
  async exec(command: string, options?: Parameters<Executor["exec"]>[1]): Promise<ExecResult> {
    if (command.startsWith("git ")) return this.real.exec(command, options);
    if (command.startsWith("npm install")) return { code: 0, stdout: "", stderr: "", timedOut: false };
    if (command.startsWith("npx stryker")) {
      await this.onStryker?.();
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    this.testCalls.push(command);
    const src = await readFile(join(this.root, this.servicePath), "utf8");
    let workbench = "";
    try {
      workbench = await readFile(join(this.root, this.workbenchPath), "utf8");
    } catch {
      // none yet
    }
    for (const rel of this.extraFiles) {
      try {
        workbench += `\n${await readFile(join(this.root, rel), "utf8")}`;
      } catch {
        // not written yet
      }
    }
    const code = this.script
      ? this.script(command, src, workbench, this.testCalls.length)
      : src.includes(">=") && workbench.includes("allows a refund equal")
        ? 1
        : 0;
    return { code, stdout: code === 0 ? "ok" : "FAIL expected true, received false", stderr: "", timedOut: false };
  }
}

export interface Fixture {
  ctx: TargetContext;
  exec: SimExecutor;
  root: string;
  jobId: string;
  serviceId: string;
  close(): Promise<void>;
}

/** A one-service project, a database with one pending job for the `>` mutant, and a context. */
export interface FixtureOptions {
  /** Seed one pending job for the `>` mutant of `src/refund.service.ts` (default true). */
  seedJob?: boolean;
  /** Extra project files, relative path to content; committed before the run starts. */
  files?: Record<string, string>;
  servicePath?: string;
  workbenchPath?: string;
  dependencies?: string[];
}

export async function makeFixture(ai: AiClient, opts: FixtureOptions = {}): Promise<Fixture> {
  const seedJob = opts.seedJob ?? true;
  const root = await mkdtemp(join(tmpdir(), "sab-engine-"));
  const put = async (rel: string, content: string) => {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  };
  await put("package.json", JSON.stringify({ name: "p", devDependencies: { vitest: "1" } }));
  if (seedJob) await put(SERVICE_PATH, SRC);
  for (const [rel, content] of Object.entries(opts.files ?? {})) await put(rel, content);
  const exec = new SimExecutor(root, opts.servicePath ?? SERVICE_PATH, opts.workbenchPath ?? WORKBENCH);
  await exec.real.exec("git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -q -m init", { cwd: root });

  const { db, close } = await createTestDb();
  const [user] = await db.insert(Q.schema.users).values({ githubId: 1, login: "s", accessToken: "x" }).returning();
  const [repo] = await db.insert(Q.schema.repositories).values({ userId: user!.id, owner: "o", name: "r" }).returning();
  const run = await Q.createRun(db, { repositoryId: repo!.id, trigger: "manual", status: "working" });
  const target = await Q.createTarget(db, { runId: run.id, kind: "main", status: "working" });
  const service = seedJob
    ? await Q.upsertService(db, { targetId: target.id, path: SERVICE_PATH, category: "service" })
    : null;
  if (service) await Q.updateService(db, service.id, { workbenchPath: WORKBENCH, testFilePath: null });
  const idx = SRC.indexOf(">");
  if (service) await Q.insertMutants(db, [
    {
      serviceId: service!.id,
      strykerId: "1",
      line: 2,
      column: idx - SRC.indexOf("\n") + 0,
      endLine: 2,
      endColumn: idx - SRC.indexOf("\n") + 1,
      mutator: "EqualityOperator",
      original: ">",
      replacement: ">=",
      statusBefore: "survived",
      fingerprint: "fp-1",
    },
  ]);
  const [mutant] = service ? await Q.listMutants(db, service.id) : [];
  const [job] = service
    ? await Q.insertJobs(db, [{ targetId: target.id, serviceId: service.id, mutantIds: [mutant!.id], queue: "survived" }])
    : [];

  const ctx: TargetContext = {
    db,
    recorder: new Recorder(db, run.id, null),
    ai,
    executor: exec,
    git: new Git(exec, root),
    root,
    runId: run.id,
    repositoryId: repo!.id,
    targetId: target.id,
    targetKind: "main",
    changedLines: null,
    settings: DEFAULT_SETTINGS,
    testCommand: "npm test",
    dependencies: new Set(opts.dependencies ?? ["vitest"]),
    shouldStop: () => false,
    sleep: async () => {},
    aiTimeoutSec: 60,
    testTimeoutMs: 30_000,
    scanConcurrency: 2,
    bugPlanter: "stryker",
  };
  return { ctx, exec, root, jobId: job?.id ?? "", serviceId: service?.id ?? "", close };
}

export { StopRequested };
