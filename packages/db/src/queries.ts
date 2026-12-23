import { and, asc, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { JsonValue, RepoSettings } from "@saboteur/shared";
import type { Db } from "./client.ts";
import * as s from "./schema.ts";

type Insert<T extends { $inferInsert: unknown }> = T["$inferInsert"];

function one<T>(rows: T[], what: string): T {
  const row = rows[0];
  if (!row) throw new Error(`expected a ${what} row`);
  return row;
}

// ---- repositories, runs, targets -------------------------------------------------------------

export async function getUser(db: Db, id: string) {
  const [row] = await db.select().from(s.users).where(eq(s.users.id, id));
  return row ?? null;
}

export async function getActiveRepository(db: Db) {
  const [row] = await db.select().from(s.repositories).where(eq(s.repositories.active, true)).limit(1);
  return row ?? null;
}

export async function getRepository(db: Db, id: string) {
  const [row] = await db.select().from(s.repositories).where(eq(s.repositories.id, id));
  return row ?? null;
}

/** Advances only when a main target completes, so an interrupted run skips nothing (docs/03 3.8). */
export async function setLastScannedMainSha(db: Db, repositoryId: string, sha: string) {
  await db.update(s.repositories).set({ lastScannedMainSha: sha }).where(eq(s.repositories.id, repositoryId));
}

export async function createRun(db: Db, values: Insert<typeof s.runs>) {
  return one(await db.insert(s.runs).values(values).returning(), "run");
}

export async function getRun(db: Db, id: string) {
  const [row] = await db.select().from(s.runs).where(eq(s.runs.id, id));
  return row ?? null;
}

export async function updateRun(db: Db, id: string, patch: Partial<Insert<typeof s.runs>>) {
  await db.update(s.runs).set(patch).where(eq(s.runs.id, id));
}

const FINISHED_RUN = ["complete", "partial", "failed", "stopped"];

/** The oldest run that was started but never finished: what a restarted worker resumes. */
export async function findUnfinishedRun(db: Db, repositoryId: string) {
  const [row] = await db
    .select()
    .from(s.runs)
    .where(and(eq(s.runs.repositoryId, repositoryId), notInArray(s.runs.status, FINISHED_RUN)))
    .orderBy(asc(s.runs.createdAt))
    .limit(1);
  return row ?? null;
}

export async function hasQueuedRun(db: Db, repositoryId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: s.runs.id })
    .from(s.runs)
    .where(and(eq(s.runs.repositoryId, repositoryId), eq(s.runs.status, "queued")))
    .limit(1);
  return Boolean(row);
}

export async function latestRun(db: Db, repositoryId: string) {
  const [row] = await db
    .select()
    .from(s.runs)
    .where(eq(s.runs.repositoryId, repositoryId))
    .orderBy(desc(s.runs.createdAt))
    .limit(1);
  return row ?? null;
}

export async function createTarget(db: Db, values: Insert<typeof s.targets>) {
  return one(await db.insert(s.targets).values(values).returning(), "target");
}

export async function getTarget(db: Db, id: string) {
  const [row] = await db.select().from(s.targets).where(eq(s.targets.id, id));
  return row ?? null;
}

export async function updateTarget(db: Db, id: string, patch: Partial<Insert<typeof s.targets>>) {
  await db.update(s.targets).set(patch).where(eq(s.targets.id, id));
}

export async function listTargets(db: Db, runId: string) {
  return db.select().from(s.targets).where(eq(s.targets.runId, runId)).orderBy(asc(s.targets.createdAt));
}

// ---- services, mutants -----------------------------------------------------------------------

export async function upsertService(db: Db, values: Insert<typeof s.services>) {
  const [row] = await db
    .insert(s.services)
    .values(values)
    .onConflictDoUpdate({
      target: [s.services.targetId, s.services.path],
      set: { category: values.category },
    })
    .returning();
  return one(row ? [row] : [], "service");
}

export async function updateService(db: Db, id: string, patch: Partial<Insert<typeof s.services>>) {
  await db.update(s.services).set(patch).where(eq(s.services.id, id));
}

export async function listServices(db: Db, targetId: string) {
  return db.select().from(s.services).where(eq(s.services.targetId, targetId)).orderBy(asc(s.services.path));
}

/** Insert scanned mutants; a re-scan after a crash keeps rows already saved (same stryker id). */
export async function insertMutants(db: Db, rows: Insert<typeof s.mutants>[]) {
  if (rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 500) {
    await db
      .insert(s.mutants)
      .values(rows.slice(i, i + 500))
      .onConflictDoNothing({ target: [s.mutants.serviceId, s.mutants.strykerId] });
  }
}

export async function listMutants(db: Db, serviceId: string) {
  return db.select().from(s.mutants).where(eq(s.mutants.serviceId, serviceId)).orderBy(asc(s.mutants.line));
}

export async function getMutantsByIds(db: Db, ids: string[]) {
  if (ids.length === 0) return [];
  return db.select().from(s.mutants).where(inArray(s.mutants.id, ids));
}

export async function setMutantSkip(db: Db, id: string, skipReason: string | null) {
  await db.update(s.mutants).set({ skipReason }).where(eq(s.mutants.id, id));
}

// ---- jobs, attempts, tests -------------------------------------------------------------------

export async function insertJobs(db: Db, rows: Insert<typeof s.jobs>[]) {
  if (rows.length === 0) return [];
  return db.insert(s.jobs).values(rows).returning();
}

export async function listJobs(db: Db, targetId: string) {
  return db.select().from(s.jobs).where(eq(s.jobs.targetId, targetId)).orderBy(asc(s.jobs.createdAt));
}

export async function getJob(db: Db, id: string) {
  const [row] = await db.select().from(s.jobs).where(eq(s.jobs.id, id));
  return row ?? null;
}

export async function updateJob(db: Db, id: string, patch: Partial<Insert<typeof s.jobs>>) {
  await db
    .update(s.jobs)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(s.jobs.id, id));
}

/** Jobs left at the start of a resume: `in_progress` goes back to `pending` (an interrupted try is not counted). */
export async function requeueInterruptedJobs(db: Db, targetId: string) {
  await db
    .update(s.jobs)
    .set({ status: "pending", updatedAt: new Date() })
    .where(and(eq(s.jobs.targetId, targetId), eq(s.jobs.status, "in_progress")));
}

export async function insertAttempt(db: Db, values: Insert<typeof s.attempts>) {
  return one(await db.insert(s.attempts).values(values).returning(), "attempt");
}

export async function updateAttempt(db: Db, id: string, patch: Partial<Insert<typeof s.attempts>>) {
  await db.update(s.attempts).set(patch).where(eq(s.attempts.id, id));
}

export async function listAttempts(db: Db, jobId: string) {
  return db.select().from(s.attempts).where(eq(s.attempts.jobId, jobId)).orderBy(asc(s.attempts.createdAt));
}

/** Attempts that never ended: the run died mid-try. They are marked not counted on resume. */
export async function closeOpenAttempts(db: Db, jobIds: string[]) {
  if (jobIds.length === 0) return;
  await db
    .update(s.attempts)
    .set({ counted: false, endedAt: new Date(), reasonCode: "interrupted" })
    .where(and(inArray(s.attempts.jobId, jobIds), isNull(s.attempts.endedAt)));
}

export async function insertTest(db: Db, values: Insert<typeof s.tests>) {
  const [{ next } = { next: 1 }] = await db
    .select({ next: sql<number>`coalesce(max(${s.tests.seq}), 0) + 1` })
    .from(s.tests)
    .where(eq(s.tests.serviceId, values.serviceId));
  return one(await db.insert(s.tests).values({ seq: Number(next), ...values }).returning(), "test");
}

export async function updateTest(db: Db, id: string, patch: Partial<Insert<typeof s.tests>>) {
  await db.update(s.tests).set(patch).where(eq(s.tests.id, id));
}

export async function getTest(db: Db, id: string) {
  const [row] = await db.select().from(s.tests).where(eq(s.tests.id, id));
  return row ?? null;
}

export async function listTests(db: Db, filter: { targetId?: string; serviceId?: string; states?: string[] }) {
  const conds = [];
  if (filter.targetId) conds.push(eq(s.tests.targetId, filter.targetId));
  if (filter.serviceId) conds.push(eq(s.tests.serviceId, filter.serviceId));
  if (filter.states) conds.push(inArray(s.tests.state, filter.states));
  return db
    .select()
    .from(s.tests)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(s.tests.seq));
}

// ---- run-wide reads for the report -----------------------------------------------------------

export async function listServicesForRun(db: Db, runId: string) {
  const rows = await db
    .select({ service: s.services, target: s.targets })
    .from(s.services)
    .innerJoin(s.targets, eq(s.services.targetId, s.targets.id))
    .where(eq(s.targets.runId, runId))
    .orderBy(asc(s.targets.createdAt), asc(s.services.path));
  return rows;
}

export async function listJobsForRun(db: Db, runId: string) {
  const rows = await db
    .select({ job: s.jobs, service: s.services, target: s.targets })
    .from(s.jobs)
    .innerJoin(s.services, eq(s.jobs.serviceId, s.services.id))
    .innerJoin(s.targets, eq(s.jobs.targetId, s.targets.id))
    .where(eq(s.targets.runId, runId))
    .orderBy(asc(s.jobs.createdAt));
  return rows;
}

export async function listTestsForRun(db: Db, runId: string) {
  const rows = await db
    .select({ test: s.tests, service: s.services, target: s.targets })
    .from(s.tests)
    .innerJoin(s.services, eq(s.tests.serviceId, s.services.id))
    .innerJoin(s.targets, eq(s.tests.targetId, s.targets.id))
    .where(eq(s.targets.runId, runId))
    .orderBy(asc(s.tests.createdAt));
  return rows;
}

/** How many mutants were skipped, by reason, so the headline percentage is honest (ADR-0012). */
export async function countSkippedMutants(db: Db, runId: string) {
  const result = await db.execute(sql`
    select m.skip_reason as reason, count(*)::int as n
    from mutants m
    join services sv on sv.id = m.service_id
    join targets t on t.id = sv.target_id
    where t.run_id = ${runId} and m.skip_reason is not null
    group by m.skip_reason`);
  const out: Record<string, number> = { noise: 0, same_line: 0, remembered_verdict: 0 };
  for (const row of result.rows as { reason: string; n: number }[]) out[row.reason] = Number(row.n);
  return out;
}

/** The attempts of every job of a run, newest last, for the Reporter's view of the journal. */
export async function listAttemptsForRun(db: Db, runId: string) {
  const rows = await db
    .select({ attempt: s.attempts })
    .from(s.attempts)
    .innerJoin(s.jobs, eq(s.attempts.jobId, s.jobs.id))
    .innerJoin(s.targets, eq(s.jobs.targetId, s.targets.id))
    .where(eq(s.targets.runId, runId))
    .orderBy(asc(s.attempts.createdAt));
  return rows.map((r) => r.attempt);
}

/** Tests Saboteur merged into a PR on earlier nights, to be re-run when the PR gets new commits (docs/04 4.5). */
export async function listEarlierMergedPrTests(db: Db, repositoryId: string, prNumber: number, excludeRunId: string) {
  return db
    .select({ test: s.tests, service: s.services })
    .from(s.tests)
    .innerJoin(s.services, eq(s.tests.serviceId, s.services.id))
    .innerJoin(s.targets, eq(s.tests.targetId, s.targets.id))
    .innerJoin(s.runs, eq(s.targets.runId, s.runs.id))
    .where(
      and(
        eq(s.runs.repositoryId, repositoryId),
        eq(s.targets.kind, "pr"),
        eq(s.targets.prNumber, prNumber),
        eq(s.tests.state, "merged"),
        sql`${s.runs.id} <> ${excludeRunId}`,
      ),
    )
    .orderBy(asc(s.tests.createdAt));
}

/** Accepted tests that could not be merged and are not yet in a "Create PR" branch (docs/07 7.4). */
export async function listUnmergedForRepo(db: Db, repositoryId: string) {
  return db
    .select({ test: s.tests, service: s.services })
    .from(s.tests)
    .innerJoin(s.services, eq(s.tests.serviceId, s.services.id))
    .innerJoin(s.targets, eq(s.tests.targetId, s.targets.id))
    .innerJoin(s.runs, eq(s.targets.runId, s.runs.id))
    .where(and(eq(s.runs.repositoryId, repositoryId), eq(s.tests.state, "unmerged"), isNull(s.tests.mergedInto)))
    .orderBy(asc(s.tests.createdAt), asc(s.tests.seq));
}

export async function getAnalysis(db: Db, id: string) {
  const [row] = await db.select().from(s.analyses).where(eq(s.analyses.id, id));
  return row ?? null;
}

/** Request a stop. The worker notices at its next check and the run goes to wrap-up. */
export async function requestStop(db: Db, runId: string) {
  await db.update(s.runs).set({ stopRequested: true }).where(eq(s.runs.id, runId));
}

/** After a crash the real test files may be gone: merged tests of an unfinished target merge again. */
export async function resetMergedTests(db: Db, targetId: string) {
  await db.update(s.tests).set({ state: "workbench", mergedInto: null }).where(and(eq(s.tests.targetId, targetId), eq(s.tests.state, "merged")));
}

// ---- analyses, comments, verdicts ------------------------------------------------------------

export async function insertAnalysis(db: Db, values: Insert<typeof s.analyses>) {
  return one(await db.insert(s.analyses).values(values).returning(), "analysis");
}

export async function listAnalyses(db: Db, runId: string) {
  return db.select().from(s.analyses).where(eq(s.analyses.runId, runId)).orderBy(asc(s.analyses.createdAt));
}

export async function dismissAnalysis(db: Db, id: string) {
  await db.update(s.analyses).set({ dismissed: true }).where(eq(s.analyses.id, id));
}

export async function getPrComment(db: Db, repositoryId: string, prNumber: number) {
  const [row] = await db
    .select()
    .from(s.prComments)
    .where(and(eq(s.prComments.repositoryId, repositoryId), eq(s.prComments.prNumber, prNumber)));
  return row ?? null;
}

export async function upsertPrComment(db: Db, values: Insert<typeof s.prComments>) {
  const patch: Partial<Insert<typeof s.prComments>> = { body: values.body, updatedAt: new Date() };
  if (values.githubCommentId !== undefined) patch.githubCommentId = values.githubCommentId;
  if (values.lastRunHeadSha !== undefined) patch.lastRunHeadSha = values.lastRunHeadSha;
  await db
    .insert(s.prComments)
    .values(values)
    .onConflictDoUpdate({ target: [s.prComments.repositoryId, s.prComments.prNumber], set: patch });
}

export async function rememberVerdict(
  db: Db,
  values: { repositoryId: string; fingerprint: string; verdict: string; jobId?: string },
) {
  await db.insert(s.mutantVerdicts).values(values).onConflictDoNothing();
}

export async function listVerdictFingerprints(db: Db, repositoryId: string): Promise<Set<string>> {
  const rows = await db
    .select({ fingerprint: s.mutantVerdicts.fingerprint })
    .from(s.mutantVerdicts)
    .where(eq(s.mutantVerdicts.repositoryId, repositoryId));
  return new Set(rows.map((r) => r.fingerprint));
}

// ---- events ----------------------------------------------------------------------------------

export async function appendEvent(db: Db, runId: string, type: string, payload: JsonValue = {}) {
  const [row] = await db.insert(s.events).values({ runId, type, payload }).returning();
  return one(row ? [row] : [], "event");
}

export async function listEvents(db: Db, runId: string) {
  return db.select().from(s.events).where(eq(s.events.runId, runId)).orderBy(asc(s.events.at), asc(s.events.createdAt));
}

/** SonarQube's last quality gate answer per target of a run: "main" or the pull request number. */
export async function sonarGates(db: Db, runId: string): Promise<Record<string, string>> {
  const rows = await db
    .select({ payload: s.events.payload, kind: s.targets.kind, prNumber: s.targets.prNumber })
    .from(s.events)
    .innerJoin(s.targets, and(eq(s.targets.runId, s.events.runId), sql`${s.targets.id}::text = ${s.events.payload}->>'targetId'`))
    .where(and(eq(s.events.runId, runId), eq(s.events.type, "sonar.gate")))
    .orderBy(asc(s.events.at), asc(s.events.createdAt));
  const gates: Record<string, string> = {};
  for (const r of rows) gates[r.kind === "main" ? "main" : String(r.prNumber)] = String((r.payload as { status?: unknown }).status);
  return gates;
}

/** When each target of a run was worked on: from its first start to the last thing said about it. */
export async function targetSpans(db: Db, runId: string): Promise<{ kind: string; start: string; end: string; wrapup: string | null }[]> {
  const about = sql`(${s.targets.id}::text = ${s.events.payload}->>'targetId' or (${s.targets.kind} = 'pr' and ${s.targets.prNumber}::text = ${s.events.payload}->>'pr'))`;
  const rows = await db
    .select({ id: s.targets.id, kind: s.targets.kind, type: s.events.type, at: s.events.at })
    .from(s.events)
    .innerJoin(s.targets, and(eq(s.targets.runId, s.events.runId), about))
    .where(eq(s.events.runId, runId))
    .orderBy(asc(s.events.at), asc(s.events.createdAt));
  const spans = new Map<string, { kind: string; start: string; end: string; wrapup: string | null }>();
  for (const r of rows) {
    const at = r.at.toISOString();
    const span = spans.get(r.id);
    if (span) {
      span.end = at;
      if (r.type === "target.wrapup") span.wrapup ??= at;
    } else if (r.type === "target.started") spans.set(r.id, { kind: r.kind, start: at, end: at, wrapup: null });
  }
  return [...spans.values()];
}

// ---- commands --------------------------------------------------------------------------------

export async function enqueueCommand(
  db: Db,
  values: { repositoryId: string; type: string; payload?: JsonValue },
) {
  const row = one(await db.insert(s.commands).values(values).returning(), "command");
  // Wake the worker; it also polls, so a missed notification only delays by a few seconds.
  await db.execute(sql`select pg_notify('saboteur_commands', ${row.id})`);
  return row;
}

/** Atomically take the oldest pending command. Two workers never get the same row. */
export async function claimNextCommand(db: Db) {
  const result = await db.execute(sql`
    update commands set status = 'picked', picked_at = now()
    where id = (
      select id from commands where status = 'pending'
      order by created_at for update skip locked limit 1
    )
    returning id, repository_id, type, payload`);
  const row = result.rows[0] as
    | { id: string; repository_id: string; type: string; payload: JsonValue }
    | undefined;
  if (!row) return null;
  return { id: row.id, repositoryId: row.repository_id, type: row.type, payload: row.payload };
}

export async function finishCommand(db: Db, id: string, error?: string) {
  await db
    .update(s.commands)
    .set({ status: error ? "failed" : "done", doneAt: new Date(), error: error ?? null })
    .where(eq(s.commands.id, id));
}

/** A command picked by a worker that then died is put back, so no click is lost. */
export async function releasePickedCommands(db: Db) {
  await db.update(s.commands).set({ status: "pending", pickedAt: null }).where(eq(s.commands.status, "picked"));
}

// ---- heartbeat, ai cache ---------------------------------------------------------------------

export async function writeHeartbeat(db: Db, workerId: string, runId: string | null) {
  await db
    .insert(s.workerHeartbeats)
    .values({ workerId, runId, at: new Date() })
    .onConflictDoUpdate({ target: s.workerHeartbeats.workerId, set: { at: new Date(), runId } });
}

export async function getAiResponse(db: Db, requestHash: string) {
  const [row] = await db.select().from(s.aiResponses).where(eq(s.aiResponses.requestHash, requestHash));
  return row ?? null;
}

export async function putAiResponse(db: Db, requestHash: string, role: string, response: JsonValue) {
  await db.insert(s.aiResponses).values({ requestHash, role, response }).onConflictDoNothing();
}

// ---- web app ---------------------------------------------------------------------------------
// What the dashboard reads and writes (docs/07). The web never runs jobs: it reads the journal
// and writes `commands`.

/** Sign-in: one row per GitHub account; a new sign-in replaces the stored (encrypted) token. */
export async function upsertUser(db: Db, values: { githubId: number; login: string; accessToken: string }) {
  const rows = await db
    .insert(s.users)
    .values(values)
    .onConflictDoUpdate({ target: s.users.githubId, set: { login: values.login, accessToken: values.accessToken } })
    .returning();
  return one(rows, "user");
}

export async function getUserByGithubId(db: Db, githubId: number) {
  const [row] = await db.select().from(s.users).where(eq(s.users.githubId, githubId));
  return row ?? null;
}

/** The user's monitored repository, if any. */
export async function getActiveRepositoryForUser(db: Db, userId: string) {
  const [row] = await db
    .select()
    .from(s.repositories)
    .where(and(eq(s.repositories.userId, userId), eq(s.repositories.active, true)))
    .limit(1);
  return row ?? null;
}

/**
 * Picks the one repository to monitor (one user, one repository: docs/01). Every other
 * repository is switched off; picking one again later keeps its history and settings.
 */
export async function chooseRepository(
  db: Db,
  values: { userId: string; owner: string; name: string; defaultBranch: string },
) {
  return db.transaction(async (tx) => {
    await tx.update(s.repositories).set({ active: false }).where(eq(s.repositories.active, true));
    const rows = await tx
      .insert(s.repositories)
      .values({ ...values, active: true })
      .onConflictDoUpdate({
        target: [s.repositories.owner, s.repositories.name],
        set: { userId: values.userId, defaultBranch: values.defaultBranch, active: true },
      })
      .returning();
    return one(rows, "repository");
  });
}

export async function updateRepositorySettings(db: Db, id: string, settings: Partial<RepoSettings>) {
  await db.update(s.repositories).set({ settings }).where(eq(s.repositories.id, id));
}

/**
 * Past runs, newest first. Only the report's headline and per-service catch counts come along
 * (for the skyline on each row), not the whole report body.
 */
export interface RunHeadline {
  before: number | null;
  after: number | null;
  testsAddedMain: number;
  testsAddedPrs: number;
  realBugs: number;
  prsStrengthened: number;
}

export interface SkylineService {
  total: number;
  before: number;
  after: number;
}

export async function listRuns(db: Db, repositoryId: string, limit = 50) {
  return db
    .select({
      id: s.runs.id,
      trigger: s.runs.trigger,
      status: s.runs.status,
      startedAt: s.runs.startedAt,
      endedAt: s.runs.endedAt,
      createdAt: s.runs.createdAt,
      hasReport: sql<boolean>`${s.runs.report} is not null`,
      headline: sql<RunHeadline | null>`${s.runs.report} -> 'headline'`,
      skyline: sql<SkylineService[] | null>`(
        select jsonb_agg(jsonb_build_object('total', x->'mutantsTotal', 'before', x->'caughtBefore', 'after', x->'caughtAfter'))
        from jsonb_array_elements(${s.runs.report} -> 'services') x
      )`,
    })
    .from(s.runs)
    .where(eq(s.runs.repositoryId, repositoryId))
    .orderBy(desc(s.runs.createdAt))
    .limit(limit);
}

/** The newest run that has a report: what Home shows when nothing is running. */
export async function latestReportedRun(db: Db, repositoryId: string) {
  const [row] = await db
    .select()
    .from(s.runs)
    .where(and(eq(s.runs.repositoryId, repositoryId), sql`${s.runs.report} is not null`))
    .orderBy(desc(s.runs.createdAt))
    .limit(1);
  return row ?? null;
}

/** The run that is going now (queued counts: the worker is about to start it). */
export async function activeRun(db: Db, repositoryId: string) {
  return findUnfinishedRun(db, repositoryId);
}

/** The newest heartbeat of any worker. The dashboard shows the worker as down after 30 s. */
export async function latestHeartbeat(db: Db) {
  const [row] = await db.select().from(s.workerHeartbeats).orderBy(desc(s.workerHeartbeats.at)).limit(1);
  return row ?? null;
}

/** The database's clock, which gives every event its time. */
export async function databaseTime(db: Db): Promise<Date> {
  const [row] = await db.select({ ms: sql`extract(epoch from clock_timestamp()) * 1000`.mapWith(Number) }).from(sql`(select 1) as one`);
  return new Date(one(row ? [row] : [], "time").ms);
}

/** The newest events of a run, newest first; `after` returns only those later than it. */
export async function recentEvents(db: Db, runId: string, limit = 40, after?: Date) {
  const where = after ? and(eq(s.events.runId, runId), sql`${s.events.at} > ${after}`) : eq(s.events.runId, runId);
  return db.select().from(s.events).where(where).orderBy(desc(s.events.at), desc(s.events.createdAt)).limit(limit);
}

/**
 * What the live view shows: the job being worked now, its service and target, its planted
 * bug(s) and its newest try (docs/07 7.2 "Live run").
 */
export async function currentJob(db: Db, runId: string) {
  const [row] = await db
    .select({ job: s.jobs, service: s.services, target: s.targets })
    .from(s.jobs)
    .innerJoin(s.targets, eq(s.jobs.targetId, s.targets.id))
    .innerJoin(s.services, eq(s.jobs.serviceId, s.services.id))
    .where(and(eq(s.targets.runId, runId), eq(s.jobs.status, "in_progress")))
    .orderBy(desc(s.jobs.updatedAt))
    .limit(1);
  if (!row) return null;
  const mutants = await getMutantsByIds(db, row.job.mutantIds);
  const [attempt] = await db
    .select()
    .from(s.attempts)
    .where(eq(s.attempts.jobId, row.job.id))
    .orderBy(desc(s.attempts.createdAt))
    .limit(1);
  return { ...row, mutants, attempt: attempt ?? null };
}

/** Job counts by status for one run, for the live view's progress line. */
export async function jobCounts(db: Db, runId: string): Promise<Record<string, number>> {
  const rows = await db
    .select({ status: s.jobs.status, n: sql<number>`count(*)::int` })
    .from(s.jobs)
    .innerJoin(s.targets, eq(s.jobs.targetId, s.targets.id))
    .where(eq(s.targets.runId, runId))
    .groupBy(s.jobs.status);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}

/** Commands still waiting for the worker, so a button can show "sent". */
export async function listOpenCommands(db: Db, repositoryId: string) {
  return db
    .select()
    .from(s.commands)
    .where(and(eq(s.commands.repositoryId, repositoryId), inArray(s.commands.status, ["pending", "picked"])))
    .orderBy(asc(s.commands.createdAt));
}

/** The newest commands, done or not, so the dashboard can show what failed. */
export async function listRecentCommands(db: Db, repositoryId: string, limit = 10) {
  return db
    .select()
    .from(s.commands)
    .where(eq(s.commands.repositoryId, repositoryId))
    .orderBy(desc(s.commands.createdAt))
    .limit(limit);
}
