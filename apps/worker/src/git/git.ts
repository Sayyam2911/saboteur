import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shQuote, type Executor, type ExecResult } from "../exec/executor.ts";
import { COMMIT_AUTHOR_NAME } from "@saboteur/shared";

export interface LineRange {
  start: number;
  end: number;
}

export type ChangedLines = Map<string, LineRange[]>;

/** Parse `git diff -U0` into the new-side line ranges of each changed file. */
export function parseChangedLines(diff: string): ChangedLines {
  const out: ChangedLines = new Map();
  let file: string | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      file = target === "/dev/null" ? null : target.replace(/^b\//, "");
      if (file && !out.has(file)) out.set(file, []);
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && file) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) out.get(file)?.push({ start, end: start + count - 1 });
    }
  }
  for (const [f, ranges] of out) if (ranges.length === 0) out.delete(f);
  return out;
}

/** Does a mutant at `line` fall in one of the ranges? */
export function inRanges(line: number, ranges: readonly LineRange[]): boolean {
  return ranges.some((r) => line >= r.start && line <= r.end);
}

export class GitError extends Error {
  readonly result: ExecResult;
  constructor(command: string, result: ExecResult) {
    super(`git failed (${result.code}): ${command}\n${result.stderr.trim()}`);
    this.result = result;
  }
}

export interface Identity {
  name?: string;
  email: string;
}

/**
 * Environment that makes git send a GitHub token over HTTPS without putting it in a command
 * line, a remote URL or an error message.
 */
export function githubAuthEnv(token: string): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    GIT_TERMINAL_PROMPT: "0",
  };
}

/**
 * The watched repository's own git hooks never run (husky's pre-commit lint, for example). Its
 * install script can point git at any file, and commits happen on the worker's machine, outside the
 * sealed run container and next to its secrets.
 */
const GIT = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false";

const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"];

/** Put the project's lockfiles back as they were committed. An install rewrites them as a side effect. */
export async function restoreLockfiles(git: Git): Promise<void> {
  const changed = (await git.modifiedTracked()).filter((f) => LOCKFILES.includes(f.split("/").at(-1) ?? ""));
  await git.restoreTracked(changed);
}

/** Thin wrapper over the git CLI, run through the same executor as the tests. */
export class Git {
  private readonly executor: Executor;
  private readonly cwd: string;
  constructor(executor: Executor, cwd: string) {
    this.executor = executor;
    this.cwd = cwd;
  }

  async run(args: string, timeoutMs = 10 * 60_000, env?: Record<string, string>): Promise<string> {
    const res = await this.executor.exec(`${GIT} ${args}`, { cwd: this.cwd, timeoutMs, env });
    if (res.code !== 0) throw new GitError(args, res);
    return res.stdout;
  }

  async tryRun(args: string, env?: Record<string, string>): Promise<ExecResult> {
    return this.executor.exec(`${GIT} ${args}`, { cwd: this.cwd, timeoutMs: 10 * 60_000, env });
  }

  async head(): Promise<string> {
    return (await this.run("rev-parse HEAD")).trim();
  }

  async checkout(ref: string): Promise<void> {
    await this.run(`checkout -q --detach ${shQuote(ref)}`);
  }

  /** Changed lines for any `git diff` revision range, e.g. `origin/main...<sha>` for a PR. */
  async changedLinesRange(range: string): Promise<ChangedLines> {
    return parseChangedLines(await this.run(`diff -U0 --no-color --no-ext-diff ${shQuote(range)}`));
  }

  async changedLines(base: string, head: string): Promise<ChangedLines> {
    return parseChangedLines(await this.run(`diff -U0 --no-color --no-ext-diff ${shQuote(base)} ${shQuote(head)}`));
  }

  /** Restore tracked files after planting. Untracked files (the workbenches) are left alone. */
  async restoreTracked(paths: readonly string[] | null = null): Promise<void> {
    if (paths && paths.length === 0) return;
    const spec = paths ? paths.map(shQuote).join(" ") : ".";
    await this.run(`checkout -q -- ${spec}`);
  }

  async modifiedTracked(): Promise<string[]> {
    return (await this.run("diff --name-only")).split("\n").filter(Boolean);
  }

  async add(paths: readonly string[]): Promise<void> {
    if (paths.length > 0) await this.run(`add -- ${paths.map(shQuote).join(" ")}`);
  }

  async commit(message: string, author: Identity): Promise<string> {
    const name = author.name ?? COMMIT_AUTHOR_NAME;
    // The message goes through a file: a multi-line `-m` is cut at the first newline by cmd.exe. The
    // file lies inside the checkout and is named relative to it, because git may run in the run
    // container, which shares nothing else with the worker.
    const rel = ".git/SABOTEUR_COMMIT_MSG";
    const file = join(this.cwd, rel);
    try {
      await writeFile(file, message, "utf8");
      await this.run(
        `-c user.name=${shQuote(name)} -c user.email=${shQuote(author.email)} commit -q --author=${shQuote(`${name} <${author.email}>`)} -F ${shQuote(rel)}`,
      );
    } finally {
      await rm(file, { force: true });
    }
    return this.head();
  }

  async diffStaged(): Promise<string> {
    return this.run("diff --cached --no-color");
  }

  async formatPatch(): Promise<string> {
    return this.run("format-patch -1 --stdout");
  }
}
