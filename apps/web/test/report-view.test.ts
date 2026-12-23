import { describe, expect, it } from "vitest";
import type { Report } from "@saboteur/shared";
import { buildReportView, nightPhases } from "../lib/report-view.ts";
import { SAMPLE_GATES, SAMPLE_REPORT } from "../lib/sample-report.ts";

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A small real-looking night: one service on main, one PR, one bug, a parked job, a failed push. */
function night(over: Partial<Report> = {}): Report {
  return {
    runId: ID(1),
    repository: "o/r",
    status: "complete",
    trigger: "nightly",
    startedAt: "2026-12-20T19:30:00.000Z",
    endedAt: "2026-12-21T01:30:00.000Z",
    durationMinutes: 360,
    headline: { before: 50, after: 75, testsAddedMain: 2, testsAddedPrs: 1, realBugs: 1, prsStrengthened: 1 },
    bugs: [
      {
        analysisId: ID(2),
        source: "pr",
        prNumber: 9,
        verdict: "likely_bug",
        summary: "A refund equal to the payment is rejected",
        intentQuestion: "Should refund(500) on a 500 payment be allowed?",
        reasoning: "strict comparison",
        suggestedFix: "use >=",
        lines: [{ file: "src/refund.service.ts", line: 2 }],
        provingTest: 'it("proves", () => {});',
        dismissed: false,
      },
      { analysisId: ID(3), source: "main", prNumber: null, verdict: "unclear", summary: "gone", intentQuestion: "?", reasoning: "", suggestedFix: "", lines: [], provingTest: null, dismissed: true },
    ],
    services: [
      { target: "main", path: "src/refund.service.ts", category: "service", mutantsTotal: 4, caughtBefore: 2, caughtAfter: 3, sonarStatus: "passed", tests: [{ testId: ID(4), name: "allows equal refund", catches: "`>` to `>=` (line 2)", state: "merged" }] },
      { target: 9, path: "src/pay.service.ts", category: "service", mutantsTotal: 2, caughtBefore: 1, caughtAfter: 2, sonarStatus: "passed", tests: [] },
      { target: "main", path: "src/empty.service.ts", category: "service", mutantsTotal: 0, caughtBefore: 0, caughtAfter: 0, sonarStatus: "pending", tests: [] },
    ],
    prs: [
      { number: 9, status: "pushed", testsAdded: 1, realBugs: 1, skipReason: null, url: "https://github.com/o/r/pull/9" },
      { number: 10, status: "skipped", testsAdded: 0, realBugs: 0, skipReason: "No code changes", url: "https://github.com/o/r/pull/10" },
    ],
    skipped: { noise: 3, same_line: 0 },
    attention: {
      parked: [{ jobId: ID(5), service: "src/refund.service.ts", reason: "passes_with_bug", target: "main" }],
      possiblyUncatchable: [],
      unmerged: [{ testId: ID(6), service: "src/refund.service.ts", test: "weak", reason: "SonarQube flagged it" }],
      pushFailed: [{ targetId: ID(7), target: "PR #9", branch: "feature" }],
      baselineFailed: [],
      sonarUnavailable: [],
    },
    attentionCount: 3,
    mainPrUrl: "https://github.com/o/r/pull/11",
    timeline: [
      { at: "2026-12-20T19:30:00.000Z", type: "run.started", detail: null },
      { at: "2026-12-20T19:30:00.000Z", type: "target.started", detail: "main" },
      { at: "2026-12-20T19:31:00.000Z", type: "scan.started", detail: "service" },
      { at: "2026-12-20T20:00:00.000Z", type: "scan.done", detail: "service" },
      { at: "2026-12-20T21:00:00.000Z", type: "worker.resumed", detail: null },
      { at: "2026-12-20T23:00:00.000Z", type: "target.wrapup", detail: null },
      { at: "2026-12-20T23:30:00.000Z", type: "target.started", detail: "pr" },
      { at: "2026-12-21T01:00:00.000Z", type: "target.wrapup", detail: null },
    ],
    ...over,
  };
}

describe("buildReportView", () => {
  it("takes every number from the report and leaves dismissed bugs and empty services out", () => {
    const v = buildReportView(night(), "Asia/Kolkata");
    expect([v.before, v.after]).toEqual([50, 75]);
    expect(v.deltaNote.after).toBe("+25 overnight!");
    expect(v.stats.map((s) => s.n)).toEqual([3, 1, 2]);
    expect(v.bugs.map((b) => b.title)).toEqual(["A refund equal to the payment is rejected"]);
    expect(v.bugs[0]).toMatchObject({ file: "refund.service.ts:2", where: "PR #9", question: "Should refund(500) on a 500 payment be allowed?" });
    expect(v.services.map((s) => [s.name, s.target, s.before, s.after, s.left])).toEqual([
      ["pay", "PR #9", 50, 100, 0],
      ["refund", "main", 50, 75, 1],
    ]);
    expect(v.bestGain).toBe("pay went from 50% to 100%!");
    expect(v.stamp).toBe("MONDAY 21 DEC · 07:00 AM");
    expect(v.duration).toBe("6 h 00 min");
    expect(v.skipped).toEqual([{ label: "logging, timeouts and messages", n: 3 }]);
  });

  it("gives every attention item the command and id the worker needs", () => {
    const v = buildReportView(night(), "Asia/Kolkata");
    expect(v.attention.map((a) => [a.kind, a.action?.command])).toEqual([
      ["PUSH FAILED · PR #9", { type: "retry_push", payload: { targetId: ID(7) } }],
      ["COULD NOT MERGE", { type: "create_pr_from_unmerged", payload: {} }],
      ["PARKED · src/refund.service.ts", { type: "mark_bug_fine", payload: { jobId: ID(5) } }],
    ]);
  });

  it("stamps PRs by what was found and greys out skipped ones", () => {
    const [p9, p10] = buildReportView(night(), "UTC").prs;
    expect(p9).toMatchObject({ dark: true, stamp: { text: "look first", tone: "orange" } });
    expect(p9?.tags.map((t) => t.text)).toEqual(["+1 test", "1 real bug"]);
    expect(p10).toMatchObject({ muted: true, stamp: null, tags: [{ text: "No code changes", tone: "muted" }] });
  });

  it("says the Sonar gate passes only when SonarQube said so", () => {
    const gate = (gates: Record<string, string>) => buildReportView(night(), "UTC", gates).prs.map((p) => p.gate?.text ?? null);
    expect(gate({ 9: "OK", 10: "OK" })).toEqual(["Sonar gate passing", null]); // PR 10 got no tests
    expect(gate({ 9: "ERROR" })).toEqual(["Sonar gate failing", null]);
    expect(gate({ main: "OK" })).toEqual(["Sonar gate not checked", null]);
    expect(gate({ 9: "unknown (SonarQube answered 503)" })).toEqual(["Sonar gate not checked", null]);
    expect(buildReportView(night(), "UTC", { main: "OK" }).mainGate?.state).toBe("passing");
  });

  it("puts the surest real bugs first", () => {
    const [bug] = night().bugs;
    const bugs = ["unclear", "likely_bug", "unclear", "likely_bug"].map((verdict, i) => ({ ...bug!, verdict, summary: `bug ${i}` }));
    expect(buildReportView(night({ bugs }), "UTC").bugs.map((b) => b.title)).toEqual(["bug 1", "bug 3", "bug 0", "bug 2"]);
  });

  it("puts pull requests that need a look first, whatever their number", () => {
    const pr = (number: number, testsAdded: number, realBugs = 0) => ({ number, status: "pushed", testsAdded, realBugs, skipReason: null, url: "" });
    const v = buildReportView(night({ prs: [pr(1, 0), pr(2, 3), pr(3, 1), pr(4, 2, 1), pr(5, 2)] }), "UTC", { 2: "OK", 3: "ERROR", 4: "OK", 5: "OK" });
    expect(v.prs.map((p) => p.number)).toEqual([3, 4, 2, 5, 1]);
  });

  it("says so plainly when nothing was scanned", () => {
    const v = buildReportView(night({ headline: { before: null, after: null, testsAddedMain: 0, testsAddedPrs: 0, realBugs: 0, prsStrengthened: 0 } }), "UTC");
    expect(v.heroLine.after).toBe("Nothing was scanned this night.");
    expect(v.deltaNote.after).toBe("holding steady");
  });

  it("renders the sample night without gaps", () => {
    const v = buildReportView(SAMPLE_REPORT, "Asia/Kolkata", SAMPLE_GATES);
    expect(v.services).toHaveLength(8);
    expect(v.clockMarks[0]).toBe("01:00");
    expect(v.clockMarks.at(-1)).toBe("08:30");
    expect(v.resumes.map((r) => r.label)).toEqual(["03:14"]);
  });
});

describe("nightPhases", () => {
  it("splits the night into plant, hunt, wrap up and pull requests, and marks the resume", () => {
    const { phases, resumes } = nightPhases(night());
    expect(phases.map((p) => p.label)).toEqual(["Plant", "Hunt on main", "Wrap up", "Pull requests", "Wrap up"]);
    expect(phases.reduce((n, p) => n + p.width, 0)).toBeCloseTo(100);
    expect(phases[0]?.width).toBeCloseTo((30 / 360) * 100);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]?.at).toBeCloseTo((90 / 360) * 100);
  });

  const run = (minutes: number, timeline: [number, string, string?][]) => {
    const at = (m: number) => new Date(Date.parse("2026-12-23T06:00:00.000Z") + m * 60_000).toISOString();
    return night({ startedAt: at(0), endedAt: at(minutes), timeline: timeline.map(([m, type, detail]) => ({ at: at(m), type, detail: detail ?? null })) });
  };

  it("calls the time before the first target getting ready, not a second Plant", () => {
    const v = buildReportView(run(25, [[0, "run.started"], [3, "target.started", "main"], [8, "scan.done"], [20, "target.wrapup"]]), "UTC");
    expect(v.phaseKey.map((p) => [p.label, p.time])).toEqual([["Getting ready", "3 min"], ["Plant", "5 min"], ["Hunt on main", "12 min"], ["Wrap up", "5 min"]]);
  });

  it("draws pull requests as one stretch, even when some wrap up early or start again after a restart", () => {
    const r = run(42, [[0, "run.started"], [5, "target.started", "pr"], [22, "target.wrapup"], [22, "target.started", "pr"], [27, "worker.resumed"], [28, "target.started", "pr"], [38, "target.wrapup"]]);
    expect(nightPhases(r).phases.map((p) => p.label)).toEqual(["Getting ready", "Pull requests", "Wrap up"]);
    expect(buildReportView(r, "UTC").resumeNote).toBe("06:27 worker back, nothing lost");
  });

  it("shows main and the pull requests together while both run", () => {
    const at = (m: number) => new Date(Date.parse("2026-12-23T06:00:00.000Z") + m * 60_000).toISOString();
    const r = run(55, [[0, "target.started", "pr"], [3, "target.started", "main"], [4, "target.started", "pr"], [9, "scan.done"], [49, "target.wrapup"]]);
    const v = buildReportView(r, "UTC", {}, [
      { kind: "pr", start: at(0), end: at(10), wrapup: null },
      { kind: "main", start: at(3), end: at(54), wrapup: at(49) },
      { kind: "pr", start: at(4), end: at(30), wrapup: null },
    ]);
    expect(v.phaseKey.map((p) => [p.label, p.time])).toEqual([["Pull requests", "3 min"], ["Main and pull requests", "27 min"], ["Hunt on main", "19 min"], ["Wrap up", "6 min"]]);
  });

  it("keeps pull requests and main apart when main waits for them", () => {
    const at = (m: number) => new Date(Date.parse("2026-12-23T06:00:00.000Z") + m * 60_000).toISOString();
    const r = run(420, [[4, "target.started", "pr"], [10, "scan.done"], [80, "target.started", "main"], [90, "scan.done"], [400, "target.wrapup"]]);
    const { phases } = nightPhases(r, [
      { kind: "pr", start: at(4), end: at(74), wrapup: null },
      { kind: "main", start: at(80), end: at(419), wrapup: at(400) },
    ]);
    expect(phases.map((p) => [p.label, Math.round((p.width * 420) / 100)])).toEqual([["Getting ready", 4], ["Pull requests", 76], ["Plant", 10], ["Hunt on main", 310], ["Wrap up", 20]]);
  });

  it("goes on hunting after a restart, and counts the restarts", () => {
    const r = run(420, [[0, "target.started", "main"], [6, "scan.done"], [190, "worker.resumed"], [191, "target.started", "main"], [280, "worker.resumed"], [281, "target.started", "main"], [400, "target.wrapup"]]);
    expect(nightPhases(r).phases.map((p) => p.label)).toEqual(["Plant", "Hunt on main", "Wrap up"]);
    expect(buildReportView(r, "UTC").resumeNote).toBe("worker back 2 times, nothing lost");
  });

  it("draws nothing for a run with no start or end", () => {
    expect(nightPhases(night({ startedAt: null, endedAt: null, timeline: [] })).phases).toEqual([]);
  });
});
