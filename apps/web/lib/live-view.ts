import { JUDGE_CHECKS } from "@saboteur/shared";

// The live run page (docs/07 7.2): what is happening right now, in words.

export interface JudgeCheckLine {
  check: string;
  label: string;
  state: "passed" | "failed" | "waiting";
}

export interface LiveSnapshot {
  run: { id: string; status: string; trigger: string; startedAt: string | null; deadlineAt: string | null; stopRequested: boolean } | null;
  worker: { up: boolean; lastSeen: string | null };
  job: {
    service: string;
    target: string;
    round: number;
    tryNo: number | null;
    angle: string | null;
    mutants: { line: number; original: string; replacement: string; mutator: string; description: string | null }[];
    checks: JudgeCheckLine[];
    testName: string | null;
  } | null;
  counts: { done: number; accepted: number; waiting: number; total: number };
  events: { id: string; at: string; text: string; tone: "plain" | "good" | "bad" }[];
}

/** Docs/02: the worker writes a heartbeat every 5 s and counts as down after 30 s of silence. */
export const WORKER_DOWN_AFTER_MS = 30_000;

export function workerUp(lastSeen: Date | string | null, now: Date): boolean {
  return lastSeen !== null && now.getTime() - new Date(lastSeen).getTime() < WORKER_DOWN_AFTER_MS;
}

const CHECK_LABELS: Record<string, string> = {
  touched_other_files: "Only the workbench file changed",
  syntax: "Compiles",
  forbidden_import: "No forbidden imports",
  reads_source: "Runs the code, doesn't read it",
  duplicate: "Not a copy of an existing test",
  fails_on_original: "Passes on your real code",
  flaky: "Passes three times in a row",
  passes_with_bug: "Fails when the bug is planted",
};

interface CheckResult {
  check: string;
  passed: boolean;
}

/** The Judge's checks for the newest try, ticked off in order (docs/03 3.4). */
export function judgeChecklist(results: unknown): JudgeCheckLine[] {
  const done = new Map<string, boolean>();
  if (Array.isArray(results)) {
    for (const r of results as CheckResult[]) if (r && typeof r.check === "string") done.set(r.check, Boolean(r.passed));
  }
  // `fails_on_original` and `flaky` are one check (number 6) shown as two lines.
  return JUDGE_CHECKS.map((check) => {
    const passed = done.get(check);
    const state: JudgeCheckLine["state"] = passed === undefined ? "waiting" : passed ? "passed" : "failed";
    return { check, label: CHECK_LABELS[check] ?? check, state };
  });
}

const str = (p: unknown, k: string): string => {
  const v = p && typeof p === "object" ? (p as Record<string, unknown>)[k] : undefined;
  return v === undefined || v === null ? "" : String(v);
};
const file = (p: string) => p.split("/").pop() ?? p;

interface EventLine {
  text: string;
  tone: "plain" | "good" | "bad";
}

/** The steps between the big moments, worded so that a quiet result doesn't read like a failure. */
const STEP_LINES: Record<string, (payload: unknown) => EventLine> = {
  "target.started": (p) => {
    if (str(p, "kind") !== "pr") return { text: "Started on main.", tone: "plain" };
    const pr = str(p, "pr");
    return { text: pr ? `Started on pull request #${pr}.` : "Started on a pull request.", tone: "plain" };
  },
  "target.skipped": (p) => ({ text: `Skipped: ${str(p, "reason")}.`, tone: "plain" }),
  "target.failed": () => ({ text: "Something went wrong with this target.", tone: "bad" }),
  "pulls.unchanged": (p) => {
    const prs = (p as { prs?: number[] } | null)?.prs ?? [];
    return { text: `Left out, no new commits since last time: pull request #${prs.join(", #")}.`, tone: "plain" };
  },
  "baseline.retry": () => ({ text: "Your own tests failed. Running them once more to be sure.", tone: "plain" }),
  "recheck.failed": (p) => ({ text: `A test from an earlier night no longer passes: "${str(p, "test")}".`, tone: "bad" }),
  "recheck.skipped": (p) => ({ text: `Could not run a test from an earlier night, so it stays as it is: "${str(p, "test")}".`, tone: "plain" }),
  "review.failed": (p) => ({ text: `Could not review pull request #${str(p, "pr")} this time. Its tests are done.`, tone: "plain" }),
  "lanes.ready": () => ({ text: "Ready to work on files side by side.", tone: "plain" }),
  "jobs.recovered": () => ({ text: "Took back the work that was cut off.", tone: "good" }),
  "job.interrupted": () => ({ text: "Put a bug back for later.", tone: "plain" }),
  "infra.retry": () => ({ text: "A connection failed. Trying again.", tone: "plain" }),
  "test.dropped": () => ({ text: "Left out a new test that SonarQube kept flagging.", tone: "plain" }),
  "push.skipped": () => ({ text: "No new tests to add here, so nothing was pushed.", tone: "plain" }),
  "push.retry": () => ({ text: "Could not reach GitHub. Trying again.", tone: "plain" }),
  "push.conflict": () => ({ text: "The branch changed in the meantime, so the new tests were not pushed.", tone: "bad" }),
};

/** One line per journal event. Unknown events still show, by their type. */
export function describeEvent(type: string, payload: unknown): EventLine {
  const step = STEP_LINES[type];
  if (step) return step(payload);
  switch (type) {
    case "run.started":
      return { text: "The night begins.", tone: "plain" };
    case "worker.resumed":
      return { text: "Worker came back and picked up where it stopped.", tone: "good" };
    case "worker.stopped":
      return { text: "Worker stopped. It carries on when it starts again.", tone: "bad" };
    case "run.planned":
      return { text: "Planned the night's targets.", tone: "plain" };
    case "baseline.passed":
      return { text: "Your own tests pass. Safe to start planting.", tone: "good" };
    case "baseline.failed":
      return { text: "Your own tests fail before anything was planted. Skipping this target.", tone: "bad" };
    case "scan.started":
      return { text: `Planting bugs in ${str(payload, "category") || "the code"}s.`, tone: "plain" };
    case "scan.done":
      return { text: `Scan of ${str(payload, "category") || "the code"}s done.`, tone: "plain" };
    case "scan.failed":
      return { text: "One piece of code could not be scanned. Moving on without it.", tone: "bad" };
    case "files.chosen":
      return { text: `Found ${str(payload, "files")} files with logic to check.`, tone: "plain" };
    case "bugs.invented": {
      const n = (payload as { bugs?: unknown[] } | null)?.bugs?.length ?? 0;
      return { text: `Invented ${n} realistic bug${n === 1 ? "" : "s"} for ${file(str(payload, "file"))}.`, tone: "plain" };
    }
    case "bug.refused":
      return { text: `Dropped a bug in ${file(str(payload, "file"))}: the compiler would have caught it.`, tone: "plain" };
    case "review.started":
      return { text: `Reviewing pull request #${str(payload, "pr")} for logic mistakes.`, tone: "plain" };
    case "review.done":
      return { text: `Finished reviewing pull request #${str(payload, "pr")}.`, tone: "good" };
    case "target.done":
      return { text: "Finished testing this target.", tone: "good" };
    case "job.started":
      return { text: `Hunting a bug in ${file(str(payload, "service"))}.`, tone: "plain" };
    case "ai.session":
      return { text: `Tirion session (${str(payload, "role").replace(/_/g, " ")}) took ${str(payload, "seconds")} seconds.`, tone: "plain" };
    case "try.started":
      return { text: `Tirion, try ${str(payload, "tryNo")}.`, tone: "plain" };
    case "try.judged":
      return str(payload, "accepted") === "true"
        ? { text: `Try ${str(payload, "tryNo")} accepted by the Judge.`, tone: "good" }
        : { text: `Try ${str(payload, "tryNo")} rejected: ${str(payload, "reason").replace(/_/g, " ") || "failed a check"}.`, tone: "bad" };
    case "test.accepted":
      return { text: `New test: "${str(payload, "name")}".`, tone: "good" };
    case "job.finished": {
      const s = str(payload, "status");
      return { text: `Job ${s.replace(/_/g, " ")}.`, tone: s === "accepted" || s === "already_covered" ? "good" : s === "parked" ? "bad" : "plain" };
    }
    case "bug.found":
      return { text: "Possible real bug. The Bug Analyst is writing it up.", tone: "bad" };
    case "service.done":
      return { text: `Finished ${file(str(payload, "service"))}.`, tone: "plain" };
    case "sonar.checked":
      return { text: "SonarQube checked the new tests.", tone: "good" };
    case "sonar.unavailable":
      return { text: "SonarQube could not be reached.", tone: "bad" };
    case "target.wrapup":
      return { text: "Wrapping up: merging tests into your test files.", tone: "plain" };
    case "merge.done":
      return { text: "Tests merged.", tone: "good" };
    case "merge.failed":
      return { text: "Some tests could not be merged.", tone: "bad" };
    case "push.done":
      return { text: "Pushed one commit.", tone: "good" };
    case "push.failed":
      return { text: "Push failed. The commit is kept for a retry.", tone: "bad" };
    case "pr.opened":
      return { text: "Opened the morning pull request.", tone: "good" };
    case "comment.done":
      return { text: "Updated the summary comment on the pull request.", tone: "good" };
    case "run.finished":
      return { text: "The night is over. The report is ready.", tone: "good" };
    default:
      return { text: type.replace(/[._]/g, " "), tone: "plain" };
  }
}
