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

/** StrykerJS `--mutate` values: whole files, or `file:start-end` for each changed range. */
export function mutatePatterns(files: readonly string[], changed: ChangedLines | null): string[] {
  if (!changed) return [...files];
  const out: string[] = [];
  for (const f of files) {
    const ranges = changed.get(f);
    if (!ranges) continue;
    for (const r of ranges) out.push(`${f}:${r.start}-${r.end}`);
  }
  return out;
}

/** Does a mutant at `line` fall in the changed lines? Used when Stryker ran on whole files. */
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

/** Thin wrapper over the git CLI, run through the same executor as the tests. */
export class Git {
  private readonly executor: Executor;
  private readonly cwd: string;
  constructor(executor: Executor, cwd: string) {
    this.executor = executor;
    this.cwd = cwd;
  }

  async run(args: string, timeoutMs = 10 * 60_000): Promise<string> {
    const res = await this.executor.exec(`git ${args}`, { cwd: this.cwd, timeoutMs });
    if (res.code !== 0) throw new GitError(args, res);
    return res.stdout;
  }

  async tryRun(args: string): Promise<ExecResult> {
    return this.executor.exec(`git ${args}`, { cwd: this.cwd, timeoutMs: 10 * 60_000 });
  }

  async head(): Promise<string> {
    return (await this.run("rev-parse HEAD")).trim();
  }

  async checkout(ref: string): Promise<void> {
    await this.run(`checkout -q --detach ${shQuote(ref)}`);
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
    await this.run(
      `-c user.name=${shQuote(name)} -c user.email=${shQuote(author.email)} commit -q --author=${shQuote(`${name} <${author.email}>`)} -m ${shQuote(message)}`,
    );
    return this.head();
  }

  async diffStaged(): Promise<string> {
    return this.run("diff --cached --no-color");
  }

  async formatPatch(): Promise<string> {
    return this.run("format-patch -1 --stdout");
  }
}
