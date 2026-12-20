// The morning report as stored in `runs.report` (docs/07-report-and-dashboard.md 7.1).
// Built by the worker, read by the web app.

export interface BugCard {
  analysisId: string;
  source: "main" | "pr";
  prNumber: number | null;
  verdict: string;
  summary: string;
  intentQuestion: string;
  reasoning: string;
  suggestedFix: string;
  lines: { file: string; line: number }[];
  provingTest: string | null;
  dismissed: boolean;
}

export interface TestEntry {
  /** For "Drop this test". */
  testId: string;
  name: string;
  /** "`>` to `>=` (line 4)" */
  catches: string;
  state: string;
}

export interface ServiceTile {
  target: "main" | number;
  path: string;
  category: string;
  mutantsTotal: number;
  caughtBefore: number;
  caughtAfter: number;
  sonarStatus: string;
  tests: TestEntry[];
}

export interface PrChip {
  number: number;
  status: string;
  testsAdded: number;
  realBugs: number;
  skipReason: string | null;
  url: string;
}

export interface Attention {
  /** `jobId` lets "Mark as fine" remember the verdict. */
  parked: { jobId: string; service: string; reason: string; target: string }[];
  possiblyUncatchable: { jobId: string; service: string; reason: string; target: string }[];
  unmerged: { testId: string; service: string; test: string; reason: string }[];
  /** `targetId` is what "Retry push" needs. */
  pushFailed: { targetId: string; target: string; branch: string | null }[];
  baselineFailed: { target: string; reason: string | null }[];
  sonarUnavailable: string[];
}

export interface Report {
  runId: string;
  repository: string;
  status: string;
  trigger: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMinutes: number | null;
  headline: {
    /** Percent of counted bugs the tests caught, before and after the night. Null when nothing was scanned. */
    before: number | null;
    after: number | null;
    testsAddedMain: number;
    testsAddedPrs: number;
    realBugs: number;
    prsStrengthened: number;
  };
  bugs: BugCard[];
  services: ServiceTile[];
  prs: PrChip[];
  skipped: Record<string, number>;
  attention: Attention;
  attentionCount: number;
  mainPrUrl: string | null;
  timeline: { at: string; type: string; detail: string | null }[];
  /** Added by the Reporter (one sentence each); absent until it has run. */
  headlineCaption?: string;
  patterns?: string[];
  captions?: Record<string, string>;
}
