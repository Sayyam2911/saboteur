import type * as Q from "@saboteur/db";
import type { RepoSettings } from "@saboteur/shared";
import type { AiClient } from "../ai/client.ts";
import type { Executor } from "../exec/executor.ts";
import type { ChangedLines, Git } from "../git/git.ts";
import type { Recorder } from "./recorder.ts";

export type BugPlanter = "ai" | "stryker";

/** Everything the engine needs to work on one target (main, or one PR). */
export interface TargetContext {
  db: Q.Db;
  recorder: Recorder;
  ai: AiClient;
  executor: Executor;
  git: Git;
  /** Checkout root on the host. */
  root: string;
  runId: string;
  repositoryId: string;
  targetId: string;
  targetKind: "main" | "pr";
  /** The PR's number when `targetKind` is `pr`. */
  prNumber?: number | null;
  /** Lines the run may plant bugs in; null means every line (main's first run). */
  changedLines: ChangedLines | null;
  settings: RepoSettings;
  testCommand: string;
  dependencies: ReadonlySet<string>;
  /** True once the deadline is near or "Stop run" was pressed: no new jobs start. */
  shouldStop(): boolean;
  sleep(ms: number): Promise<void>;
  aiTimeoutSec: number;
  testTimeoutMs: number;
  /** Who invents the bugs: the AI, or StrykerJS with its fixed list of small changes (ADR-0014). */
  bugPlanter: BugPlanter;
  /** StrykerJS test runners at once. */
  scanConcurrency: number;
  /**
   * More checkouts of the same commit, each ready to work one file at a time. Without it the target
   * works its files one after another in its own checkout.
   */
  openLanes?(): Promise<TargetContext[]>;
  /** Wait for a free slot before working a file. Without it, a lane works whenever it can. */
  inTurn?(fn: () => Promise<void>): Promise<void>;
  /**
   * Run the project's whole test suite when no other target of the night is running it: several at
   * once starve each other until tests time out. Without it, it runs straight away.
   */
  inSuite?<T>(fn: () => Promise<T>): Promise<T>;
}

/** The project's whole test suite, in turn with the other targets of the night. */
export function runSuite(ctx: TargetContext): ReturnType<Executor["exec"]> {
  const run = () => ctx.executor.exec(ctx.testCommand, { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs });
  return ctx.inSuite ? ctx.inSuite(run) : run();
}

/** Thrown to unwind out of the engine when `shouldStop()` turns true in the middle of a wait. */
export class StopRequested extends Error {
  constructor() {
    super("stop requested");
  }
}
