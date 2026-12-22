import type { Report } from "@saboteur/shared";
import { clock, dayStamp, duration, serviceName } from "./format.ts";

// Turns the stored report (runs.report) into what the morning report page draws. Every number
// comes from the report; the only words added here are fixed labels and the hand-drawn notes,
// which are chosen by rules from those numbers.

export type CommandType = "mark_bug_fine" | "drop_test" | "create_pr_from_unmerged" | "retry_push";

export interface Action {
  label: string;
  /** A dashboard command (docs/07 7.4), or a plain link. */
  command?: { type: CommandType; payload: Record<string, string> };
  href?: string;
}

export interface ServiceRow {
  path: string;
  name: string;
  target: string;
  before: number;
  after: number;
  gain: number;
  tests: { testId: string; name: string; catches: string; state: string }[];
  left: number;
  caption: string | null;
}

export interface BugView {
  analysisId: string;
  file: string;
  where: string;
  title: string;
  question: string;
  code: string | null;
  fix: string;
  reasoning: string;
  confidence: number;
  confidenceText: string;
  note: string;
}

/** SonarQube's quality gate on the tests Saboteur added to a branch. */
export interface GateView {
  state: "passing" | "failing" | "unchecked";
  text: string;
}

/** The gate's raw answer (`OK`, `ERROR`, ...) per target: "main" or a pull request number. */
export type SonarGates = Partial<Record<string, string>>;

export interface PrView {
  number: number;
  url: string;
  tags: { text: string; tone: "blue" | "orange" | "muted" }[];
  stamp: { text: string; tone: "blue" | "orange" } | null;
  /** Null when no tests were added, so there was nothing for SonarQube to look at. */
  gate: GateView | null;
  dark: boolean;
  muted: boolean;
}

export interface AttentionItem {
  kind: string;
  tone: "orange" | "blue" | "muted";
  text: string;
  action: Action | null;
}

export interface Phase {
  label: string;
  /** Share of the night, 0..100. */
  width: number;
  tone: "plant" | "hunt" | "prs" | "wrap" | "end";
}

export interface Marker {
  /** Position along the night, 0..100. */
  at: number;
  label: string;
}

export interface ReportView {
  repository: string;
  stamp: string;
  status: string;
  partial: boolean;
  duration: string;
  before: number | null;
  after: number | null;
  heroLine: { before: string; after: string };
  cityNote: { before: string; after: string };
  deltaNote: { before: string; after: string };
  stats: { n: number; label: string; sub: string; tone: "blue" | "orange" | "ink" }[];
  bugs: BugView[];
  services: ServiceRow[];
  bestGain: string | null;
  patterns: string[];
  prs: PrView[];
  phases: Phase[];
  resumes: Marker[];
  clockMarks: string[];
  attention: AttentionItem[];
  skipped: { label: string; n: number }[];
  mainPrUrl: string | null;
  mainGate: GateView | null;
}

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 100) : 0);

const REASONS: Record<string, string> = {
  passes_with_bug: "Three tries, and no test could catch this one. Worth a look.",
  fails_on_original: "Every test Tirion wrote also failed on your real code.",
  flaky: "The tests it wrote passed only some of the time.",
  touched_other_files: "Tirion kept changing files it may not touch.",
  syntax: "The tests would not compile.",
  forbidden_import: "The tests needed imports they may not use.",
  reads_source: "The tests read the source text instead of running it.",
  duplicate: "Every try copied a test you already have.",
  infrastructure: "The machine failed three times on this one.",
};

function reasonText(code: string): string {
  return REASONS[code] ?? `Stopped after three tries (${code.replace(/_/g, " ")}).`;
}

/** Says "passing" only when SonarQube said OK; a check that never happened is called that. */
export function gateView(status: string | undefined, testsAdded: number): GateView | null {
  if (testsAdded === 0) return null;
  if (status === "OK") return { state: "passing", text: "Sonar gate passing" };
  if (status === "ERROR") return { state: "failing", text: "Sonar gate failing" };
  return { state: "unchecked", text: "Sonar gate not checked" };
}

/** The night's phases, from the timeline: plant, hunt on main, pull requests, wrap up. */
export function nightPhases(r: Report): { phases: Phase[]; resumes: Marker[] } {
  const start = r.startedAt ? Date.parse(r.startedAt) : Number.NaN;
  const end = r.endedAt ? Date.parse(r.endedAt) : Date.parse(r.timeline.at(-1)?.at ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return { phases: [], resumes: [] };
  const span = end - start;
  const at = (iso: string) => Math.min(100, Math.max(0, ((Date.parse(iso) - start) / span) * 100));

  // main: target.started -> plant (scan) -> first scan.done -> hunt -> target.wrapup -> wrap up;
  // then each PR target, drawn as one "pull requests" stretch with its own wrap-ups.
  const marks: { at: number; label: string; tone: Phase["tone"] }[] = [];
  const push = (iso: string, label: string, tone: Phase["tone"]) => {
    if (marks.at(-1)?.tone !== tone) marks.push({ at: at(iso), label, tone });
  };
  let target: "main" | "pr" | null = null;
  let hunting = false;
  for (const e of r.timeline) {
    if (e.type === "target.started") {
      target = e.detail === "pr" ? "pr" : "main";
      hunting = false;
      push(e.at, target === "main" ? "Plant" : "Pull requests", target === "main" ? "plant" : "prs");
    } else if (e.type === "scan.done" && target === "main" && !hunting) {
      hunting = true;
      push(e.at, "Hunt on main", "hunt");
    } else if (e.type === "target.wrapup") {
      push(e.at, "Wrap up", "wrap");
    }
  }
  marks.sort((a, b) => a.at - b.at);
  if (marks.length === 0 || (marks[0]?.at ?? 0) > 0) marks.unshift({ at: 0, label: marks.length ? "Plant" : "The night", tone: "plant" });
  const phases: Phase[] = marks
    .map((m, i) => ({ label: m.label, tone: m.tone, width: (marks[i + 1]?.at ?? 100) - m.at }))
    .filter((p) => p.width > 0.2);
  const resumes = r.timeline.filter((e) => e.type === "worker.resumed").map((e) => ({ at: at(e.at), label: e.at }));
  return { phases, resumes };
}

/** What needs a look first: real bugs and a failing gate, then new tests, then the quiet ones. */
function prRank(p: PrView): number {
  if (p.dark || p.gate?.state === "failing") return 0;
  return p.muted ? 2 : 1;
}

export function buildReportView(r: Report, timeZone: string, gates: SonarGates = {}): ReportView {
  const before = r.headline.before;
  const after = r.headline.after;
  const gain = before !== null && after !== null ? after - before : null;
  const testsAdded = r.headline.testsAddedMain + r.headline.testsAddedPrs;
  const openBugs = r.bugs.filter((b) => !b.dismissed);

  const services: ServiceRow[] = r.services
    .filter((s) => s.mutantsTotal > 0)
    .map((s) => {
      const b = pct(s.caughtBefore, s.mutantsTotal);
      const a = pct(s.caughtAfter, s.mutantsTotal);
      return {
        path: s.path,
        name: serviceName(s.path),
        target: s.target === "main" ? "main" : `PR #${s.target}`,
        before: b,
        after: a,
        gain: a - b,
        tests: s.tests,
        left: Math.max(0, s.mutantsTotal - s.caughtAfter),
        caption: r.captions?.[s.path] ?? null,
      };
    })
    .sort((x, y) => y.gain - x.gain || x.name.localeCompare(y.name));
  const top = services[0];
  const bestGain = top && top.gain >= 10 ? `${top.name} went from ${top.before}% to ${top.after}%!` : null;

  const bugs: BugView[] = openBugs.map((b) => {
    const first = b.lines[0];
    const sure = b.verdict === "likely_bug";
    return {
      analysisId: b.analysisId,
      file: first ? `${first.file.split("/").pop()}:${first.line}` : "",
      where: b.source === "pr" ? `PR #${b.prNumber}` : "main",
      title: b.summary,
      question: b.intentQuestion,
      code: b.provingTest ? b.provingTest.trim().split("\n").slice(0, 8).join("\n") : null,
      fix: b.suggestedFix,
      reasoning: b.reasoning,
      confidence: sure ? 90 : 55,
      confidenceText: sure ? "Very likely. A failing test proves it." : "Unclear. A test fails, but the intent is not obvious.",
      note: b.source === "pr" ? "commented on the PR" : "proven by a test",
    };
  });

  const prs: PrView[] = r.prs.map((p) => {
    const tags: PrView["tags"] = [];
    if (p.testsAdded > 0) tags.push({ text: `+${p.testsAdded} test${p.testsAdded === 1 ? "" : "s"}`, tone: "blue" });
    if (p.realBugs > 0) tags.push({ text: `${p.realBugs} real bug${p.realBugs === 1 ? "" : "s"}`, tone: "orange" });
    if (p.status === "skipped") tags.push({ text: p.skipReason ?? "Skipped", tone: "muted" });
    else if (tags.length === 0) tags.push({ text: "No gaps found", tone: "muted" });
    const stamp: PrView["stamp"] = p.realBugs > 0 ? { text: "look first", tone: "orange" } : p.testsAdded > 0 ? { text: "safer", tone: "blue" } : null;
    return { number: p.number, url: p.url, tags, stamp, gate: gateView(gates[p.number], p.testsAdded), dark: p.realBugs > 0, muted: p.status === "skipped" || (p.testsAdded === 0 && p.realBugs === 0) };
  });

  const attention: AttentionItem[] = [
    ...r.attention.baselineFailed.map((x) => ({
      kind: `TESTS ALREADY FAILING · ${x.target}`,
      tone: "orange" as const,
      text: x.reason ?? "Your own tests failed before anything was planted, so this target was skipped.",
      action: null,
    })),
    ...r.attention.pushFailed.map((x) => ({
      kind: `PUSH FAILED · ${x.target}`,
      tone: "blue" as const,
      text: `The finished commit${x.branch ? ` for ${x.branch}` : ""} could not be pushed. It is kept, ready to try again.`,
      action: { label: "Retry push", command: { type: "retry_push" as const, payload: { targetId: x.targetId } } },
    })),
    ...r.attention.parked.map((x) => ({
      kind: `PARKED · ${x.service}${x.target === "main" ? "" : ` · ${x.target}`}`,
      tone: "orange" as const,
      text: reasonText(x.reason),
      action: { label: "Mark as fine", command: { type: "mark_bug_fine" as const, payload: { jobId: x.jobId } } },
    })),
    ...r.attention.possiblyUncatchable.map((x) => ({
      kind: `MAYBE HARMLESS · ${x.service}`,
      tone: "muted" as const,
      text: "Two tries agree this change makes no difference. Confirm and it won't come back.",
      action: { label: "Mark harmless", command: { type: "mark_bug_fine" as const, payload: { jobId: x.jobId } } },
    })),
  ];
  if (r.attention.unmerged.length > 0) {
    const n = r.attention.unmerged.length;
    attention.push({
      kind: "COULD NOT MERGE",
      tone: "blue",
      text: `${n} accepted test${n === 1 ? "" : "s"} could not go into your test files (${r.attention.unmerged[0]!.reason}).`,
      action: { label: "Open as a PR", command: { type: "create_pr_from_unmerged", payload: {} } },
    });
  }

  const { phases, resumes } = nightPhases(r);
  const mark = (p: number) => {
    if (!r.startedAt || !r.endedAt) return "";
    const s = Date.parse(r.startedAt);
    return clock(new Date(s + ((Date.parse(r.endedAt) - s) * p) / 4), timeZone);
  };

  const skippedLabels: Record<string, string> = {
    noise: "logging, timeouts and messages",
    same_line: "a second bug on the same line",
    remembered_verdict: "already marked harmless",
  };

  return {
    repository: r.repository,
    stamp: dayStamp(r.endedAt ?? r.startedAt, timeZone),
    status: r.status,
    partial: r.status === "partial",
    duration: duration(r.durationMinutes),
    before,
    after,
    heroLine: {
      before: before === null ? "Nothing was scanned this night." : `of planted bugs got caught when the night began. The other ${100 - before}% walked right through.`,
      after:
        after === null
          ? "Nothing was scanned this night."
          : before === null || after === before
            ? `of planted bugs get caught by your tests.`
            : `of planted bugs now get caught by your tests. Last night it was ${before}%.`,
    },
    cityNote: {
      before: "every orange tower is a bug your tests missed",
      after: services.some((s) => s.left > 0) ? "only a few orange ones left. They're waiting for you below." : "not one orange tower left!",
    },
    deltaNote: { before: "hmm...", after: gain !== null && gain > 0 ? `+${gain} overnight!` : "holding steady" },
    stats: [
      { n: testsAdded, label: "tests added", sub: `${r.headline.testsAddedMain} on main, ${r.headline.testsAddedPrs} inside pull requests`, tone: "blue" },
      { n: r.headline.realBugs, label: `real bug${r.headline.realBugs === 1 ? "" : "s"} found`, sub: r.headline.realBugs ? "Explained below, with a fix in words" : "None this time", tone: "orange" },
      { n: r.prs.length, label: `pull request${r.prs.length === 1 ? "" : "s"} checked`, sub: `${r.headline.prsStrengthened} got stronger tests`, tone: "ink" },
    ],
    bugs,
    services,
    bestGain,
    patterns: r.patterns ?? [],
    prs: prs.toSorted((a, b) => prRank(a) - prRank(b)),
    phases,
    resumes: resumes.map((m) => ({ at: m.at, label: clock(m.label, timeZone) })),
    clockMarks: r.startedAt && r.endedAt ? [0, 1, 2, 3, 4].map(mark) : [],
    attention,
    skipped: Object.entries(r.skipped)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => ({ label: skippedLabels[k] ?? k.replace(/_/g, " "), n })),
    mainPrUrl: r.mainPrUrl,
    mainGate: gateView(gates.main, r.headline.testsAddedMain),
  };
}
