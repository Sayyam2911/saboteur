import * as Q from "@saboteur/db";
import { AiInfraError, AiOutputError, type AiClient } from "../ai/client.ts";
import { INSTRUCTIONS, buildReporterPack } from "../ai/prompts.ts";
import type { ReporterResult } from "../ai/roles.ts";
import type { Report } from "./report.ts";

/** One sentence, at most 240 characters: the Reporter's hard limit (docs/07 7.1). */
export function oneSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = /[.!?](\s|$)/.exec(flat);
  const first = end ? flat.slice(0, end.index + 1) : flat;
  return first.length > 240 ? `${first.slice(0, 237).trimEnd()}...` : first;
}

/** What the Reporter is told: facts from the database and the job journal, nothing else. */
export async function reporterJournal(db: Q.Db, runId: string, report: Report) {
  const jobs = await Q.listJobsForRun(db, runId);
  const attempts = await Q.listAttemptsForRun(db, runId);
  const count = (items: string[]) => items.reduce<Record<string, number>>((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {});
  return {
    headline: report.headline,
    status: report.status,
    jobsByStatus: count(jobs.map((j) => j.job.status)),
    tryOutcomes: count(attempts.map((a) => a.reasonCode ?? "accepted")),
    skipped: report.skipped,
    services: report.services
      .filter((s) => s.tests.length > 0)
      .map((s) => ({ path: s.path, target: s.target, caughtBefore: s.caughtBefore, caughtAfter: s.caughtAfter, mutantsTotal: s.mutantsTotal, newTests: s.tests.map((t) => ({ name: t.name, catches: t.catches })) })),
    bugs: report.bugs.map((b) => b.summary),
  };
}

export type ReporterOutput = Pick<Report, "headlineCaption" | "patterns" | "captions">;

/**
 * The Reporter role writes only captions and up to three patterns (ADR-0011). A failure here
 * never fails the run: the report is complete without them.
 */
export async function runReporter(
  db: Q.Db,
  ai: AiClient,
  runId: string,
  report: Report,
  cwd: string,
  timeoutSec: number,
  sleep: (ms: number) => Promise<void>,
): Promise<ReporterOutput> {
  const pack = buildReporterPack({ journal: await reporterJournal(db, runId, report) });
  for (let n = 0; n < 3; n++) {
    try {
      const res = await ai.run({ role: "reporter", instructions: INSTRUCTIONS.reporter, pack, cwd, writablePaths: [], timeoutSec });
      const out = res.output as unknown as ReporterResult;
      const known = new Set(report.services.map((s) => s.path));
      return {
        headlineCaption: oneSentence(out.headline),
        patterns: out.patterns.slice(0, 3).map(oneSentence),
        captions: Object.fromEntries(out.captions.filter((c) => known.has(c.path)).map((c) => [c.path, oneSentence(c.caption)])),
      };
    } catch (e) {
      if (e instanceof AiOutputError) return {};
      if (!(e instanceof AiInfraError) || !e.retryable) return {};
      await sleep(5_000 * 2 ** n);
    }
  }
  return {};
}
