import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import * as Q from "@saboteur/db";
import { COMMIT_AUTHOR_NAME, resolveSettings, type JsonValue } from "@saboteur/shared";
import { removeTestFromSource } from "../engine/workbench.ts";
import { testsOf } from "../judge/static.ts";
import { resolveTestCommand } from "../engine/scan.ts";
import type { RunEnvironment } from "../env/environment.ts";
import { shQuote } from "../exec/executor.ts";
import type { GitAuth } from "../git/git.ts";
import type { GitHub } from "../github/client.ts";
import { buildReport, renderMainPrBody } from "../report/report.ts";
import { localDate } from "./time.ts";

type Repo = NonNullable<Awaited<ReturnType<typeof Q.getRepository>>>;

export interface CommandDeps {
  db: Q.Db;
  gh: GitHub;
  env: RunEnvironment;
  repo: Repo;
  repoUrl: string;
  gitEnv: GitAuth;
  authorEmail: string;
  now(): Date;
  reportBaseUrl: string | null;
  testTimeoutMs: number;
  /** Tell the run that is going in this process to wrap up. */
  stopActiveRun(runId: string): void;
}

export interface Command {
  id: string;
  type: string;
  payload: JsonValue;
}

export interface CommandOutcome {
  /** `run_now` made a run for the main loop to start. */
  startRun?: string;
}

const str = (payload: JsonValue, key: string): string => {
  const v = typeof payload === "object" && payload && !Array.isArray(payload) ? payload[key] : undefined;
  if (typeof v !== "string" || !v) throw new Error(`the command needs "${key}"`);
  return v;
};

/** Each dashboard action writes a `commands` row; this is what the worker does with it (docs/07 7.4). */
export async function handleCommand(deps: CommandDeps, cmd: Command): Promise<CommandOutcome> {
  switch (cmd.type) {
    case "run_now":
      return runNow(deps);
    case "stop_run":
      return stopRun(deps);
    case "mark_bug_fine":
      return markFine(deps, cmd.payload);
    case "drop_test":
      return dropTest(deps, str(cmd.payload, "testId"));
    case "create_pr_from_unmerged":
      return createPrFromUnmerged(deps);
    case "retry_push":
      return retryPush(deps, str(cmd.payload, "targetId"));
    default:
      throw new Error(`unknown command "${cmd.type}"`);
  }
}

/**
 * A command names rows by id; make sure they belong to the repository this command is for, so a
 * stale or hand-made command can never act on another repository's branch.
 */
async function assertRunOfRepo(deps: CommandDeps, runId: string): Promise<void> {
  const run = await Q.getRun(deps.db, runId);
  if (run?.repositoryId !== deps.repo.id) throw new Error("that item belongs to another repository");
}

async function targetOfRepo(deps: CommandDeps, targetId: string) {
  const target = await Q.getTarget(deps.db, targetId);
  if (target) await assertRunOfRepo(deps, target.runId);
  return target;
}

async function runNow(deps: CommandDeps): Promise<CommandOutcome> {
  if (await Q.findUnfinishedRun(deps.db, deps.repo.id)) throw new Error("a run is already going; it must finish or be stopped first");
  const run = await Q.createRun(deps.db, { repositoryId: deps.repo.id, trigger: "manual", status: "queued" });
  return { startRun: run.id };
}

async function stopRun(deps: CommandDeps): Promise<CommandOutcome> {
  const run = await Q.findUnfinishedRun(deps.db, deps.repo.id);
  if (!run) throw new Error("no run is going");
  await Q.requestStop(deps.db, run.id);
  deps.stopActiveRun(run.id);
  return {};
}

/** "Mark as fine" dismisses a bug or a possibly-uncatchable item and remembers it (ADR-0012). */
async function markFine(deps: CommandDeps, payload: JsonValue): Promise<CommandOutcome> {
  const obj = typeof payload === "object" && payload && !Array.isArray(payload) ? payload : {};
  let jobId: string | null = typeof obj.jobId === "string" ? obj.jobId : null;
  if (typeof obj.analysisId === "string") {
    const analysis = await Q.getAnalysis(deps.db, obj.analysisId);
    if (!analysis) throw new Error("that bug no longer exists");
    await assertRunOfRepo(deps, analysis.runId);
    await Q.dismissAnalysis(deps.db, analysis.id);
    jobId = analysis.jobId;
  } else if (!jobId) {
    throw new Error('the command needs "analysisId" or "jobId"');
  }
  const job = jobId ? await Q.getJob(deps.db, jobId) : null;
  if (job) {
    await targetOfRepo(deps, job.targetId);
    for (const m of await Q.getMutantsByIds(deps.db, job.mutantIds)) {
      if (m.fingerprint) await Q.rememberVerdict(deps.db, { repositoryId: deps.repo.id, fingerprint: m.fingerprint, verdict: "marked_fine", jobId: job.id });
    }
  }
  return {};
}

async function commitAndPush(
  deps: CommandDeps,
  co: Awaited<ReturnType<RunEnvironment["open"]>>,
  branch: string,
  message: string,
): Promise<string> {
  const sha = await co.hostGit.commit(message, { name: COMMIT_AUTHOR_NAME, email: deps.authorEmail });
  await co.hostGit.run(`push ${shQuote(deps.repoUrl)} ${shQuote(`HEAD:refs/heads/${branch}`)}`, undefined, await deps.gitEnv());
  return sha;
}

/**
 * "Drop this test": take one merged test out of the real test file on its branch, check the suite
 * still passes, then commit and push. The edit is plain code; no model is needed to delete a test.
 */
async function dropTest(deps: CommandDeps, testId: string): Promise<CommandOutcome> {
  const test = await Q.getTest(deps.db, testId);
  if (!test || test.state !== "merged" || !test.mergedInto) throw new Error("that test is not merged into a test file");
  const target = await targetOfRepo(deps, test.targetId);
  if (!target?.branch) throw new Error("the branch of that test is unknown");
  const key = `cmd-drop-${test.id}`;
  const co = await deps.env.open({ key, repoUrl: deps.repoUrl, sha: `origin/${target.branch}` });
  try {
    const file = join(co.root, test.mergedInto);
    const content = await readFile(file, "utf8");
    const next = removeTestFromSource(test.mergedInto, content, test.name);
    if (next === content) throw new Error("the test is no longer in that file");
    await writeFile(file, next, "utf8");
    const testCommand = await resolveTestCommand(co.root, resolveSettings(deps.repo.settings));
    const suite = await co.executor.exec(testCommand, { cwd: co.root, timeoutMs: deps.testTimeoutMs });
    if (suite.code !== 0) throw new Error("the test suite fails without that test, so nothing was pushed");
    await co.hostGit.add([test.mergedInto]);
    await commitAndPush(deps, co, target.branch, `test: drop "${test.name}" [saboteur]`);
  } finally {
    await deps.env.release(key);
  }
  await Q.updateTest(deps.db, test.id, { state: "dropped" });
  return {};
}

/** "Create PR": a branch holding the tests that were accepted but could not be merged, for manual fixing. */
async function createPrFromUnmerged(deps: CommandDeps): Promise<CommandOutcome> {
  const rows = await Q.listUnmergedForRepo(deps.db, deps.repo.id);
  if (rows.length === 0) throw new Error("there are no unmerged tests");
  const groups = new Map<string, typeof rows>();
  for (const r of rows) groups.set(r.service.id, [...(groups.get(r.service.id) ?? []), r]);

  const settings = resolveSettings(deps.repo.settings);
  const date = localDate(deps.now(), settings.timezone);
  const branch = `saboteur/unmerged-${date}`;
  const key = `cmd-unmerged-${date}`;
  const co = await deps.env.open({ key, repoUrl: deps.repoUrl, sha: `origin/${deps.repo.defaultBranch}` });
  const written: { file: string; ids: string[]; names: string[] }[] = [];
  try {
    await co.hostGit.run(`checkout -q -B ${shQuote(branch)}`);
    let n = 0;
    for (const group of groups.values()) {
      const last = group[group.length - 1]!;
      const snapshot = last.test.snapshot;
      if (!snapshot) continue;
      // The snapshot is the whole workbench at that moment; keep only the tests that need merging.
      const wanted = new Set(group.map((g) => g.test.name));
      let content = snapshot;
      for (const t of testsOf("x.ts", snapshot)) if (!wanted.has(t.name)) content = removeTestFromSource("x.ts", content, t.name);
      const dir = posix.dirname(last.service.workbenchPath ?? last.service.path);
      const stem = posix.basename(last.service.path).replace(/\.tsx?$/, "");
      const file = posix.join(dir, `${stem}.unmerged${++n}.spec.ts`);
      await writeFile(join(co.root, file), content, "utf8");
      await co.hostGit.run(`add -f -- ${shQuote(file)}`);
      written.push({ file, ids: group.map((g) => g.test.id), names: group.map((g) => g.test.name) });
    }
    if (written.length === 0) throw new Error("the unmerged tests have no saved source");
    const body = written.map((w) => `- ${w.file}: ${w.names.join("; ")}`).join("\n");
    await commitAndPush(deps, co, branch, `test: add ${written.reduce((a, w) => a + w.names.length, 0)} unmerged tests for manual merge [saboteur]\n\n${body}`);
  } finally {
    await deps.env.release(key);
  }
  if (!(await deps.gh.findOpenPull(branch))) {
    await deps.gh.createPull({
      title: `Saboteur: tests that need a manual merge (${date})`,
      head: branch,
      base: deps.repo.defaultBranch,
      body: `These tests passed Saboteur's Judge but could not be merged into the real test files automatically.\n\n${written.map((w) => `- \`${w.file}\`: ${w.names.join("; ")}`).join("\n")}`,
    });
  }
  for (const w of written) for (const id of w.ids) await Q.updateTest(deps.db, id, { mergedInto: w.file });
  return {};
}

/** "Retry push": send a finished commit that failed to push, from the patch kept in the database (docs/06 6.5). */
async function retryPush(deps: CommandDeps, targetId: string): Promise<CommandOutcome> {
  const target = await targetOfRepo(deps, targetId);
  if (!target?.pendingPatch || !target.branch) throw new Error("there is no failed push to retry for that target");
  const key = `cmd-retry-${target.id}`;
  const base = target.kind === "main" ? deps.repo.defaultBranch : target.branch;
  const co = await deps.env.open({ key, repoUrl: deps.repoUrl, sha: `origin/${base}` });
  const dir = await mkdtemp(join(tmpdir(), "saboteur-patch-"));
  let sha: string;
  try {
    if (target.kind === "main") await co.hostGit.run(`checkout -q -B ${shQuote(target.branch)}`);
    const patchFile = join(dir, "push.patch");
    await writeFile(patchFile, target.pendingPatch, "utf8");
    await co.hostGit.run(`-c user.name=${shQuote(COMMIT_AUTHOR_NAME)} -c user.email=${shQuote(deps.authorEmail)} am --3way ${shQuote(patchFile)}`);
    await co.hostGit.run(`push ${shQuote(deps.repoUrl)} ${shQuote(`HEAD:refs/heads/${target.branch}`)}`, undefined, await deps.gitEnv());
    sha = await co.hostGit.head();
  } finally {
    await rm(dir, { recursive: true, force: true });
    await deps.env.release(key);
  }
  let prUrl = target.prUrl;
  if (target.kind === "main" && !prUrl) {
    const settings = resolveSettings(deps.repo.settings);
    const report = await buildReport(deps.db, target.runId);
    const link = deps.reportBaseUrl ? `${deps.reportBaseUrl.replace(/\/$/, "")}/runs/${target.runId}` : null;
    const pr =
      (await deps.gh.findOpenPull(target.branch)) ??
      (await deps.gh.createPull({
        title: `Saboteur: stronger tests (${localDate(deps.now(), settings.timezone)})`,
        head: target.branch,
        base: deps.repo.defaultBranch,
        body: renderMainPrBody(report, link),
      }));
    prUrl = pr.url;
  }
  await Q.updateTarget(deps.db, target.id, { status: "pushed", commitSha: sha, pendingPatch: null, prUrl, skipReason: null });
  return {};
}

