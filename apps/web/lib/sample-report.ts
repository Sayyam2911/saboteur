import type { Report } from "@saboteur/shared";

// The sample report behind "Open the sample report" on the landing page: the made-up night from
// the website design (a shop API, night 4). It is labelled as a sample wherever it is shown.

const svc = (name: string, total: number, before: number, after: number, tests: number, target: "main" | number = "main") => ({
  target,
  path: `src/${name}/${name}.service.ts`,
  category: "service",
  mutantsTotal: total,
  caughtBefore: Math.round((total * before) / 100),
  caughtAfter: Math.round((total * after) / 100),
  sonarStatus: "passed",
  tests: Array.from({ length: tests }, (_, i) => ({
    testId: `00000000-0000-4000-8000-${String(name.length * 100 + i).padStart(12, "0")}`,
    name: `${name}: covers case ${i + 1}`,
    catches: "`>` to `>=`",
    state: "merged",
  })),
});

/** A time on the sample night, given as India time (01:00 IST is 19:30 UTC the day before). */
const at = (h: number, m: number) => new Date(Date.parse("2026-12-20T19:30:00.000Z") + ((h - 1) * 60 + m) * 60_000).toISOString();

export const SAMPLE_REPORT: Report = {
  runId: "sample",
  repository: "sayyam/shopfront-api",
  status: "complete",
  trigger: "nightly",
  startedAt: "2026-12-20T19:30:00.000Z",
  endedAt: "2026-12-21T03:00:00.000Z",
  durationMinutes: 450,
  headline: { before: 62, after: 87, testsAddedMain: 41, testsAddedPrs: 11, realBugs: 2, prsStrengthened: 3 },
  bugs: [
    {
      analysisId: "00000000-0000-4000-8000-000000000001",
      source: "main",
      prNumber: null,
      verdict: "likely_bug",
      summary: "A refund can be bigger than what the customer paid.",
      intentQuestion: "Should refund(500.01) on a 500 payment be rejected?",
      reasoning: "Both amounts are compared before rounding to cents, so a refund a fraction of a cent above the payment passes the check.",
      suggestedFix: "Round both to cents before comparing, then use >=.",
      lines: [{ file: "src/refunds/refunds.service.ts", line: 88 }],
      provingTest: "it('rejects a refund a cent above the payment', async () => {\n  const order = await paidOrder({ total: 500 })\n  await expect(refunds.create(order.id, 500.01)).rejects.toThrow()\n})",
      dismissed: false,
    },
    {
      analysisId: "00000000-0000-4000-8000-000000000002",
      source: "pr",
      prNumber: 17,
      verdict: "likely_bug",
      summary: "Expired coupons still work until midnight.",
      intentQuestion: "Should a coupon that expired at 09:00 be refused at 15:00 the same day?",
      reasoning: "expiresOn is a date and today() is a date-time, so the comparison ignores the hour.",
      suggestedFix: "Compare full timestamps, in the store's time zone.",
      lines: [{ file: "src/coupons/coupons.service.ts", line: 42 }],
      provingTest: "it('refuses a coupon after its expiry time', () => {\n  clock.set('2026-12-21T15:00')\n  expect(coupons.isValid(expiredAt('09:00'))).toBe(false)\n})",
      dismissed: false,
    },
  ],
  services: [
    svc("refunds", 40, 40, 86, 9),
    svc("payments", 36, 58, 90, 8),
    svc("coupons", 30, 47, 83, 7),
    svc("orders", 34, 71, 94, 6),
    svc("inventory", 28, 66, 88, 5),
    svc("shipping", 22, 55, 79, 4),
    svc("users", 20, 80, 92, 2),
    svc("notifications", 16, 72, 75, 0),
  ],
  prs: [
    { number: 14, status: "pushed", testsAdded: 6, realBugs: 0, skipReason: null, url: "https://github.com/Sayyam2911/saboteur" },
    { number: 17, status: "pushed", testsAdded: 3, realBugs: 1, skipReason: null, url: "https://github.com/Sayyam2911/saboteur" },
    { number: 19, status: "pushed", testsAdded: 2, realBugs: 0, skipReason: null, url: "https://github.com/Sayyam2911/saboteur" },
    { number: 21, status: "skipped", testsAdded: 0, realBugs: 0, skipReason: "No code changes", url: "https://github.com/Sayyam2911/saboteur" },
  ],
  skipped: { noise: 23, same_line: 9 },
  attention: {
    parked: [
      { jobId: "00000000-0000-4000-8000-000000000011", service: "src/shipping/shipping.service.ts", reason: "passes_with_bug", target: "main" },
      { jobId: "00000000-0000-4000-8000-000000000012", service: "src/shipping/shipping.service.ts", reason: "flaky", target: "main" },
    ],
    possiblyUncatchable: [{ jobId: "00000000-0000-4000-8000-000000000013", service: "src/inventory/inventory.service.ts", reason: "", target: "main" }],
    unmerged: [
      { testId: "00000000-0000-4000-8000-000000000021", service: "src/orders/orders.service.ts", test: "orders: status both ways", reason: "could not be merged into the real test file" },
    ],
    pushFailed: [],
    baselineFailed: [],
    sonarUnavailable: [],
  },
  attentionCount: 4,
  mainPrUrl: "https://github.com/Sayyam2911/saboteur",
  timeline: [
    { at: at(1, 0), type: "run.started", detail: null },
    { at: at(1, 0), type: "target.started", detail: "main" },
    { at: at(1, 2), type: "scan.started", detail: "service" },
    { at: at(1, 35), type: "scan.done", detail: "service" },
    { at: at(3, 14), type: "worker.resumed", detail: null },
    { at: at(5, 30), type: "target.wrapup", detail: null },
    { at: at(5, 50), type: "target.started", detail: "pr" },
    { at: at(8, 0), type: "target.wrapup", detail: null },
    { at: at(8, 30), type: "run.finished", detail: null },
  ],
  patterns: [
    "9 of 14 misses were a > that could have been a >=. Your edges are untested.",
    "Error paths in refunds and payments had no tests at all. Now they have 11.",
    "Notifications is mostly logging. Saboteur will spend less time there.",
  ],
  captions: { "src/refunds/refunds.service.ts": "Boundary checks on amounts were never tested. Now they are." },
};

/** What SonarQube answered on the sample night. */
export const SAMPLE_GATES = { main: "OK", 14: "OK", 17: "OK", 19: "OK" };
