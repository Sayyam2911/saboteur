import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { FixtureAi } from "../src/ai/fake.ts";
import { buildCommitMessage, publishTarget, upsertSummaryComment, type PublishInput } from "../src/engine/publish.ts";
import { fixedToken } from "../src/github/sign-in.ts";
import { GitHubRest, type GitHub, type PullInfo } from "../src/github/client.ts";
import { GOOD_TEST, makeFixture, type Fixture } from "./helpers.ts";

const SPEC = "src/refund.service.spec.ts";

class FakeGitHub implements GitHub {
  pulls: { number: number; url: string; head: string; title: string }[] = [];
  comments = new Map<number, string>();
  private next = 100;
  async getBranchSha() {
    return "main-sha";
  }
  async listOpenPulls(): Promise<PullInfo[]> {
    return [];
  }
  async findOpenPull(head: string) {
    return this.pulls.find((p) => p.head === head) ?? null;
  }
  async createPull(i: { title: string; head: string; base: string; body: string }) {
    const p = { number: ++this.next, url: `https://github.test/pull/${this.next}`, head: i.head, title: i.title };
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

let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});

/** A bare repository standing in for GitHub, seeded with the fixture's first commit. */
async function setup() {
  const f = (fx = await makeFixture(new FixtureAi([])));
  const remote = await mkdtemp(join(tmpdir(), "sab-remote-"));
  await f.exec.real.exec("git init -q --bare", { cwd: remote });
  const startSha = await f.ctx.git.head();
  await f.ctx.git.run(`push "${remote}" HEAD:refs/heads/main`);
  await f.ctx.git.run(`push "${remote}" HEAD:refs/heads/feature`);
  // The merge step has renamed a workbench into the spec file and staged it.
  await writeFile(join(f.root, SPEC), GOOD_TEST);
  await f.ctx.git.add([SPEC]);
  const [mutant] = await Q.listMutants(f.ctx.db, f.serviceId);
  await Q.insertTest(f.ctx.db, {
    jobId: f.jobId,
    serviceId: f.serviceId,
    targetId: f.ctx.targetId,
    name: "allows a refund equal to the payment",
    code: "it()",
    state: "merged",
    mutantId: mutant!.id,
  });
  const input = (over: Partial<PublishInput> = {}): PublishInput => ({
    gh: new FakeGitHub(),
    remoteUrl: remote,
    gitEnv: async () => ({}),
    authorEmail: "123+sayyam@users.noreply.github.com",
    kind: "main",
    startSha,
    baseBranch: "main",
    date: "2026-12-21",
    prTitle: "Saboteur: stronger tests",
    prBody: "report",
    ...over,
  });
  return { f, remote, startSha, input };
}

const remoteLog = async (f: Fixture, remote: string, ref: string) =>
  (await f.exec.real.exec(`git log -1 --format=%an%n%ae%n%B ${ref}`, { cwd: remote })).stdout;

describe("publishTarget", () => {
  it("pushes one commit to saboteur/<date> and opens a PR, and is safe to run again", async () => {
    const { f, remote, input } = await setup();
    const gh = new FakeGitHub();
    const first = await publishTarget(f.ctx, input({ gh }));
    expect(first).toMatchObject({ status: "pushed", branch: "saboteur/2026-12-21", tests: 1, services: 1 });
    expect(first.prUrl).toContain("/pull/");
    const log = await remoteLog(f, remote, "saboteur/2026-12-21");
    expect(log).toContain("Saboteur\n123+sayyam@users.noreply.github.com");
    expect(log).toContain("test: strengthen 1 service (1 new test) [saboteur]");
    expect(log).toContain("src/refund.service.ts: allows a refund equal to the payment");
    expect(log).toContain("catches > to >= (line 2)");

    // A resume after a crash: same commit, same PR, nothing new.
    const again = await publishTarget(f.ctx, input({ gh }));
    expect(again.status).toBe("pushed");
    expect(again.commitSha).toBe(first.commitSha);
    expect(gh.pulls).toHaveLength(1);
    const [target] = await Q.listTargets(f.ctx.db, f.ctx.runId);
    expect(target?.prUrl).toBe(first.prUrl);
  });

  it("leaves an earlier pull request of the same day alone and takes the next branch name", async () => {
    const { f, remote, input } = await setup();
    // An earlier run today already pushed something else to today's branch.
    // The commit's id is read here, not through `$(...)`, which only works in sh; the tree is quoted
    // because `^` is an escape character in cmd.exe.
    const commit = await f.exec.real.exec('git -c user.name=t -c user.email=t@t commit-tree -m earlier "HEAD^{tree}"', { cwd: f.root });
    expect(commit.code).toBe(0);
    const pushed = await f.exec.real.exec(`git push -q "${remote}" ${commit.stdout.trim()}:refs/heads/saboteur/2026-12-21`, { cwd: f.root });
    expect(pushed.code).toBe(0);
    const gh = new FakeGitHub();
    const out = await publishTarget(f.ctx, input({ gh }));
    expect(out).toMatchObject({ status: "pushed", branch: "saboteur/2026-12-21-2" });
    expect(await remoteLog(f, remote, "saboteur/2026-12-21")).toContain("earlier");
    expect(await remoteLog(f, remote, "saboteur/2026-12-21-2")).toContain("test: strengthen 1 service");
    expect((await publishTarget(f.ctx, input({ gh }))).branch).toBe("saboteur/2026-12-21-2");
    expect((await Q.listTargets(f.ctx.db, f.ctx.runId))[0]?.branch).toBe("saboteur/2026-12-21-2");
  });

  it("does nothing when no test was merged", async () => {
    const { f, input } = await setup();
    const [t] = await Q.listTests(f.ctx.db, { targetId: f.ctx.targetId });
    await Q.updateTest(f.ctx.db, t!.id, { state: "unmerged" });
    expect((await publishTarget(f.ctx, input())).status).toBe("nothing");
  });

  it("keeps the finished commit as a patch when the push fails", async () => {
    const { f, input } = await setup();
    f.ctx.sleep = async () => {};
    const result = await publishTarget(f.ctx, input({ remoteUrl: join(tmpdir(), "no-such-remote-dir") }));
    expect(result.status).toBe("push_failed");
    const [target] = await Q.listTargets(f.ctx.db, f.ctx.runId);
    expect(target?.pendingPatch).toContain("Subject: [PATCH] test: strengthen 1 service");
  });

  it("rebases onto what the PR author pushed meanwhile, then pushes into the PR branch", async () => {
    const { f, remote, startSha, input } = await setup();
    // The author pushes an unrelated file to the PR branch while Saboteur works.
    const other = await mkdtemp(join(tmpdir(), "sab-author-"));
    await f.exec.real.exec(`git clone -q "${remote}" .`, { cwd: other });
    await f.exec.real.exec("git checkout -q feature", { cwd: other });
    await writeFile(join(other, "NOTES.md"), "hi\n");
    await f.exec.real.exec("git add -A && git -c user.name=a -c user.email=a@a commit -q -m author && git push -q origin feature", { cwd: other });

    const result = await publishTarget(f.ctx, input({ kind: "pr", headBranch: "feature", startSha }));
    expect(result.status).toBe("pushed");
    const log = await remoteLog(f, remote, "feature");
    expect(log).toContain("test: add 1 test for this PR [saboteur]");
    const files = (await f.exec.real.exec("git ls-tree -r --name-only feature", { cwd: remote })).stdout;
    expect(files).toContain("NOTES.md");
    expect(files).toContain(SPEC);
  });

  it("reports a conflict, un-merges the tests and leaves the PR branch alone", async () => {
    const { f, remote, startSha, input } = await setup();
    const other = await mkdtemp(join(tmpdir(), "sab-author-"));
    await f.exec.real.exec(`git clone -q "${remote}" .`, { cwd: other });
    await f.exec.real.exec("git checkout -q feature", { cwd: other });
    await writeFile(join(other, SPEC), "// the author wrote this file too\n");
    await f.exec.real.exec("git add -A && git -c user.name=a -c user.email=a@a commit -q -m author && git push -q origin feature", { cwd: other });

    const before = (await f.exec.real.exec("git rev-parse feature", { cwd: remote })).stdout.trim();
    const result = await publishTarget(f.ctx, input({ kind: "pr", headBranch: "feature", startSha }));
    expect(result.status).toBe("conflict");
    expect((await f.exec.real.exec("git rev-parse feature", { cwd: remote })).stdout.trim()).toBe(before);
    expect((await Q.listTests(f.ctx.db, { targetId: f.ctx.targetId })).map((t) => t.state)).toEqual(["unmerged"]);
    expect((await f.ctx.git.head()).trim()).toBe(startSha);
  });
});

describe("summary comment", () => {
  it("creates the comment once and edits it afterwards", async () => {
    const { f } = await setup();
    const gh = new FakeGitHub();
    await upsertSummaryComment(f.ctx, gh, 7, "night 1", "sha1");
    await upsertSummaryComment(f.ctx, gh, 7, "night 2", "sha2");
    expect([...gh.comments.values()]).toEqual(["night 2"]);
    const row = await Q.getPrComment(f.ctx.db, f.ctx.repositoryId, 7);
    expect([row?.body, row?.lastRunHeadSha]).toEqual(["night 2", "sha2"]);
  });
});

describe("commit message", () => {
  it("names services and tests for main and PRs", () => {
    const d = [{ test: { name: "t" }, service: "a.ts", bug: "x" }];
    expect(buildCommitMessage("main", d).split("\n")[0]).toBe("test: strengthen 1 service (1 new test) [saboteur]");
    expect(buildCommitMessage("pr", d).split("\n")[0]).toBe("test: add 1 test for this PR [saboteur]");
  });
});

describe("GitHubRest", () => {
  it("waits for Retry-After on a rate limit and then succeeds", async () => {
    const waits: number[] = [];
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      if (calls === 1) return new Response("", { status: 429, headers: { "retry-after": "7" } });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;
    const gh = new GitHubRest({ owner: "o", repo: "r", signIn: fixedToken("t"), fetchFn, sleep: async (ms) => void waits.push(ms) });
    expect(await gh.listOpenPulls()).toEqual([]);
    expect(waits).toEqual([7000]);
  });

  it("does not retry a plain 404", async () => {
    const fetchFn = (async () => new Response("nope", { status: 404 })) as typeof fetch;
    const gh = new GitHubRest({ owner: "o", repo: "r", signIn: fixedToken("t"), fetchFn, sleep: async () => {} });
    await expect(gh.findOpenPull("x")).rejects.toThrow("404");
  });
});

