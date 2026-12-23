import * as Q from "@saboteur/db";
import type { Attention, BugCard, JsonValue, PrChip, Report, ServiceTile } from "@saboteur/shared";
import { MAX_BODY_LENGTH } from "../github/client.ts";
import { describeBug } from "../mutants/realistic.ts";

// The morning report (docs/07-report-and-dashboard.md 7.1). Every number comes straight from the
// database; the Reporter only adds captions and patterns afterwards.

export type { Attention, BugCard, PrChip, Report, ServiceTile, TestEntry } from "@saboteur/shared";

const inCode = (text: string): string => `\`${text}\``;

const TIMELINE_TYPES = new Set([
  "run.started",
  "scan.started",
  "scan.done",
  "target.started",
  "target.wrapup",
  "baseline.failed",
  "worker.resumed",
  "push.done",
  "pr.opened",
  "run.finished",
]);

const pct = (n: number, d: number): number | null => (d > 0 ? Math.round((n / d) * 100) : null);
const targetLabel = (kind: string, pr: number | null): string => (kind === "main" ? "main" : `PR #${pr}`);

/** `ending` is how a run that is still open is about to end: its status is saved after its report. */
export async function buildReport(db: Q.Db, runId: string, ending: { status?: string; endedAt?: Date } = {}): Promise<Report> {
  const saved = await Q.getRun(db, runId);
  if (!saved) throw new Error(`run ${runId} not found`);
  const run = { ...saved, ...ending };
  const repo = await Q.getRepository(db, run.repositoryId);
  const repoName = repo ? `${repo.owner}/${repo.name}` : "";
  const targets = await Q.listTargets(db, runId);
  const serviceRows = await Q.listServicesForRun(db, runId);
  const jobRows = await Q.listJobsForRun(db, runId);
  const testRows = await Q.listTestsForRun(db, runId);
  const analyses = await Q.listAnalyses(db, runId);
  const events = await Q.listEvents(db, runId);

  // Which bug each merged test catches.
  const mutantIds = [...new Set(testRows.map((t) => t.test.mutantId).filter((id): id is string => Boolean(id)))];
  const mutants = new Map((await Q.getMutantsByIds(db, mutantIds)).map((m) => [m.id, m]));
  const catches = (id: string | null): string => {
    const m = id ? mutants.get(id) : undefined;
    return m ? describeBug(m, inCode) : "a planted bug";
  };

  const services: ServiceTile[] = serviceRows.map(({ service, target }) => ({
    target: target.kind === "main" ? "main" : (target.prNumber ?? 0),
    path: service.path,
    category: service.category,
    mutantsTotal: service.mutantsTotal,
    caughtBefore: service.caughtBefore,
    caughtAfter: service.caughtAfter,
    sonarStatus: service.sonarStatus,
    tests: testRows
      .filter((t) => t.test.serviceId === service.id && ["merged", "unmerged"].includes(t.test.state))
      .map((t) => ({ testId: t.test.id, name: t.test.name, catches: catches(t.test.mutantId), state: t.test.state })),
  }));

  const jobTarget = new Map(jobRows.map((j) => [j.job.id, j.target]));
  const testById = new Map(testRows.map((t) => [t.test.id, t]));
  const bugs: BugCard[] = analyses
    .filter((a) => a.verdict !== "bad_test")
    .map((a) => {
      const proof = a.provingTestId ? testById.get(a.provingTestId) : undefined;
      // A reviewer's finding has no job of its own; its proving test knows the pull request.
      const target = (a.jobId ? jobTarget.get(a.jobId) : undefined) ?? proof?.target;
      return {
        analysisId: a.id,
        source: target?.kind === "pr" ? "pr" : "main",
        prNumber: target?.prNumber ?? null,
        verdict: a.verdict,
        summary: a.summary,
        intentQuestion: a.intentQuestion,
        reasoning: a.reasoning,
        suggestedFix: a.suggestedFix,
        lines: a.lines,
        provingTest: proof?.test.code ?? null,
        dismissed: a.dismissed,
      };
    });
  const openBugs = bugs.filter((b) => !b.dismissed);

  const merged = testRows.filter((t) => t.test.state === "merged");
  const prTargets = targets.filter((t) => t.kind === "pr");
  const prs: PrChip[] = prTargets.map((t) => ({
    number: t.prNumber ?? 0,
    status: t.status,
    testsAdded: merged.filter((x) => x.target.id === t.id).length,
    realBugs: openBugs.filter((b) => b.prNumber === t.prNumber).length,
    skipReason: t.skipReason,
    url: `https://github.com/${repoName}/pull/${t.prNumber}`,
  }));

  const attention: Attention = {
    parked: jobRows
      .filter((j) => j.job.status === "parked")
      .map((j) => ({ jobId: j.job.id, service: j.service.path, reason: j.job.outcomeReason ?? "unknown", target: targetLabel(j.target.kind, j.target.prNumber) })),
    possiblyUncatchable: jobRows
      .filter((j) => j.job.status === "possibly_uncatchable")
      .map((j) => ({ jobId: j.job.id, service: j.service.path, reason: j.job.outcomeReason ?? "", target: targetLabel(j.target.kind, j.target.prNumber) })),
    unmerged: testRows
      .filter((t) => t.test.state === "unmerged")
      .map((t) => ({
        testId: t.test.id,
        service: t.service.path,
        test: t.test.name,
        reason: t.test.sonarIssues ? "SonarQube flagged it" : "could not be merged into the real test file",
      })),
    pushFailed: targets.filter((t) => t.pendingPatch).map((t) => ({ targetId: t.id, target: targetLabel(t.kind, t.prNumber), branch: t.branch })),
    baselineFailed: targets
      .filter((t) => t.status === "baseline_failed")
      .map((t) => ({ target: targetLabel(t.kind, t.prNumber), reason: t.skipReason })),
    sonarUnavailable: serviceRows
      .filter(({ service }) => service.sonarStatus === "pending" && testRows.some((t) => t.test.serviceId === service.id))
      .map(({ service }) => service.path),
  };
  const attentionCount =
    attention.parked.length +
    attention.possiblyUncatchable.length +
    attention.unmerged.length +
    attention.pushFailed.length +
    attention.baselineFailed.length;

  const total = serviceRows.reduce((n, r) => n + r.service.mutantsTotal, 0);
  const before = serviceRows.reduce((n, r) => n + r.service.caughtBefore, 0);
  const after = serviceRows.reduce((n, r) => n + r.service.caughtAfter, 0);
  const mainTarget = targets.find((t) => t.kind === "main");

  const started = run.startedAt;
  const ended = run.endedAt;
  return {
    runId,
    repository: repoName,
    status: run.status,
    trigger: run.trigger,
    startedAt: started?.toISOString() ?? null,
    endedAt: ended?.toISOString() ?? null,
    durationMinutes: started && ended ? Math.round((ended.getTime() - started.getTime()) / 60_000) : null,
    headline: {
      before: pct(before, total),
      after: pct(after, total),
      testsAddedMain: merged.filter((t) => t.target.kind === "main").length,
      testsAddedPrs: merged.filter((t) => t.target.kind === "pr").length,
      realBugs: openBugs.length,
      prsStrengthened: prs.filter((p) => p.status === "pushed").length,
    },
    bugs,
    services,
    prs,
    skipped: await Q.countSkippedMutants(db, runId),
    attention,
    attentionCount,
    mainPrUrl: mainTarget?.prUrl ?? null,
    timeline: events
      .filter((e) => TIMELINE_TYPES.has(e.type))
      .map((e) => ({
        at: e.at.toISOString(),
        type: e.type,
        detail:
          typeof e.payload === "object" && e.payload && !Array.isArray(e.payload)
            ? String((e.payload as Record<string, JsonValue>).kind ?? (e.payload as Record<string, JsonValue>).category ?? "") || null
            : null,
      })),
  };
}

// ---- Markdown --------------------------------------------------------------------------------

/** Main's pull request speaks of main's files only: the open pull requests have their own comments. */
function headlineSentence(r: Report): string {
  const main = r.services.filter((s) => s.target === "main");
  const sum = (key: "mutantsTotal" | "caughtBefore" | "caughtAfter") => main.reduce((n, s) => n + s[key], 0);
  const before = pct(sum("caughtBefore"), sum("mutantsTotal"));
  const after = pct(sum("caughtAfter"), sum("mutantsTotal"));
  if (after === null) return "Nothing was scanned tonight.";
  // The percentage says nothing about files the night didn't reach.
  const checked = new Set(main.filter((s) => s.mutantsTotal > 0).map((s) => s.path)).size;
  const files = checked === 1 ? "one file" : `${checked} files`;
  const where = `the bugs planted in the ${files} checked tonight`;
  return before === null || before === after
    ? `Your tests catch **${after}%** of ${where}.`
    : `Your tests now catch **${after}%** of ${where}, up from **${before}%**.`;
}

function skippedLine(r: Report): string {
  const { noise = 0, same_line = 0, remembered_verdict = 0 } = r.skipped;
  const parts = [
    noise ? `${noise} as noise (logging, timeouts, messages)` : "",
    same_line ? `${same_line} as a second bug on the same line` : "",
    remembered_verdict ? `${remembered_verdict} because of an earlier verdict` : "",
  ].filter(Boolean);
  return parts.length ? `Left out of the percentage: ${parts.join(", ")}.` : "";
}

/** The compact version of the headline and tiles for the main PR description (docs/07 7.1). */
export function renderMainPrBody(r: Report, reportUrl: string | null, sonarGate: string | null = null): string {
  const full = mainPrBody(r, reportUrl, sonarGate, true);
  return full.length <= MAX_BODY_LENGTH ? full : mainPrBody(r, reportUrl, sonarGate, false);
}

/** `everyTest`: name each test under its file. Without it, each file only says how many it got. */
function mainPrBody(r: Report, reportUrl: string | null, sonarGate: string | null, everyTest: boolean): string {
  const lines = [
    "## Saboteur: stronger tests",
    "",
    headlineSentence(r),
    "",
    "| Tests added | Real bugs found | PRs strengthened |",
    "|---|---|---|",
    `| ${r.headline.testsAddedMain} (main) · ${r.headline.testsAddedPrs} (PRs) | ${r.headline.realBugs} | ${r.headline.prsStrengthened} |`,
    "",
  ];
  const main = r.services.filter((s) => s.target === "main" && s.tests.some((t) => t.state === "merged"));
  if (main.length) {
    lines.push("### New tests", "");
    if (!everyTest) lines.push("There are too many to list here. The commit message says what each one catches.", "");
    for (const s of main) {
      const merged = s.tests.filter((t) => t.state === "merged");
      lines.push(everyTest ? `- \`${s.path}\`` : `- \`${s.path}\`: ${merged.length}`);
      if (everyTest) for (const t of merged) lines.push(`  - ${t.name}: catches ${t.catches}`);
    }
    lines.push("");
  }
  const skipped = skippedLine(r);
  if (skipped) lines.push(skipped, "");
  if (r.status === "partial") lines.push("This night ended at the time limit; the rest continues next night.", "");
  if (sonarGate === "OK") lines.push("SonarQube's quality gate passes with the new tests in it.", "");
  if (sonarGate === "ERROR") lines.push("**SonarQube's quality gate fails on this branch. Look at it before you merge.**", "");
  if (reportUrl) lines.push(`[Full report](${reportUrl})`);
  return lines.join("\n").trimEnd();
}

export const PR_COMMENT_MARKER = "<!-- saboteur-summary -->";

export interface PrCommentInput {
  added: { service: string; test: string; catches: string }[];
  /** Bugs planted in the changed lines, and how many the project's own tests already caught. */
  planted?: { total: number; caught: number };
  commitSha: string | null;
  bugs: BugCard[];
  /** Why nothing was added, e.g. a failing baseline or a conflict. */
  skipped: string | null;
  /** Changed files that could not be checked, e.g. because their tests timed out. */
  unchecked?: string[];
  reportUrl: string | null;
  /** Saboteur's earlier tests in this PR that were re-checked, and what happened (docs/04 4.5). */
  rechecked?: { test: string; outcome: string }[];
}

/** The one summary comment per PR, edited every night (docs/04-pr-runs.md 4.4). */
export function renderPrComment(input: PrCommentInput): string {
  const out = [PR_COMMENT_MARKER, "### Saboteur", ""];
  if (input.planted && input.planted.total > 0) {
    const { total, caught } = input.planted;
    out.push(
      caught === total
        ? `Planted **${total}** bugs in the lines this pull request changes. The existing tests caught every one.`
        : `Planted **${total}** bugs in the lines this pull request changes. The existing tests caught **${caught}**.`,
      "",
    );
  }
  if (input.added.length > 0) {
    out.push(`Added **${input.added.length}** tests${input.commitSha ? ` in \`${input.commitSha.slice(0, 7)}\`` : ""}:`, "");
    for (const a of input.added) out.push(`- \`${a.service}\`: ${a.test} (catches ${a.catches})`);
    out.push("");
  } else {
    out.push("No new tests were added this time.", "");
  }
  if (input.skipped) out.push(`> Skipped: ${input.skipped}`, "");
  if (input.unchecked?.length) {
    const files = input.unchecked.map((f) => `\`${f}\``).join(", ");
    out.push(`> Could not be checked this time: ${files}. Saboteur looks at this pull request again on its next run.`, "");
  }
  if (input.rechecked?.length) {
    out.push("Earlier Saboteur tests in this PR, re-checked after new commits:", "");
    for (const r of input.rechecked) out.push(`- ${r.test}: ${r.outcome}`);
    out.push("");
  }
  const open = input.bugs.filter((b) => !b.dismissed);
  if (open.length > 0) {
    out.push(`**Possible real bugs, each proven by a failing test (${open.length}):**`, "");
    for (const b of open) {
      const where = b.lines[0] ? ` (\`${b.lines[0].file}:${b.lines[0].line}\`)` : "";
      out.push(`- ${b.summary}${where}`, "", "  <details><summary>Why?</summary>", "", `  **${b.intentQuestion}**`, "", `  ${b.reasoning}`, "");
      if (b.suggestedFix) out.push(`  Suggested fix: ${b.suggestedFix}`, "");
      if (b.provingTest) out.push("  ```ts", ...b.provingTest.split("\n").map((l) => `  ${l}`), "  ```", "");
      out.push("  </details>", "");
    }
  }
  if (input.reportUrl) out.push(`[Full report](${input.reportUrl})`);
  return out.join("\n").trimEnd();
}

async function uncheckedFiles(db: Q.Db, runId: string, targetId: string): Promise<string[]> {
  const failed = (await Q.listEvents(db, runId)).filter((e) => e.type === "scan.failed").map((e) => e.payload as { targetId?: string; file?: string });
  return [...new Set(failed.filter((p) => p.targetId === targetId).map((p) => p.file ?? ""))];
}

/** Gather what the summary comment says about one PR target from the database. */
export async function collectPrCommentInput(
  db: Q.Db,
  runId: string,
  targetId: string,
  reportUrl: string | null,
): Promise<PrCommentInput> {
  const [target] = (await Q.listTargets(db, runId)).filter((t) => t.id === targetId);
  const testRows = (await Q.listTestsForRun(db, runId)).filter((t) => t.target.id === targetId);
  const mutants = new Map(
    (await Q.getMutantsByIds(db, testRows.map((t) => t.test.mutantId).filter((id): id is string => Boolean(id)))).map((m) => [m.id, m]),
  );
  const added = testRows
    .filter((t) => t.test.state === "merged")
    .map((t) => {
      const m = t.test.mutantId ? mutants.get(t.test.mutantId) : undefined;
      return { service: t.service.path, test: t.test.name, catches: m ? describeBug({ ...m, line: undefined }, inCode) : "a planted bug" };
    });
  const report = await buildReport(db, runId);
  const services = (await Q.listServicesForRun(db, runId)).filter((s) => s.target.id === targetId).map((s) => s.service);
  return {
    added,
    planted: { total: services.reduce((n, s) => n + s.mutantsTotal, 0), caught: services.reduce((n, s) => n + s.caughtBefore, 0) },
    commitSha: target?.commitSha ?? null,
    bugs: report.bugs.filter((b) => b.prNumber === target?.prNumber),
    skipped: target?.skipReason ?? null,
    unchecked: await uncheckedFiles(db, runId, targetId),
    reportUrl,
  };
}
