import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { JsonValue, RepoSettings } from "@saboteur/shared";

// Tables follow docs/05-data-model.md. Every table has `id` and `created_at` unless noted.

const id = () => uuid("id").primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const users = pgTable("users", {
  id: id(),
  githubId: bigint("github_id", { mode: "number" }).notNull().unique(),
  login: text("login").notNull(),
  /** Encrypted at rest with the app key (see worker/crypto). */
  accessToken: text("access_token").notNull(),
  createdAt: createdAt(),
});

export const repositories = pgTable(
  "repositories",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    lastScannedMainSha: text("last_scanned_main_sha"),
    settings: jsonb("settings").$type<Partial<RepoSettings>>().notNull().default({}),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("repositories_owner_name").on(t.owner, t.name)],
);

export const runs = pgTable(
  "runs",
  {
    id: id(),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id),
    trigger: text("trigger").notNull(),
    status: text("status").notNull().default("queued"),
    startedAt: ts("started_at"),
    endedAt: ts("ended_at"),
    deadlineAt: ts("deadline_at"),
    omegaRunId: text("omega_run_id"),
    report: jsonb("report").$type<JsonValue>(),
    logPath: text("log_path"),
    /** Set by the "Stop run" command; survives a worker restart. */
    stopRequested: boolean("stop_requested").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("runs_repo_status").on(t.repositoryId, t.status)],
);

export const targets = pgTable(
  "targets",
  {
    id: id(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id),
    kind: text("kind").notNull(),
    prNumber: integer("pr_number"),
    baseSha: text("base_sha"),
    headSha: text("head_sha"),
    branch: text("branch"),
    status: text("status").notNull().default("pending"),
    commitSha: text("commit_sha"),
    prUrl: text("pr_url"),
    skipReason: text("skip_reason"),
    /** Run container name and the checkout path on the host. */
    container: text("container"),
    workdir: text("workdir"),
    /** The finished commit as a patch, kept when the push failed so "Retry push" can redo it. */
    pendingPatch: text("pending_patch"),
    /** Which category the target is scanning or working, in settings order. */
    categoryIndex: integer("category_index").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index("targets_run").on(t.runId)],
);

export const services = pgTable(
  "services",
  {
    id: id(),
    targetId: uuid("target_id")
      .notNull()
      .references(() => targets.id),
    path: text("path").notNull(),
    category: text("category").notNull(),
    mutantsTotal: integer("mutants_total").notNull().default(0),
    caughtBefore: integer("caught_before").notNull().default(0),
    caughtAfter: integer("caught_after").notNull().default(0),
    sonarStatus: text("sonar_status").notNull().default("pending"),
    sonarTries: integer("sonar_tries").notNull().default(0),
    /** Workbench and real test file, relative to the checkout. */
    workbenchPath: text("workbench_path"),
    testFilePath: text("test_file_path"),
    /** Set once the service's rounds are all done. */
    roundsDone: boolean("rounds_done").notNull().default(false),
    /** Set when the scan of this service finished, so a resumed run does not scan it again. */
    scanned: boolean("scanned").notNull().default(false),
    /** Keys of the passes over the file done so far (engine/scan.ts); `scanned` is set with the last one. */
    scannedPieces: jsonb("scanned_pieces").$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("services_target_path").on(t.targetId, t.path)],
);

export const mutants = pgTable(
  "mutants",
  {
    id: id(),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id),
    strykerId: text("stryker_id").notNull(),
    line: integer("line").notNull(),
    column: integer("column").notNull(),
    endLine: integer("end_line").notNull(),
    endColumn: integer("end_column").notNull(),
    mutator: text("mutator").notNull(),
    original: text("original").notNull(),
    replacement: text("replacement").notNull(),
    statusBefore: text("status_before").notNull(),
    priority: integer("priority").notNull().default(0),
    coveredBy: jsonb("covered_by").$type<string[]>().notNull().default([]),
    skipReason: text("skip_reason"),
    /** What goes wrong with the bug, in words, and an input that shows it. Only for bugs the AI invented (ADR-0014). */
    description: text("description"),
    example: text("example"),
    /** Name of the enclosing function, used to group no-coverage mutants (ADR-0012). */
    functionName: text("function_name"),
    fingerprint: text("fingerprint"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("mutants_service_stryker").on(t.serviceId, t.strykerId)],
);

export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    targetId: uuid("target_id")
      .notNull()
      .references(() => targets.id),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id),
    mutantIds: jsonb("mutant_ids").$type<string[]>().notNull(),
    queue: text("queue").notNull(),
    round: integer("round").notNull().default(0),
    status: text("status").notNull().default("pending"),
    triesUsed: integer("tries_used").notNull().default(0),
    outcomeReason: text("outcome_reason"),
    /** Counts "uncatchable" claims so a second agreeing fresh try can confirm one. */
    uncatchableClaims: integer("uncatchable_claims").notNull().default(0),
    /** Which mutant of a group the accepted test caught. */
    caughtMutantId: uuid("caught_mutant_id"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").defaultNow(),
  },
  (t) => [index("jobs_target_status").on(t.targetId, t.status)],
);

export const attempts = pgTable(
  "attempts",
  {
    id: id(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    tryNo: integer("try_no").notNull(),
    counted: boolean("counted").notNull().default(true),
    startedAt: ts("started_at"),
    endedAt: ts("ended_at"),
    testCode: text("test_code"),
    testName: text("test_name"),
    explanation: text("explanation"),
    judgeResults: jsonb("judge_results").$type<JsonValue>(),
    errorExcerpt: text("error_excerpt"),
    modelTokens: integer("model_tokens"),
    modelCost: numeric("model_cost"),
    claim: text("claim"),
    angle: text("angle").notNull(),
    reasonCode: text("reason_code"),
    createdAt: createdAt(),
  },
  (t) => [index("attempts_job").on(t.jobId)],
);

export const tests = pgTable(
  "tests",
  {
    id: id(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id),
    targetId: uuid("target_id")
      .notNull()
      .references(() => targets.id),
    name: text("name").notNull(),
    code: text("code").notNull(),
    state: text("state").notNull().default("workbench"),
    sonarIssues: jsonb("sonar_issues").$type<JsonValue>(),
    mergedInto: text("merged_into"),
    /** Order of acceptance, so the workbench rebuilds in the same order. */
    seq: integer("seq").notNull().default(0),
    /** The whole workbench file as it was right after this test was accepted. */
    snapshot: text("snapshot"),
    /** The mutant this test was written to catch, for the merge check. */
    mutantId: uuid("mutant_id"),
    createdAt: createdAt(),
  },
  (t) => [index("tests_service_state").on(t.serviceId, t.state)],
);

export const analyses = pgTable("analyses", {
  id: id(),
  runId: uuid("run_id")
    .notNull()
    .references(() => runs.id),
  jobId: uuid("job_id").references(() => jobs.id),
  source: text("source").notNull(),
  verdict: text("verdict").notNull(),
  summary: text("summary").notNull(),
  intentQuestion: text("intent_question").notNull(),
  reasoning: text("reasoning").notNull(),
  lines: jsonb("lines").$type<{ file: string; line: number }[]>().notNull().default([]),
  suggestedFix: text("suggested_fix").notNull().default(""),
  provingTestId: uuid("proving_test_id").references(() => tests.id),
  dismissed: boolean("dismissed").notNull().default(false),
  createdAt: createdAt(),
});

export const prComments = pgTable(
  "pr_comments",
  {
    id: id(),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id),
    prNumber: integer("pr_number").notNull(),
    githubCommentId: bigint("github_comment_id", { mode: "number" }),
    body: text("body").notNull(),
    /** Head SHA Saboteur last ran on, so unchanged PRs are skipped (docs/04 4.1). */
    lastRunHeadSha: text("last_run_head_sha"),
    updatedAt: ts("updated_at").defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("pr_comments_repo_pr").on(t.repositoryId, t.prNumber)],
);

export const events = pgTable(
  "events",
  {
    id: id(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id),
    at: ts("at").notNull().defaultNow(),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<JsonValue>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("events_run_at").on(t.runId, t.at)],
);

export const commands = pgTable(
  "commands",
  {
    id: id(),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id),
    type: text("type").notNull(),
    payload: jsonb("payload").$type<JsonValue>().notNull().default({}),
    status: text("status").notNull().default("pending"),
    pickedAt: ts("picked_at"),
    doneAt: ts("done_at"),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [index("commands_status").on(t.status)],
);

export const mutantVerdicts = pgTable(
  "mutant_verdicts",
  {
    id: id(),
    repositoryId: uuid("repository_id")
      .notNull()
      .references(() => repositories.id),
    fingerprint: text("fingerprint").notNull(),
    verdict: text("verdict").notNull(),
    jobId: uuid("job_id").references(() => jobs.id),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("mutant_verdicts_repo_fp").on(t.repositoryId, t.fingerprint)],
);

export const aiResponses = pgTable("ai_responses", {
  requestHash: text("request_hash").primaryKey(),
  role: text("role").notNull(),
  response: jsonb("response").$type<JsonValue>().notNull(),
  createdAt: createdAt(),
});

export const workerHeartbeats = pgTable("worker_heartbeats", {
  workerId: text("worker_id").primaryKey(),
  at: ts("at").notNull().defaultNow(),
  runId: uuid("run_id"),
});

/**
 * Omega's durable task journal (one row per idempotency key). Omega's own run tables keep their
 * own names; this one is ours because Omega ships no PostgreSQL journal store for durable tasks.
 */
export const omegaTaskJournal = pgTable(
  "saboteur_task_journal",
  {
    idempotencyKey: text("idempotency_key").primaryKey(),
    taskId: text("task_id").notNull(),
    epochId: text("epoch_id").notNull(),
    record: jsonb("record").$type<JsonValue>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("task_journal_task_epoch").on(t.taskId, t.epochId)],
);
