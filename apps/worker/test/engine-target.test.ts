import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { FixtureAi } from "../src/ai/fake.ts";
import { runTarget, type TargetOptions } from "../src/engine/target.ts";
import type { GitHub, PullInfo } from "../src/github/client.ts";
import type { StrykerReport } from "../src/mutants/stryker-report.ts";
import { NoSonar, type SonarClient, type SonarIssue } from "../src/sonar/client.ts";
import { GOOD_TEST, SERVICE_PATH, SRC, makeFixture, type Fixture } from "./helpers.ts";

const SPEC = "src/refund.service.spec.ts";
const NAME = "allows a refund equal to the payment";
const GOOD = { result: "TEST", testName: NAME, explanation: "boundary" } as const;

const ruleLoc = (() => {
  const line = 2;
  const column = SRC.split("\n")[1]!.indexOf(">") + 1;
  return { start: { line, column }, end: { line, column: column + 1 } };
})();
const REPORT: StrykerReport = {
  files: {
    [SERVICE_PATH]: {
      source: SRC,
      mutants: [{ id: "1", mutatorName: "EqualityOperator", replacement: ">=", status: "Survived", location: ruleLoc }],
    },
  },
};

class FakeGitHub implements GitHub {
  pulls: { number: number; url: string; head: string }[] = [];
  async getBranchSha() {
    return "main-sha";
  }
  async listOpenPulls(): Promise<PullInfo[]> {
    return [];
  }
  async findOpenPull(head: string) {
    return this.pulls.find((p) => p.head === head) ?? null;
  }
  async createPull(i: { head: string }) {
    const p = { number: 1, url: "https://github.test/pull/1", head: i.head };
    this.pulls.push(p);
    return p;
  }
  async getPullDiff() {
    return "";
  }
  async createComment() {
    return 1;
  }
  async updateComment() {}
}

class CleanSonar implements SonarClient {
  async analyse(_root: string, files: string[]): Promise<Map<string, SonarIssue[]>> {
    return new Map(files.map((f) => [f, []]));
  }
  async gate() {
    return "OK";
  }
}

/** Flags the `expect` line of the real test file (not the workbench), as if SonarQube disliked a merged test. */
class SpecFlagSonar implements SonarClient {
  async analyse(_root: string, files: string[]): Promise<Map<string, SonarIssue[]>> {
    return new Map(
      files.map((f) => [f, f === SPEC ? [{ line: 5, rule: "typescript:S2699", severity: "MAJOR", message: "weak" }] : []]),
    );
  }
  async gate() {
    return "OK";
  }
}

let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});

async function setup(ai: FixtureAi, sonar: SonarClient = new CleanSonar()) {
  const f = (fx = await makeFixture(ai, { seedJob: false, files: { [SERVICE_PATH]: SRC } }));
  f.exec.onStryker = async () => {
    const out = join(f.root, "reports/mutation/mutation.json");
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(REPORT));
  };
  f.exec.extraFiles = [SPEC];
  const remote = await mkdtemp(join(tmpdir(), "sab-remote-"));
  await f.exec.real.exec("git init -q --bare", { cwd: remote });
  const startSha = await f.ctx.git.head();
  await f.ctx.git.run(`push "${remote}" HEAD:refs/heads/main`);
  const gh = new FakeGitHub();
  const options: TargetOptions = {
    sonar,
    publish: {
      gh,
      remoteUrl: remote,
      gitEnv: async () => ({}),
      authorEmail: "1+s@users.noreply.github.com",
      kind: "main",
      startSha,
      baseBranch: "main",
      date: "2026-12-21",
      prTitle: "Saboteur: stronger tests",
      prBody: "report",
    },
  };
  return { f, remote, gh, options };
}

const exists = (p: string) => access(p).then(() => true, () => false);

describe("runTarget", () => {
  it("takes main from scan to a pushed branch and an open PR", async () => {
    const ai = new FixtureAi([{ role: "file_writer", output: { bugs: [{ bug: 1, ...GOOD }] }, appendToWritable: GOOD_TEST }]);
    const { f, remote, gh, options } = await setup(ai);
    const out = await runTarget(f.ctx, options);
    expect(out.status).toBe("finished");
    if (out.status !== "finished") return;
    expect(out.complete).toBe(true);
    expect(out.publish).toMatchObject({ status: "pushed", branch: "saboteur/2026-12-21", tests: 1 });
    expect(out.finalSonar).toBe("checked");
    expect(gh.pulls).toHaveLength(1);

    const files = (await f.exec.real.exec("git ls-tree -r --name-only saboteur/2026-12-21", { cwd: remote })).stdout;
    expect(files).toContain(SPEC);
    expect(files).not.toContain(".saboteur.");
    expect(await exists(join(f.root, "src/refund.service.saboteur.spec.ts"))).toBe(false);

    const [target] = await Q.listTargets(f.ctx.db, f.ctx.runId);
    expect([target?.status, target?.prUrl]).toEqual(["pushed", "https://github.test/pull/1"]);
    const [service] = await Q.listServices(f.ctx.db, f.ctx.targetId);
    expect([service?.mutantsTotal, service?.caughtBefore, service?.caughtAfter]).toEqual([1, 0, 1]);
    const events = (await Q.listEvents(f.ctx.db, f.ctx.runId)).map((e) => e.type);
    expect(events).toEqual(expect.arrayContaining(["baseline.passed", "scan.done", "test.accepted", "merge.done", "push.done", "pr.opened", "target.done"]));
    expect(events.filter((e) => e === "merge.done")).toHaveLength(1);
  });

  it("pushes without SonarQube when it is unavailable, and records that", async () => {
    const ai = new FixtureAi([{ role: "file_writer", output: { bugs: [{ bug: 1, ...GOOD }] }, appendToWritable: GOOD_TEST }]);
    const { f, options } = await setup(ai, new NoSonar());
    const out = await runTarget(f.ctx, options);
    if (out.status !== "finished") throw new Error("expected a finished target");
    expect(out.finalSonar).toBe("unavailable");
    expect(out.publish.status).toBe("pushed");
    const events = (await Q.listEvents(f.ctx.db, f.ctx.runId)).map((e) => e.type);
    expect(events).toEqual(expect.arrayContaining(["sonar.unavailable", "sonar.final_skipped"]));
    const [service] = await Q.listServices(f.ctx.db, f.ctx.targetId);
    expect(service?.sonarStatus).toBe("pending");
  });

  it("stops at the baseline when the existing tests already fail", async () => {
    const ai = new FixtureAi([]);
    const { f, options } = await setup(ai);
    f.exec.script = () => 1;
    expect(await runTarget(f.ctx, options)).toMatchObject({ status: "baseline_failed" });
    expect(ai.calls).toHaveLength(0);
    const [target] = await Q.listTargets(f.ctx.db, f.ctx.runId);
    expect(target?.status).toBe("baseline_failed");
    expect((await Q.listEvents(f.ctx.db, f.ctx.runId)).map((e) => e.type)).toEqual(expect.arrayContaining(["baseline.retry", "baseline.failed"]));
    expect(target?.skipReason).toContain("fail");
  });

  it("goes to wrap-up when a stop is requested: nothing pushed, not complete", async () => {
    const ai = new FixtureAi([]);
    const { f, options } = await setup(ai);
    f.ctx.shouldStop = () => true;
    const out = await runTarget(f.ctx, options);
    expect(out).toMatchObject({ status: "finished", complete: false, publish: { status: "nothing" } });
    expect(ai.calls).toHaveLength(0);
    const events = (await Q.listEvents(f.ctx.db, f.ctx.runId)).map((e) => e.type);
    expect(events).toContain("target.wrapup");
  });

  it("leaves a merged test out of the commit when the final SonarQube check still flags it", async () => {
    const ai = new FixtureAi([{ role: "file_writer", output: { bugs: [{ bug: 1, ...GOOD }] }, appendToWritable: GOOD_TEST }]);
    const { f, remote, options } = await setup(ai, new SpecFlagSonar());
    const out = await runTarget(f.ctx, options);
    if (out.status !== "finished") throw new Error("expected a finished target");
    expect(out.merges[0]?.unmerged).toEqual([NAME]);
    expect(out.publish.status).toBe("nothing");
    expect(await exists(join(f.root, SPEC))).toBe(false);
    expect((await Q.listTests(f.ctx.db, { targetId: f.ctx.targetId })).map((t) => t.state)).toEqual(["unmerged"]);
    const branches = (await f.exec.real.exec("git branch --list", { cwd: remote })).stdout;
    expect(branches).not.toContain("saboteur/");
    expect(await readFile(join(f.root, SERVICE_PATH), "utf8")).toBe(SRC);
  });

  it("refuses to run a target that already finished", async () => {
    const { f, options } = await setup(new FixtureAi([]));
    await Q.updateTarget(f.ctx.db, f.ctx.targetId, { status: "pushed" });
    await expect(runTarget(f.ctx, options)).rejects.toThrow("already pushed");
  });
});
