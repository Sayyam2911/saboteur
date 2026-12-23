import { afterEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { FixtureAi } from "../src/ai/fake.ts";
import { PR_COMMENT_MARKER, buildReport, collectPrCommentInput, renderMainPrBody, renderPrComment } from "../src/report/report.ts";
import { makeFixture, type Fixture } from "./helpers.ts";

let fx: Fixture | null = null;
afterEach(async () => {
  await fx?.close();
  fx = null;
});

/** One night's data: a merged test on main, a proven bug, a parked job, an unmerged test, one PR. */
async function seed() {
  const f = (fx = await makeFixture(new FixtureAi([])));
  const { db } = f.ctx;
  const [mutant] = await Q.listMutants(db, f.serviceId);
  await Q.updateService(db, f.serviceId, { mutantsTotal: 4, caughtBefore: 2, caughtAfter: 3 });
  await Q.setMutantSkip(db, mutant!.id, "noise");
  await Q.updateTarget(db, f.ctx.targetId, { status: "pushed", prUrl: "https://github.test/pull/9" });
  await Q.updateRun(db, f.ctx.runId, {
    status: "complete",
    startedAt: new Date("2026-12-21T01:00:00Z"),
    endedAt: new Date("2026-12-21T07:30:00Z"),
  });

  const base = { jobId: f.jobId, serviceId: f.serviceId, targetId: f.ctx.targetId, mutantId: mutant!.id };
  await Q.insertTest(db, { ...base, name: "allows a refund equal to the payment", code: "it()", state: "merged" });
  await Q.insertTest(db, { ...base, name: "weak one", code: "it()", state: "unmerged", sonarIssues: [{ rule: "S2699" }] });
  const proving = await Q.insertTest(db, { ...base, name: "proves the bug", code: 'it("proves the bug", () => {});', state: "proving" });
  await Q.insertAnalysis(db, {
    runId: f.ctx.runId,
    jobId: f.jobId,
    source: "engine",
    verdict: "likely_bug",
    summary: "A refund equal to the payment is rejected",
    intentQuestion: "Should refund(500) on a 500 payment be allowed?",
    reasoning: "the comparison is strict",
    lines: [{ file: "src/refund.service.ts", line: 2 }],
    suggestedFix: "use >=",
    provingTestId: proving.id,
  });
  await Q.insertJobs(db, [
    { targetId: f.ctx.targetId, serviceId: f.serviceId, mutantIds: [mutant!.id], queue: "survived", status: "parked", outcomeReason: "passes_with_bug" },
  ]);

  // A PR target with its own service, one merged test and one comment-worthy bug.
  const pr = await Q.createTarget(db, { runId: f.ctx.runId, kind: "pr", prNumber: 9, status: "pushed", commitSha: "abcdef1234567" });
  const prService = await Q.upsertService(db, { targetId: pr.id, path: "src/pay.service.ts", category: "service" });
  await Q.updateService(db, prService.id, { mutantsTotal: 2, caughtBefore: 1, caughtAfter: 2 });
  const [prJob] = await Q.insertJobs(db, [{ targetId: pr.id, serviceId: prService.id, mutantIds: [], queue: "survived", status: "accepted" }]);
  await Q.insertTest(db, { jobId: prJob!.id, serviceId: prService.id, targetId: pr.id, name: "pay rounds up", code: "it()", state: "merged" });
  await Q.appendEvent(db, f.ctx.runId, "worker.resumed", {});
  return { f, pr };
}

describe("buildReport", () => {
  it("computes the headline, tiles, attention list and skipped counts from the database", async () => {
    const { f } = await seed();
    const r = await buildReport(f.ctx.db, f.ctx.runId);
    expect(r.repository).toBe("o/r");
    expect(r.durationMinutes).toBe(390);
    // (2 + 1) / (4 + 2) = 50% before, (3 + 2) / 6 = 83% after
    expect([r.headline.before, r.headline.after]).toEqual([50, 83]);
    expect(r.headline).toMatchObject({ testsAddedMain: 1, testsAddedPrs: 1, realBugs: 1, prsStrengthened: 1 });
    expect(r.prs).toEqual([expect.objectContaining({ number: 9, testsAdded: 1, realBugs: 0, url: "https://github.com/o/r/pull/9" })]);
    expect(r.bugs[0]).toMatchObject({ source: "main", summary: "A refund equal to the payment is rejected" });
    expect(r.bugs[0]?.provingTest).toContain("proves the bug");
    expect(r.skipped.noise).toBe(1);
    expect(r.attention.parked).toEqual([{ jobId: expect.any(String), service: "src/refund.service.ts", reason: "passes_with_bug", target: "main" }]);
    // The ids the dashboard buttons send back as command payloads.
    expect(r.attention.unmerged[0]?.testId).toBe((await Q.listTests(f.ctx.db, { states: ["unmerged"] }))[0]?.id);
    expect(r.services.flatMap((s) => s.tests).every((t) => typeof t.testId === "string")).toBe(true);
    expect(r.attention.unmerged).toEqual([expect.objectContaining({ test: "weak one", reason: "SonarQube flagged it" })]);
    expect(r.attentionCount).toBe(2);
    expect(r.services.find((s) => s.target === "main")?.tests.map((t) => t.state).sort()).toEqual(["merged", "unmerged"]);
    expect(r.timeline.map((t) => t.type)).toContain("worker.resumed");
  });

  it("leaves a dismissed bug out of the count", async () => {
    const { f } = await seed();
    const [a] = await Q.listAnalyses(f.ctx.db, f.ctx.runId);
    await Q.dismissAnalysis(f.ctx.db, a!.id);
    const r = await buildReport(f.ctx.db, f.ctx.runId);
    expect(r.headline.realBugs).toBe(0);
    expect(r.bugs[0]?.dismissed).toBe(true);
  });

  it("reports null rates when nothing was scanned", async () => {
    const f = (fx = await makeFixture(new FixtureAi([]), { seedJob: false }));
    const r = await buildReport(f.ctx.db, f.ctx.runId);
    expect([r.headline.before, r.headline.after]).toEqual([null, null]);
    expect(renderMainPrBody(r, null)).toContain("Nothing was scanned tonight.");
  });
});

describe("rendering", () => {
  it("writes the main PR description with the headline, tiles, tests and a report link", async () => {
    const { f } = await seed();
    const body = renderMainPrBody(await buildReport(f.ctx.db, f.ctx.runId), "https://saboteur.test/runs/1");
    expect(body).toContain("up from **50%**");
    // Main only: (2 + 1) of its 4 bugs. The PR in the seed has its own comment.
    expect(body).toContain("**75%**");
    expect(body).toMatch(/of the bugs planted in the (one file|[1-9]\d* files) checked tonight/);
    expect(body).toContain("| 1 (main) · 1 (PRs) | 1 | 1 |");
    expect(body).toContain("allows a refund equal to the payment");
    expect(body).toContain("Left out of the percentage: 1 as noise");
    expect(body).toContain("[Full report](https://saboteur.test/runs/1)");
  });

  it("keeps the main PR description within GitHub's limit after a night with hundreds of tests", async () => {
    const { f } = await seed();
    const report = await buildReport(f.ctx.db, f.ctx.runId);
    const tile = report.services.find((s) => s.target === "main" && s.tests.some((t) => t.state === "merged"))!;
    const merged = tile.tests.find((t) => t.state === "merged")!;
    const tests = Array.from({ length: 5 }, (_, n) => ({ ...merged, name: `test ${n}`, catches: "a bug ".repeat(40) }));
    const services = Array.from({ length: 100 }, (_, n) => ({ ...tile, path: `src/file-${n}.ts`, tests }));
    const body = renderMainPrBody({ ...report, services }, "https://saboteur.test/runs/1");
    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(body).toContain("- `src/file-99.ts`: 5");
    expect(body).toContain("[Full report](https://saboteur.test/runs/1)");
  });

  it("writes one PR comment with a marker, the commit, collapsed reasoning and the proving test", async () => {
    const { f, pr } = await seed();
    const input = await collectPrCommentInput(f.ctx.db, f.ctx.runId, pr.id, "https://saboteur.test/runs/1");
    expect(input.added).toEqual([expect.objectContaining({ service: "src/pay.service.ts", test: "pay rounds up" })]);
    expect(input.commitSha).toBe("abcdef1234567");
    const body = renderPrComment({
      ...input,
      bugs: (await buildReport(f.ctx.db, f.ctx.runId)).bugs,
      rechecked: [{ test: "old test", outcome: "still passes" }],
    });
    expect(body.startsWith(PR_COMMENT_MARKER)).toBe(true);
    expect(body).toContain("Added **1** tests in `abcdef1`");
    expect(body).toContain("<details><summary>Why?</summary>");
    expect(body).toContain("Should refund(500) on a 500 payment be allowed?");
    expect(body).toContain('it("proves the bug"');
    expect(body).toContain("old test: still passes");
  });

  it("puts a reviewer's proven finding on its pull request, although it has no job", async () => {
    const { f, pr } = await seed();
    const { db, runId } = f.ctx;
    const merged = (await Q.listTests(db, { targetId: pr.id }))[0]!;
    const proof = await Q.insertTest(db, { jobId: merged.jobId, serviceId: merged.serviceId, targetId: pr.id, name: "proof", code: "it('proof')", state: "proving" });
    await Q.insertAnalysis(db, {
      runId, source: "pr_reviewer", verdict: "likely_bug", summary: "The schema color is ignored", intentQuestion: "Should it show?",
      reasoning: "it reads the table color", lines: [], suggestedFix: "", provingTestId: proof.id,
    });
    expect((await collectPrCommentInput(db, runId, pr.id, null)).bugs.map((b) => b.summary)).toEqual(["The schema color is ignored"]);
    expect((await buildReport(db, runId)).prs[0]?.realBugs).toBe(1);
  });

  it("says why nothing was added", () => {
    const body = renderPrComment({ added: [], commitSha: null, bugs: [], skipped: "the existing tests fail", reportUrl: null });
    expect(body).toContain("No new tests were added this time.");
    expect(body).toContain("> Skipped: the existing tests fail");
  });

  it("says what the existing tests already caught, so a comment without new tests is good news", () => {
    const base = { added: [], commitSha: null, bugs: [], skipped: null, reportUrl: null };
    expect(renderPrComment({ ...base, planted: { total: 3, caught: 3 } })).toContain("Planted **3** bugs in the lines this pull request changes. The existing tests caught every one.");
    expect(renderPrComment({ ...base, planted: { total: 4, caught: 1 } })).toContain("The existing tests caught **1**.");
    expect(renderPrComment(base)).not.toContain("Planted");
  });

  it("names the changed files of this pull request that could not be checked", async () => {
    const f = (fx = await makeFixture(new FixtureAi([]), { seedJob: false }));
    await f.ctx.recorder.event("scan.failed", { targetId: f.ctx.targetId, file: "src/a.ts", error: "timed out" });
    await f.ctx.recorder.event("scan.failed", { targetId: "another", file: "src/b.ts", error: "timed out" });
    const body = renderPrComment(await collectPrCommentInput(f.ctx.db, f.ctx.runId, f.ctx.targetId, null));
    expect(body).toContain("Could not be checked this time: `src/a.ts`.");
    expect(body).not.toContain("src/b.ts");
  });
});
