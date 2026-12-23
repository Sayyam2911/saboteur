import * as Q from "@saboteur/db";
import { COMMIT_AUTHOR_NAME } from "@saboteur/shared";
import { shQuote } from "../exec/executor.ts";
import type { GitHub } from "../github/client.ts";
import type { Git, GitAuth } from "../git/git.ts";
import { describeBug } from "../mutants/realistic.ts";
import type { TargetContext } from "./context.ts";

type TestRow = Awaited<ReturnType<typeof Q.listTests>>[number];

export interface PublishInput {
  gh: GitHub;
  /** Where to push: `https://github.com/owner/name.git`, or a path in tests. Never contains a token. */
  remoteUrl: string;
  /** Auth environment for git (see `githubAuthEnv`). */
  gitEnv: GitAuth;
  /**
   * Git on the worker's own machine, used for fetch and push so the token never enters a run
   * container (N3). Defaults to the target's git, which is right when there is no container.
   */
  hostGit?: Git;
  /** `noreply` address the commits are authored with (docs/08-github.md). */
  authorEmail: string;
  kind: "main" | "pr";
  /** The commit the target was checked out at. */
  startSha: string;
  /** Main: the default branch. PR: the PR's base branch. */
  baseBranch: string;
  /** PR: the PR's head branch, which gets the commit. */
  headBranch?: string;
  /** yyyy-mm-dd, for main's `saboteur/<date>` branch. */
  date: string;
  prTitle: string;
  /** Text, or a function called when the PR is opened so it can read the night's final numbers. */
  prBody: string | (() => Promise<string>);
}

export type PublishStatus = "nothing" | "pushed" | "conflict" | "push_failed";

export interface PublishResult {
  status: PublishStatus;
  commitSha?: string;
  branch?: string;
  prUrl?: string;
  prNumber?: number;
  tests: number;
  services: number;
}

interface Described {
  test: TestRow;
  service: string;
  bug: string;
}

async function describeTests(ctx: TargetContext, tests: TestRow[]): Promise<Described[]> {
  const services = new Map((await Q.listServices(ctx.db, ctx.targetId)).map((s) => [s.id, s.path]));
  const out: Described[] = [];
  for (const t of tests) {
    const [m] = t.mutantId ? await Q.getMutantsByIds(ctx.db, [t.mutantId]) : [];
    out.push({
      test: t,
      service: services.get(t.serviceId) ?? "",
      bug: m ? describeBug(m) : "a planted bug",
    });
  }
  return out;
}

export function buildCommitMessage(kind: "main" | "pr", described: readonly { test: { name: string }; service: string; bug: string }[]): string {
  const services = new Set(described.map((d) => d.service)).size;
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  const subject =
    kind === "main"
      ? `test: strengthen ${count(services, "service")} (${count(described.length, "new test")}) [saboteur]`
      : `test: add ${count(described.length, "test")} for this PR [saboteur]`;
  const body = described.map((d) => `- ${d.service}: ${d.test.name}\n  catches ${d.bug}`).join("\n");
  return `${subject}\n\n${body}`;
}

async function withRetries<T>(ctx: Pick<TargetContext, "recorder" | "sleep">, what: string, fn: () => Promise<T>, tries = 4): Promise<T> {
  for (let n = 0; ; n++) {
    try {
      return await fn();
    } catch (e) {
      if (n >= tries - 1) throw e;
      await ctx.recorder.event("push.retry", { what, error: (e as Error).message.split("\n")[0] ?? "" });
      await ctx.sleep(Math.min(5_000 * 2 ** n, 120_000));
    }
  }
}

/**
 * The branch main's commit goes to: `saboteur/<date>`, or `saboteur/<date>-2` and so on when an
 * earlier run of the same day already pushed a different commit there. An older pull request is
 * never overwritten; the same commit finds its own branch again after a crash.
 */
async function freeBranch(git: Git, input: PublishInput, wanted: string, headSha: string): Promise<string> {
  for (let n = 1; ; n++) {
    const branch = n === 1 ? wanted : `${wanted}-${n}`;
    const out = await git.run(`ls-remote ${shQuote(input.remoteUrl)} ${shQuote(`refs/heads/${branch}`)}`, undefined, await input.gitEnv());
    const sha = out.split(/\s/)[0];
    if (!sha || sha === headSha) return branch;
  }
}

/**
 * One commit per branch (ADR-0006): commit what the merge staged, push it, and open the PR (main)
 * or leave it in the PR's branch. Safe to run again after a crash: it commits only what is staged,
 * pushes the same commit, and reuses an open PR for the branch.
 */
export async function publishTarget(ctx: TargetContext, input: PublishInput): Promise<PublishResult> {
  const { git, recorder, db } = ctx;
  const tests = await Q.listTests(db, { targetId: ctx.targetId, states: ["merged"] });
  const described = await describeTests(ctx, tests);
  const services = new Set(described.map((d) => d.service)).size;
  const base: PublishResult = { status: "nothing", tests: tests.length, services };
  if (tests.length === 0) {
    await recorder.event("push.skipped", { reason: "no merged tests" });
    return base;
  }

  let branch = input.kind === "main" ? `saboteur/${input.date}` : (input.headBranch as string);
  if (input.kind === "main") await git.run(`checkout -q -B ${shQuote(branch)}`);

  const staged = (await git.run("diff --cached --name-only")).trim();
  if (staged) {
    await git.commit(buildCommitMessage(input.kind, described), { name: COMMIT_AUTHOR_NAME, email: input.authorEmail });
  }
  const headSha = await git.head();
  if (headSha === input.startSha) {
    await recorder.event("push.skipped", { reason: "nothing to commit" });
    return base;
  }

  if (input.kind === "main") {
    const wanted = branch;
    try {
      branch = await withRetries(ctx, "find branch", () => freeBranch(input.hostGit ?? git, input, wanted, headSha));
    } catch {
      // The remote cannot be reached: the push below fails too and keeps the commit for a retry.
    }
    if (branch !== wanted) await git.run(`checkout -q -B ${shQuote(branch)}`);
    await Q.updateTarget(db, ctx.targetId, { branch });
  }

  if (input.kind === "pr") {
    // Pull before pushing: the author may have pushed since we checked out (ADR-0009).
    await withRetries(ctx, "fetch", async () => (input.hostGit ?? git).run(`fetch -q ${shQuote(input.remoteUrl)} ${shQuote(branch)}`, undefined, await input.gitEnv()));
    const remoteHead = (await git.run("rev-parse FETCH_HEAD")).trim();
    if (remoteHead !== input.startSha && remoteHead !== headSha) {
      const rebase = await git.tryRun("rebase FETCH_HEAD");
      if (rebase.code !== 0) {
        await git.tryRun("rebase --abort");
        await git.run(`reset -q --hard ${shQuote(input.startSha)}`);
        for (const t of tests) await Q.updateTest(db, t.id, { state: "unmerged" });
        await recorder.event("push.conflict", { branch, tests: tests.length });
        return { ...base, status: "conflict", branch };
      }
    }
  }

  try {
    await withRetries(ctx, "push", async () =>
      (input.hostGit ?? git).run(`push ${shQuote(input.remoteUrl)} ${shQuote(`HEAD:refs/heads/${branch}`)}`, undefined, await input.gitEnv()),
    );
  } catch (e) {
    // Keep the finished commit in the database so "Retry push" can send it later (docs/06 6.5).
    const patch = await git.formatPatch();
    await Q.updateTarget(db, ctx.targetId, { pendingPatch: patch });
    await recorder.event("push.failed", { branch, error: (e as Error).message.split("\n")[0] ?? "" });
    return { ...base, status: "push_failed", branch };
  }
  const commitSha = await git.head();
  await Q.updateTarget(db, ctx.targetId, { commitSha, pendingPatch: null });
  await recorder.event("push.done", { branch, commitSha, tests: tests.length });

  if (input.kind === "main") {
    const existing = await withRetries(ctx, "find PR", () => input.gh.findOpenPull(branch));
    const body = existing ? "" : typeof input.prBody === "function" ? await input.prBody() : input.prBody;
    const pr =
      existing ??
      (await withRetries(ctx, "open PR", () => input.gh.createPull({ title: input.prTitle, head: branch, base: input.baseBranch, body })));
    await Q.updateTarget(db, ctx.targetId, { prUrl: pr.url, branch });
    await recorder.event("pr.opened", { url: pr.url, number: pr.number });
    return { ...base, status: "pushed", commitSha, branch, prUrl: pr.url, prNumber: pr.number };
  }
  return { ...base, status: "pushed", commitSha, branch };
}

/** The one summary comment per PR: created on the first run, edited on later ones (docs/04 4.4). */
export async function upsertSummaryComment(
  ctx: Pick<TargetContext, "db" | "recorder" | "repositoryId" | "sleep">,
  gh: GitHub,
  prNumber: number,
  body: string,
  headSha: string,
): Promise<void> {
  const existing = await Q.getPrComment(ctx.db, ctx.repositoryId, prNumber);
  let id = existing?.githubCommentId ?? null;
  if (id) await withRetries(ctx, "edit comment", () => gh.updateComment(id as number, body));
  else id = await withRetries(ctx, "create comment", () => gh.createComment(prNumber, body));
  await Q.upsertPrComment(ctx.db, { repositoryId: ctx.repositoryId, prNumber, githubCommentId: id, body, lastRunHeadSha: headSha });
  await ctx.recorder.event("comment.done", { prNumber, edited: Boolean(existing?.githubCommentId) });
}
