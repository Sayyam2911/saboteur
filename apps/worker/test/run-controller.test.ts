import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { omegaDurableTaskStepIdempotencyKey } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { createTestDb } from "@saboteur/db/testing";
import { byCodeUnit } from "@saboteur/shared";
import { AiInfraError, type AiClient, type AiRequest, type AiResult } from "../src/ai/client.ts";
import { FixtureAi, type Fixture as AiFixture } from "../src/ai/fake.ts";
import { LocalEnvironment, type Checkout, type CheckoutSpec, type RunEnvironment } from "../src/env/environment.ts";
import { LocalExecutor } from "../src/exec/executor.ts";
import type { GitHub, PullInfo } from "../src/github/client.ts";
import type { StrykerReport } from "../src/mutants/stryker-report.ts";
import { PostgresDurableTaskJournalStore } from "../src/omega/journal-store.ts";
import { PR_COMMENT_MARKER, buildReport } from "../src/report/report.ts";
import { handleCommand, type CommandDeps } from "../src/run/commands.ts";
import { RunSignals, executeRun, phaseState, runPhase, type RunDeps } from "../src/run/controller.ts";
import type { SonarClient, SonarIssue } from "../src/sonar/client.ts";
import { GOOD_TEST, SERVICE_PATH, SRC, SimExecutor } from "./helpers.ts";

const SPEC = "src/refund.service.spec.ts";
const NAME = "allows a refund equal to the payment";
const WRITER: AiFixture = { role: "file_writer", output: { bugs: [{ bug: 1, result: "TEST", testName: NAME, explanation: "boundary" }] }, appendToWritable: GOOD_TEST };
const REPORTER: AiFixture = {
  role: "reporter",
  output: {
    headline: "Boundary checks were missing. This second sentence is cut.",
    patterns: ["Refund limits had no boundary test. Another sentence."],
    captions: [{ path: SERVICE_PATH, caption: "Added a boundary test." }, { path: "src/unknown.ts", caption: "ignored" }],
  },
};
const REVIEWER: AiFixture = { role: "pr_reviewer", output: { suspicions: [] } };

const REPORT: StrykerReport = {
  files: {
    [SERVICE_PATH]: {
      source: SRC,
      mutants: [
        {
          id: "1",
          mutatorName: "EqualityOperator",
          replacement: ">=",
          status: "Survived",
          location: { start: { line: 2, column: SRC.split("\n")[1]!.indexOf(">") + 1 }, end: { line: 2, column: SRC.split("\n")[1]!.indexOf(">") + 2 } },
        },
      ],
    },
  },
};

class CleanSonar implements SonarClient {
  async analyse(_r: string, files: string[]): Promise<Map<string, SonarIssue[]>> {
    return new Map(files.map((f) => [f, []]));
  }
  async gate() {
    return "OK";
  }
}

class FakeGitHub implements GitHub {
  pulls: { number: number; url: string; head: string; body: string }[] = [];
  comments = new Map<number, string>();
  open: PullInfo[] = [];
  mainSha = "";
  private next = 100;
  async getBranchSha() {
    return this.mainSha;
  }
  async listOpenPulls() {
    return this.open;
  }
  async findOpenPull(head: string) {
    return this.pulls.find((p) => p.head === head) ?? null;
  }
  async createPull(i: { head: string; body: string }) {
    const p = { number: ++this.next, url: `https://github.test/pull/${this.next}`, head: i.head, body: i.body };
    this.pulls.push(p);
    return p;
  }
  async getPullDiff() {
    return "";
  }
  async createComment(_n: number, body: string) {
    const id = ++this.next;
    this.comments.set(id, body);
    return id;
  }
  async updateComment(id: number, body: string) {
    this.comments.set(id, body);
  }
}

/** Real clones of a real (bare) remote, with the tests and StrykerJS simulated. */
class SimEnvironment implements RunEnvironment {
  private readonly local: LocalEnvironment;
  releases: string[] = [];
  releaseThrowsOnce = false;
  constructor(workRoot: string) {
    this.local = new LocalEnvironment(workRoot);
  }
  async open(spec: CheckoutSpec): Promise<Checkout> {
    const c = await this.local.open(spec);
    const exec = new SimExecutor(c.root);
    exec.extraFiles = [SPEC];
    exec.onStryker = async () => {
      const out = join(c.root, "reports/mutation/mutation.json");
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify(REPORT));
    };
    return { ...c, executor: exec };
  }
  async release(key: string) {
    if (this.releaseThrowsOnce) {
      this.releaseThrowsOnce = false;
      throw new Error("worker killed");
    }
    this.releases.push(key);
    await this.local.release(key);
  }
}

interface World {
  deps: RunDeps;
  remote: string;
  gh: FakeGitHub;
  env: SimEnvironment;
  logs: string;
  newRun(): Promise<string>;
  sh(cmd: string, cwd?: string): Promise<string>;
  close(): Promise<void>;
}
let world: World | null = null;
afterEach(async () => {
  await world?.close();
  world = null;
});

async function makeWorld(ai: AiClient): Promise<World> {
  const sh = new LocalExecutor();
  const run = async (cmd: string, cwd?: string) => {
    const r = await sh.exec(cmd, { cwd });
    if (r.code !== 0) throw new Error(`${cmd}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const remote = await mkdtemp(join(tmpdir(), "sab-remote-"));
  await run("git init -q --bare", remote);
  const seed = await mkdtemp(join(tmpdir(), "sab-seed-"));
  await run("git init -q -b main", seed);
  await mkdir(join(seed, "src"), { recursive: true });
  await writeFile(join(seed, "package.json"), JSON.stringify({ name: "p", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }));
  await writeFile(join(seed, SERVICE_PATH), SRC);
  await run('git add -A && git -c user.name=t -c user.email=t@t commit -q -m init', seed);
  await run(`git push -q "${remote}" HEAD:refs/heads/main`, seed);

  const { db, close } = await createTestDb();
  const [user] = await db.insert(Q.schema.users).values({ githubId: 1, login: "s", accessToken: "x" }).returning();
  const [repo] = await db.insert(Q.schema.repositories).values({ userId: user!.id, owner: "o", name: "r", defaultBranch: "main" }).returning();
  const gh = new FakeGitHub();
  gh.mainSha = await run("git rev-parse HEAD", seed);
  const env = new SimEnvironment(await mkdtemp(join(tmpdir(), "sab-work-")));
  const logs = await mkdtemp(join(tmpdir(), "sab-logs-"));
  const deps: RunDeps = {
    db,
    ai,
    sonar: new CleanSonar(),
    gh,
    env,
    journal: new PostgresDurableTaskJournalStore(db),
    repo: repo!,
    repoUrl: remote,
    gitEnv: async () => ({}),
    authorEmail: "1+s@users.noreply.github.com",
    now: () => new Date("2026-12-21T01:00:00Z"),
    sleep: async () => {},
    logsRoot: logs,
    reportBaseUrl: "https://saboteur.test",
    aiTimeoutSec: 60,
    testTimeoutMs: 30_000,
    scanConcurrency: 2,
    bugPlanter: "stryker",
    parallelFiles: 1,
    maxRunCost: null,
    signals: new RunSignals(),
  };
  return {
    deps,
    remote,
    gh,
    env,
    logs,
    sh: run,
    newRun: async () => (await Q.createRun(db, { repositoryId: repo!.id, trigger: "nightly" })).id,
    close,
  };
}

const events = async (w: World, runId: string) => (await Q.listEvents(w.deps.db, runId)).map((e) => e.type);

/** A `feature` branch whose commit changes line 2 of the service, and an open PR for it. */
async function openPr(w: World): Promise<PullInfo> {
  const dir = await mkdtemp(join(tmpdir(), "sab-author-"));
  await w.sh(`git clone -q -b main "${w.remote}" .`, dir);
  await w.sh("git checkout -q -b feature", dir);
  const file = join(dir, SERVICE_PATH);
  await writeFile(file, (await readFile(file, "utf8")).replace("false : true;", "false : true; // reviewed"));
  await w.sh('git -c user.name=a -c user.email=a@a commit -q -am "change"', dir);
  await w.sh(`git push -q "${w.remote}" feature`, dir);
  const pr: PullInfo = {
    number: 5, title: "Tweak refunds", body: "", url: "https://github.test/pull/5", headRef: "feature",
    headSha: await w.sh("git rev-parse HEAD", dir), headRepo: "o/r", baseRef: "main", baseSha: w.gh.mainSha, createdAt: "2026-12-20T00:00:00Z",
  };
  w.gh.open = [pr];
  return pr;
}

describe("executeRun", () => {
  it("runs a whole night on main: tests, branch, PR, report, log, and skips an unchanged main next night", async () => {
    const ai = new FixtureAi([WRITER, REPORTER]);
    const w = (world = await makeWorld(ai));
    const runId = await w.newRun();
    expect(await executeRun(w.deps, runId)).toBe("complete");

    const run = (await Q.getRun(w.deps.db, runId))!;
    expect(run.status).toBe("complete");
    expect(run.endedAt).not.toBeNull();
    const report = run.report as unknown as { headline: Record<string, number | null>; patterns: string[]; headlineCaption: string; captions: Record<string, string> };
    expect(report.headline).toMatchObject({ before: 0, after: 100, testsAddedMain: 1 });
    expect(report.headlineCaption).toBe("Boundary checks were missing.");
    expect(report.patterns).toEqual(["Refund limits had no boundary test."]);
    expect(report.captions).toEqual({ [SERVICE_PATH]: "Added a boundary test." });

    const files = await w.sh("git ls-tree -r --name-only saboteur/2026-12-21", w.remote);
    expect(files).toContain(SPEC);
    expect(files).not.toContain(".saboteur.");
    expect(w.gh.pulls).toHaveLength(1);
    expect(w.gh.pulls[0]?.body).toContain("Saboteur: stronger tests");
    expect(w.gh.pulls[0]?.body).toContain("[Full report](https://saboteur.test/runs/");
    expect((await Q.getRepository(w.deps.db, w.deps.repo.id))?.lastScannedMainSha).toBe(w.gh.mainSha);
    expect(w.env.releases).toHaveLength(1);
    const log = (await readFile(join(w.logs, runId, "run.log"), "utf8")).trimEnd().split("\n");
    expect(log[0]).toBe("# Saboteur run log: o/r");
    const lines = log.filter((l) => !l.startsWith("#"));
    for (const l of lines) expect(l).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \+05:30 {2}\S+ +\S/);
    const times = lines.map((l) => l.slice(0, 19));
    expect(times).toEqual([...times].sort(byCodeUnit));
    expect(lines[0]).toContain("Run started (nightly)");
    expect(lines.join("\n")).toContain("Started on main");
    expect(lines.join("\n")).toContain(`New test for ${SERVICE_PATH}: "${NAME}"`);
    expect(lines.at(-1)).toContain("Run finished (complete)");
    expect(lines.at(-1)).toContain("no commands from a person");
    // The raw file and the database hold the same events at the same times.
    const raw = (await readFile(join(w.logs, runId, "events.jsonl"), "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l) as { at: string; type: string });
    const saved = await Q.listEvents(w.deps.db, runId);
    const asides = ["ai.started", "run.progress"]; // only in the files
    expect(raw.filter((e) => !asides.includes(e.type)).map((e) => [e.at, e.type])).toEqual(saved.map((e) => [e.at.toISOString(), e.type]));
    expect(raw.filter((e) => e.type === "ai.started")).toHaveLength(2);
    expect(lines).toHaveLength(raw.length);

    // Next night: nothing changed on main, so no AI work and no new PR.
    const modelCalls = ai.calls.length;
    const second = await w.newRun();
    expect(await executeRun(w.deps, second)).toBe("complete");
    const [target] = await Q.listTargets(w.deps.db, second);
    expect([target?.status, target?.skipReason]).toEqual(["skipped", "no new commits on the default branch since the last run"]);
    expect(ai.calls.slice(modelCalls).map((c) => c.role)).toEqual(["reporter"]);
    expect(w.gh.pulls).toHaveLength(1);
  });

  it("works an open PR before main, pushes into it, keeps one comment, and skips it until it changes", async () => {
    const ai = new FixtureAi([WRITER, REVIEWER, REPORTER]);
    const w = (world = await makeWorld(ai));
    const pr = await openPr(w);
    const runId = await w.newRun();
    expect(await executeRun(w.deps, runId)).toBe("complete");

    const targets = await Q.listTargets(w.deps.db, runId);
    expect(targets.map((t) => [t.kind, t.status])).toEqual(expect.arrayContaining([["main", "pushed"], ["pr", "pushed"]]));
    const log = await w.sh("git log -1 --format=%an%n%s feature", w.remote);
    expect(log).toContain("Saboteur");
    expect(log).toContain("test: add 1 test for this PR [saboteur]");
    expect([...w.gh.comments.values()]).toHaveLength(1);
    const comment = [...w.gh.comments.values()][0]!;
    expect(comment.startsWith(PR_COMMENT_MARKER)).toBe(true);
    expect(comment).toContain("Added **1** tests");
    expect(ai.calls.map((c) => c.role)).toEqual(["file_writer", "pr_reviewer", "file_writer", "reporter"]);
    expect(ai.calls[1]?.writablePaths).toEqual([]);

    // The PR's head is now Saboteur's own commit; with no new commits from the author it is skipped.
    w.gh.open = [{ ...pr, headSha: await w.sh("git rev-parse feature", w.remote) }];
    const second = await w.newRun();
    await executeRun(w.deps, second);
    expect((await Q.listTargets(w.deps.db, second)).map((t) => t.kind)).toEqual(["main"]);
    expect(w.gh.comments.size).toBe(1);
    expect((await Q.listEvents(w.deps.db, second)).find((e) => e.type === "pulls.unchanged")?.payload).toEqual({ prs: [pr.number] });
  });

  it("looks at a pull request again when its tests could not run, and does not call the night complete", async () => {
    const w = (world = await makeWorld(new FixtureAi([REPORTER])));
    await openPr(w);
    const open = w.env.open.bind(w.env);
    w.env.open = async (input) => {
      const checkout = await open(input);
      (checkout.executor as SimExecutor).script = () => 1;
      return checkout;
    };
    const runId = await w.newRun();
    expect(await executeRun(w.deps, runId)).toBe("failed");
    const [comment] = await w.deps.db.select().from(Q.schema.prComments);
    expect(comment?.lastRunHeadSha).toBe("");
  });

  it("runs its earlier tests again on a changed PR only after the dependencies are installed", async () => {
    const ai = new FixtureAi([WRITER, REVIEWER, REPORTER]);
    const w = (world = await makeWorld(ai));
    const pr = await openPr(w);
    await executeRun(w.deps, await w.newRun());

    const author = await mkdtemp(join(tmpdir(), "sab-author-"));
    await w.sh(`git clone -q -b feature "${w.remote}" .`, author);
    await writeFile(join(author, "NOTES.md"), "more\n");
    await w.sh('git add -A && git -c user.name=a -c user.email=a@a commit -q -m "more" && git push -q origin feature', author);
    w.gh.open = [{ ...pr, headSha: await w.sh("git rev-parse HEAD", author) }];
    const open = w.env.open.bind(w.env);
    w.env.open = async (spec) => {
      const checkout = await open(spec);
      const exec = checkout.executor.exec.bind(checkout.executor);
      let installed = false;
      checkout.executor.exec = async (command, options) => {
        if (command.startsWith("npm install")) installed = true;
        if (!installed && command.startsWith("npm test")) return { code: 1, stdout: "", stderr: "vitest: not found", timedOut: false };
        return exec(command, options);
      };
      return checkout;
    };
    const second = await w.newRun();
    await executeRun(w.deps, second);
    expect(await events(w, second)).not.toContain("recheck.failed");
    expect([...w.gh.comments.values()][0]).toContain("still passes");
  });

  it("starts main only when the pull requests are finished, reviews and comments included", async () => {
    const ai = new FixtureAi([WRITER, REVIEWER, REPORTER]);
    const w = (world = await makeWorld(ai));
    w.deps.parallelFiles = 2;
    await openPr(w);
    const runId = await w.newRun();
    expect(await executeRun(w.deps, runId)).toBe("complete");
    expect((await Q.listTargets(w.deps.db, runId)).map((t) => t.status)).toEqual(["pushed", "pushed"]);
    expect(ai.calls.map((c) => c.role)).toEqual(["file_writer", "pr_reviewer", "file_writer", "reporter"]);
    const types = await events(w, runId);
    expect(types.indexOf("comment.done")).toBeLessThan(types.lastIndexOf("target.started"));
  });

  it("resumes after a crash: finished work replays, nothing is pushed or opened twice", async () => {
    const ai = new FixtureAi([WRITER, REPORTER]);
    const w = (world = await makeWorld(ai));
    const runId = await w.newRun();
    w.env.releaseThrowsOnce = true; // the worker dies right after main's steps are journaled
    await expect(executeRun(w.deps, runId)).rejects.toThrow("worker killed");
    expect((await Q.getRun(w.deps.db, runId))?.status).toBe("working");
    const callsBefore = ai.calls.length;

    expect(await executeRun({ ...w.deps, signals: new RunSignals() }, runId)).toBe("complete");
    expect(ai.calls.slice(callsBefore).map((c) => c.role)).toEqual(["reporter"]);
    expect(w.gh.pulls).toHaveLength(1);
    expect(await w.sh("git rev-list --count saboteur/2026-12-21", w.remote)).toBe("2"); // the seed + one commit
    const types = await events(w, runId);
    expect(types).toContain("worker.resumed");
    expect(types.filter((t) => t === "run.started")).toHaveLength(1);
    const log = await readFile(join(w.logs, runId, "run.log"), "utf8");
    expect(log.match(/^# Saboteur run log/gm)).toHaveLength(1); // the same file goes on
    expect(log).toMatch(/Picked up again from the last saved step, \d+s after the last entry: 1 new test accepted, 1 of 1 missed bug settled/);
    expect(log).toContain("picked up again 1 time");
    expect((await Q.getRun(w.deps.db, runId))?.status).toBe("complete");
  });

  it("stays open until its report is saved, so a kill during the Reporter's session loses nothing", async () => {
    const inner = new FixtureAi([WRITER, REPORTER]);
    let reported = () => {};
    const reporting = new Promise<void>((resolve) => (reported = resolve));
    const ai: AiClient = {
      run: async (r) => {
        if (r.role !== "reporter") return inner.run(r);
        reported();
        return new Promise<AiResult>(() => {}); // the process dies in the middle of this session
      },
    };
    const w = (world = await makeWorld(ai));
    const runId = await w.newRun();
    void executeRun({ ...w.deps, quietMs: 40 }, runId);
    await reporting;
    expect((await Q.findUnfinishedRun(w.deps.db, w.deps.repo.id))?.id).toBe(runId);
    const logFile = join(w.logs, runId, "run.log");
    await expect.poll(async () => readFile(logFile, "utf8")).toMatch(/Still working after .*1 AI session running \(reporter\)/);

    expect(await executeRun({ ...w.deps, ai: inner, signals: new RunSignals() }, runId)).toBe("complete");
    const run = (await Q.getRun(w.deps.db, runId))!;
    expect(run.report).toMatchObject({ status: "complete", headlineCaption: "Boundary checks were missing." });
    expect((await events(w, runId)).filter((t) => t === "run.finished")).toHaveLength(1);
    expect(w.gh.pulls).toHaveLength(1);
  });

  it("starts a new epoch when a target's work fails, and carries on from the database", async () => {
    let failures = 1;
    const inner = new FixtureAi([WRITER, REPORTER]);
    const ai: AiClient = {
      run: async (r: AiRequest): Promise<AiResult> => {
        if (r.role === "file_writer" && failures-- > 0) throw new AiInfraError("no model key configured", false);
        return inner.run(r);
      },
    };
    const w = (world = await makeWorld(ai));
    const runId = await w.newRun();
    expect(await executeRun(w.deps, runId)).toBe("complete");
    const types = await events(w, runId);
    expect(types).toContain("target.failed");
    expect(w.gh.pulls).toHaveLength(1);
    const [job] = await Q.listJobs(w.deps.db, (await Q.listTargets(w.deps.db, runId))[0]!.id);
    expect([job?.status, job?.triesUsed]).toEqual(["accepted", 1]); // the failed try was not counted
  });

  it("keeps going back to main while the night lasts, however often it failed", async () => {
    let failures = 5;
    const inner = new FixtureAi([WRITER, REPORTER]);
    const ai: AiClient = {
      run: async (r) => {
        if (r.role === "file_writer" && failures-- > 0) throw new AiInfraError("not now", false);
        return inner.run(r);
      },
    };
    const w = (world = await makeWorld(ai));
    const runId = await w.newRun();
    expect(await executeRun(w.deps, runId)).toBe("complete");
    expect((await events(w, runId)).filter((t) => t === "target.failed")).toHaveLength(5);
    expect(w.gh.pulls).toHaveLength(1);
  });

  it("still opens main's pull request on the next try when the tests were pushed but the PR was refused", async () => {
    const w = (world = await makeWorld(new FixtureAi([WRITER, REPORTER])));
    let refusals = 4; // every retry of the first try
    const create = w.gh.createPull.bind(w.gh);
    w.gh.createPull = async (i) => {
      if (refusals-- > 0) throw new Error("422");
      return create(i);
    };
    const runId = await w.newRun();
    expect(await executeRun(w.deps, runId)).toBe("complete");
    expect(w.gh.pulls).toHaveLength(1);
    expect((await Q.listTargets(w.deps.db, runId))[0]?.prUrl).toBe(w.gh.pulls[0]?.url);
  });

  it("lets a failing main go once the night is over", async () => {
    const ai: AiClient = { run: async () => Promise.reject(new AiInfraError("no key", false)) };
    const w = (world = await makeWorld(ai));
    let clock = w.deps.now().getTime();
    w.deps.now = () => new Date(clock);
    w.deps.sleep = async () => void (clock += 4 * 3600_000);
    const runId = await w.newRun();
    expect(await executeRun(w.deps, runId)).not.toBe("complete");
    expect((await Q.getRun(w.deps.db, runId))?.endedAt).not.toBeNull();
  });

  it("gives up on a pull request that keeps failing, without failing the other work", async () => {
    const ai: AiClient = { run: async () => Promise.reject(new AiInfraError("no key", false)) };
    const w = (world = await makeWorld(ai));
    await openPr(w);
    await Q.setLastScannedMainSha(w.deps.db, w.deps.repo.id, w.gh.mainSha);
    w.deps.repo = (await Q.getRepository(w.deps.db, w.deps.repo.id))!;
    const runId = await w.newRun();
    expect(await executeRun(w.deps, runId)).toBe("failed");
    const target = (await Q.listTargets(w.deps.db, runId)).find((t) => t.kind === "pr");
    expect(target?.status).toBe("skipped");
    expect(target?.skipReason).toContain("error:");
    expect((await events(w, runId)).filter((t) => t === "target.failed")).toHaveLength(3);
    expect(w.env.releases).toHaveLength(2); // no checkout or container outlives the run
  });

  it("ends as stopped, doing no new work, when a stop was requested", async () => {
    const ai = new FixtureAi([REPORTER]);
    const w = (world = await makeWorld(ai));
    const runId = await w.newRun();
    await Q.updateRun(w.deps.db, runId, { stopRequested: true });
    expect(await executeRun(w.deps, runId)).toBe("stopped");
    expect(ai.calls.map((c) => c.role)).toEqual(["reporter"]);
    expect((await Q.listTargets(w.deps.db, runId))[0]?.skipReason).toContain("not reached");
  });

  it("goes to wrap-up and ends partial when the time limit is near", async () => {
    const ai = new FixtureAi([REPORTER]);
    const w = (world = await makeWorld(ai));
    const runId = await w.newRun();
    // 9h45m into a 10h limit: inside the 30-minute wrap-up window.
    w.deps.now = () => new Date(Date.now() + 0);
    await Q.updateRun(w.deps.db, runId, { startedAt: new Date(Date.now() - (9 * 60 + 45) * 60_000), deadlineAt: new Date(Date.now() + 15 * 60_000) });
    expect(await executeRun(w.deps, runId)).toBe("partial");
    expect(ai.calls.map((c) => c.role)).toEqual(["reporter"]);
  });
});

function commandDeps(w: World, stops: string[] = []): CommandDeps {
  const d = w.deps;
  return {
    db: d.db, gh: d.gh, env: d.env, repo: d.repo, repoUrl: d.repoUrl, gitEnv: d.gitEnv, authorEmail: d.authorEmail,
    now: d.now, reportBaseUrl: d.reportBaseUrl, testTimeoutMs: d.testTimeoutMs, stopActiveRun: (id) => void stops.push(id),
  };
}
const cmd = (type: string, payload: Record<string, string> = {}) => ({ id: "c1", type, payload });
const branchFiles = (w: World, branch: string) => w.sh(`git ls-tree -r --name-only ${branch}`, w.remote);

describe("commands", () => {
  it("starts a run only when none is going, and stops the one that is", async () => {
    const w = (world = await makeWorld(new FixtureAi([])));
    const stops: string[] = [];
    const deps = commandDeps(w, stops);
    const { startRun } = await handleCommand(deps, cmd("run_now"));
    expect((await Q.getRun(w.deps.db, startRun!))?.trigger).toBe("manual");
    await expect(handleCommand(deps, cmd("run_now"))).rejects.toThrow("already going");
    await handleCommand(deps, cmd("stop_run"));
    expect((await Q.getRun(w.deps.db, startRun!))?.stopRequested).toBe(true);
    expect(stops).toEqual([startRun]);
    await Q.updateRun(w.deps.db, startRun!, { status: "stopped" });
    await expect(handleCommand(deps, cmd("stop_run"))).rejects.toThrow("no run is going");
    await expect(handleCommand(deps, cmd("nope"))).rejects.toThrow("unknown command");
  });

  it("marks a bug as fine: dismissed now, and its mutant is remembered for later nights", async () => {
    const w = (world = await makeWorld(new FixtureAi([WRITER, REPORTER])));
    const runId = await w.newRun();
    await executeRun(w.deps, runId);
    const [target] = await Q.listTargets(w.deps.db, runId);
    const [job] = await Q.listJobs(w.deps.db, target!.id);
    const analysis = await Q.insertAnalysis(w.deps.db, { runId, jobId: job!.id, source: "engine", verdict: "likely_bug", summary: "s", intentQuestion: "q?", reasoning: "r" });
    await handleCommand(commandDeps(w), cmd("mark_bug_fine", { analysisId: analysis.id }));
    expect((await Q.listAnalyses(w.deps.db, runId))[0]?.dismissed).toBe(true);
    const [m] = await Q.getMutantsByIds(w.deps.db, job!.mutantIds);
    expect((await Q.listVerdictFingerprints(w.deps.db, w.deps.repo.id)).has(m!.fingerprint!)).toBe(true);
    await expect(handleCommand(commandDeps(w), cmd("mark_bug_fine"))).rejects.toThrow("analysisId");

    // A command for another repository's item is refused, whatever ids it carries.
    const [user] = await w.deps.db.select().from(Q.schema.users);
    const [other] = await w.deps.db.insert(Q.schema.repositories).values({ userId: user!.id, owner: "someone", name: "else" }).returning();
    const foreign = { ...commandDeps(w), repo: other! };
    await expect(handleCommand(foreign, cmd("mark_bug_fine", { analysisId: analysis.id }))).rejects.toThrow("another repository");
    await expect(handleCommand(foreign, cmd("mark_bug_fine", { jobId: job!.id }))).rejects.toThrow("another repository");
  });

  it("drops a merged test from its branch with a new commit", async () => {
    const w = (world = await makeWorld(new FixtureAi([WRITER, REPORTER])));
    const runId = await w.newRun();
    await executeRun(w.deps, runId);
    const [test] = await Q.listTests(w.deps.db, { states: ["merged"] });
    await handleCommand(commandDeps(w), cmd("drop_test", { testId: test!.id }));
    const spec = await w.sh(`git show saboteur/2026-12-21:${SPEC}`, w.remote);
    expect(spec).not.toContain(NAME);
    expect(await w.sh("git log -1 --format=%s saboteur/2026-12-21", w.remote)).toBe(`test: drop "${NAME}" [saboteur]`);
    expect((await Q.getTest(w.deps.db, test!.id))?.state).toBe("dropped");
    await expect(handleCommand(commandDeps(w), cmd("drop_test", { testId: test!.id }))).rejects.toThrow("not merged");
  });

  it("opens a PR holding the tests that could not be merged, once", async () => {
    const w = (world = await makeWorld(new FixtureAi([WRITER, REPORTER])));
    const runId = await w.newRun();
    await executeRun(w.deps, runId);
    const [test] = await Q.listTests(w.deps.db, { states: ["merged"] });
    await Q.updateTest(w.deps.db, test!.id, { state: "unmerged", mergedInto: null });
    await handleCommand(commandDeps(w), cmd("create_pr_from_unmerged"));
    expect(await branchFiles(w, "saboteur/unmerged-2026-12-21")).toContain("src/refund.service.unmerged1.spec.ts");
    expect(w.gh.pulls.map((p) => p.head)).toContain("saboteur/unmerged-2026-12-21");
    await expect(handleCommand(commandDeps(w), cmd("create_pr_from_unmerged"))).rejects.toThrow("no unmerged tests");
  });

  it("retries a push that failed, from the patch kept in the database", async () => {
    const w = (world = await makeWorld(new FixtureAi([WRITER, REPORTER])));
    // A remote that refuses every push, like a GitHub outage.
    await writeFile(join(w.remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const runId = await w.newRun();
    await executeRun(w.deps, runId);
    const [target] = await Q.listTargets(w.deps.db, runId);
    expect(target?.pendingPatch).toContain("Subject: [PATCH] test: strengthen 1 service");
    expect(w.gh.pulls).toHaveLength(0);
    expect((await buildReport(w.deps.db, runId)).attention.pushFailed).toEqual([expect.objectContaining({ targetId: target!.id })]);

    await rm(join(w.remote, "hooks", "pre-receive"));
    await handleCommand(commandDeps(w), cmd("retry_push", { targetId: target!.id }));
    const after = (await Q.getTarget(w.deps.db, target!.id))!;
    expect([after.status, after.pendingPatch]).toEqual(["pushed", null]);
    expect(await branchFiles(w, "saboteur/2026-12-21")).toContain(SPEC);
    expect(w.gh.pulls).toHaveLength(1);
    expect(after.prUrl).toBe(w.gh.pulls[0]?.url);
    await expect(handleCommand(commandDeps(w), cmd("retry_push", { targetId: target!.id }))).rejects.toThrow("no failed push");
  });
});

describe("phases", () => {
  it("takes over a step a dead worker left started, instead of waiting out its lease", async () => {
    const w = (world = await makeWorld(new FixtureAi([])));
    const { journal } = w.deps;
    const taskId = "run-x";
    const step = (ran: string[]) => ({
      stepId: "work",
      stepKind: "activity" as const,
      input: { n: 1 },
      handler: async () => {
        ran.push("ran");
        return { result: { ok: true } };
      },
    });
    // What the journal holds after a kill in the middle of the step.
    const key = omegaDurableTaskStepIdempotencyKey({ taskId, epochId: "phase#1", stepId: "work" });
    await journal.save({ taskId, epochId: "phase#1", stepId: "work", idempotencyKey: key, stepKind: "activity", status: "started", input: { n: 1 }, metadata: { sequence: 1 } });
    expect(await phaseState(journal, taskId, "phase")).toEqual({ attempt: 1, takeOver: ["work"] });

    const ran: string[] = [];
    const first = await runPhase(w.deps, taskId, "phase", [step(ran)]);
    expect(first.receipt.status).toBe("succeeded");
    expect(ran).toEqual(["ran"]);
    // Running it again replays: the handler is not called a second time.
    const again = await runPhase(w.deps, taskId, "phase", [step(ran)]);
    expect(again.receipt.steps[0]?.replayed).toBe(true);
    expect(ran).toEqual(["ran"]);
  });

  it("moves to a new attempt after a failure", async () => {
    const w = (world = await makeWorld(new FixtureAi([])));
    const bad = { stepId: "work", stepKind: "activity" as const, handler: async (): Promise<{ result: null }> => Promise.reject(new Error("boom")) };
    const a = await runPhase(w.deps, "t", "p", [bad]);
    expect([a.attempt, a.receipt.status]).toEqual([1, "failed"]);
    expect((await phaseState(w.deps.journal, "t", "p")).attempt).toBe(2);
    const b = await runPhase(w.deps, "t", "p", [{ ...bad, handler: async () => ({ result: null }) }]);
    expect([b.attempt, b.receipt.status]).toEqual([2, "succeeded"]);
  });
});

