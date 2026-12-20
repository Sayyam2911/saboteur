import type { JobQueue, MutantSkipReason, MutantStatus } from "@saboteur/shared";

/** What the planner needs to know about a stored mutant. */
export interface PlanMutant {
  id: string;
  line: number;
  statusBefore: MutantStatus;
  priority: number;
  functionName: string | null;
  noise: boolean;
  fingerprint: string | null;
}

export interface JobDraft {
  queue: JobQueue;
  mutantIds: string[];
  /** Smaller runs first. */
  priority: number;
  /** Line of the leading mutant; jobs on the same line wait behind the best one. */
  line: number;
}

export interface Plan {
  jobs: JobDraft[];
  skipped: { id: string; reason: MutantSkipReason }[];
  /** Mutants skipped per reason, for the report's "Skipped" section. */
  skipCounts: Record<MutantSkipReason, number>;
}

/**
 * Turn one service's mutants into jobs (docs/03-engine.md 3.1 steps 5-8):
 * noise and remembered verdicts are dropped; survived mutants become one job each; no-coverage
 * mutants in the same function become one job.
 */
export function planJobs(mutants: readonly PlanMutant[], remembered: ReadonlySet<string>): Plan {
  const skipped: Plan["skipped"] = [];
  const keep: PlanMutant[] = [];
  for (const m of mutants) {
    if (m.statusBefore === "killed") continue;
    if (m.noise) skipped.push({ id: m.id, reason: "noise" });
    else if (m.fingerprint && remembered.has(m.fingerprint)) skipped.push({ id: m.id, reason: "remembered_verdict" });
    else keep.push(m);
  }

  const jobs: JobDraft[] = [];
  const noCoverageByFunction = new Map<string, PlanMutant[]>();
  for (const m of keep) {
    if (m.statusBefore === "survived") {
      jobs.push({ queue: "survived", mutantIds: [m.id], priority: m.priority, line: m.line });
    } else {
      // A top-level mutant has no function; it is its own group.
      const key = m.functionName ?? `@line:${m.line}`;
      const group = noCoverageByFunction.get(key);
      if (group) group.push(m);
      else noCoverageByFunction.set(key, [m]);
    }
  }
  for (const group of noCoverageByFunction.values()) {
    const sorted = [...group].sort((a, b) => a.priority - b.priority || a.line - b.line);
    jobs.push({
      queue: "no_coverage",
      mutantIds: sorted.map((m) => m.id),
      priority: sorted[0]!.priority,
      line: sorted[0]!.line,
    });
  }
  jobs.sort((a, b) => a.priority - b.priority || a.line - b.line);

  const skipCounts: Plan["skipCounts"] = { noise: 0, same_line: 0, remembered_verdict: 0 };
  for (const s of skipped) skipCounts[s.reason]++;
  return { jobs, skipped, skipCounts };
}

export interface QueuedJob {
  id: string;
  queue: JobQueue;
  status: string;
  priority: number;
  line: number;
}

/**
 * The next job of one service: the best pending job of the queue being worked. Survived jobs run
 * before no-coverage jobs. Every job gets an "already covered" check right before it runs, so a
 * second mutant on the same line is cleared without Tirion if the first job's test caught it.
 */
export function nextReadyJob(jobs: readonly QueuedJob[]): QueuedJob | null {
  const pending = jobs.filter((j) => j.status === "pending");
  const queue: JobQueue | null = pending.some((j) => j.queue === "survived")
    ? "survived"
    : pending.some((j) => j.queue === "no_coverage")
      ? "no_coverage"
      : null;
  if (!queue) return null;
  const candidates = pending
    .filter((j) => j.queue === queue)
    .sort((a, b) => a.priority - b.priority || a.line - b.line);
  return candidates[0] ?? null;
}
