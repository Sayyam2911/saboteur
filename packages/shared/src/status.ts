// Status vocabularies shared by the worker, the database and (later) the web app.
// They mirror docs/05-data-model.md.

export const RUN_STATUSES = [
  "queued",
  "preparing",
  "working",
  "wrapping_up",
  "complete",
  "partial",
  "failed",
  "stopped",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const TARGET_KINDS = ["main", "pr"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const TARGET_STATUSES = [
  "pending",
  "baseline_failed",
  "scanning",
  "working",
  "merging",
  "pushed",
  "skipped",
  "done",
] as const;
export type TargetStatus = (typeof TARGET_STATUSES)[number];

export const CATEGORIES = ["service", "controller", "helper"] as const;
export type Category = (typeof CATEGORIES)[number];

export const MUTANT_STATUSES = ["killed", "survived", "no_coverage"] as const;
export type MutantStatus = (typeof MUTANT_STATUSES)[number];

export const MUTANT_SKIP_REASONS = ["noise", "same_line", "remembered_verdict"] as const;
export type MutantSkipReason = (typeof MUTANT_SKIP_REASONS)[number];

export const JOB_QUEUES = ["survived", "no_coverage"] as const;
export type JobQueue = (typeof JOB_QUEUES)[number];

export const JOB_STATUSES = [
  "pending",
  "in_progress",
  "accepted",
  "already_covered",
  "parked",
  "possibly_uncatchable",
  "possible_real_bug",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = [
  "accepted",
  "already_covered",
  "parked",
  "possibly_uncatchable",
  "possible_real_bug",
];

export const ATTEMPT_ANGLES = ["no_existing_tests", "with_existing_tests", "edge_cases"] as const;
export type AttemptAngle = (typeof ATTEMPT_ANGLES)[number];

export const CLAIMS = ["UNCATCHABLE", "POSSIBLE_REAL_BUG"] as const;
export type Claim = (typeof CLAIMS)[number];

export const TEST_STATES = [
  "workbench",
  "sonar_failed",
  "merged",
  "unmerged",
  "dropped",
  "proving",
] as const;
export type TestState = (typeof TEST_STATES)[number];

export const SONAR_STATUSES = ["pending", "passed", "fixed", "partial"] as const;
export type SonarStatus = (typeof SONAR_STATUSES)[number];

export const ANALYSIS_VERDICTS = ["likely_bug", "unclear", "bad_test"] as const;
export type AnalysisVerdict = (typeof ANALYSIS_VERDICTS)[number];

export const COMMAND_TYPES = [
  "run_now",
  "stop_run",
  "drop_test",
  "create_pr_from_unmerged",
  "mark_bug_fine",
  "retry_push",
] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];

export const COMMAND_STATUSES = ["pending", "picked", "done", "failed"] as const;
export type CommandStatus = (typeof COMMAND_STATUSES)[number];

export const VERDICT_KINDS = ["possibly_uncatchable", "marked_fine"] as const;
export type VerdictKind = (typeof VERDICT_KINDS)[number];

/** The seven Judge checks, in the order they run (docs/03-engine.md 3.4). */
export const JUDGE_CHECKS = [
  "touched_other_files",
  "syntax",
  "forbidden_import",
  "reads_source",
  "duplicate",
  "fails_on_original",
  "flaky",
  "passes_with_bug",
] as const;
/** A Judge failure reason code. `fails_on_original` and `flaky` are both from check 6. */
export type JudgeReason = (typeof JUDGE_CHECKS)[number];

export const AI_ROLES = ["bug_planter", "test_writer", "file_writer", "bug_analyst", "pr_reviewer", "merger", "reporter"] as const;
export type AiRole = (typeof AI_ROLES)[number];
