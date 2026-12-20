import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as Q from "@saboteur/db";
import { MAX_TRIES, type JsonValue, type SonarStatus } from "@saboteur/shared";
import { AiOutputError } from "../ai/client.ts";
import { shQuote } from "../exec/executor.ts";
import { INSTRUCTIONS, buildSonarFixPack } from "../ai/prompts.ts";
import { judgeTest, snapshotTree } from "../judge/judge.ts";
import { testsOf } from "../judge/static.ts";
import { SonarUnavailable, type SonarClient, type SonarIssue } from "../sonar/client.ts";
import type { TargetContext } from "./context.ts";
import { retryInfra } from "./job.ts";
import { specFor } from "./merge.ts";
import { dbWorkbench, dropTest, readIfExists, removeTestFromSource, restoreWorkbench, writeWorkbench } from "./workbench.ts";

type ServiceRow = Awaited<ReturnType<typeof Q.listServices>>[number];
type TestRow = Awaited<ReturnType<typeof Q.listTests>>[number];

export interface Flagged {
  testName: string;
  issues: SonarIssue[];
}

function lineOf(source: string, offset: number): number {
  let n = 1;
  for (let i = 0; i < offset && i < source.length; i++) if (source[i] === "\n") n++;
  return n;
}

/** Match issues to tests by line (docs/03-engine.md 3.7). Issues outside any test are ignored. */
export function matchIssuesToTests(fileName: string, source: string, issues: readonly SonarIssue[]): Flagged[] {
  const spans = testsOf(fileName, source).map((t) => ({
    name: t.name,
    from: lineOf(source, t.start),
    to: lineOf(source, t.end),
  }));
  const byName = new Map<string, SonarIssue[]>();
  for (const issue of issues) {
    const span = spans.find((s) => issue.line >= s.from && issue.line <= s.to);
    if (!span) continue;
    byName.set(span.name, [...(byName.get(span.name) ?? []), issue]);
  }
  return [...byName].map(([testName, list]) => ({ testName, issues: list }));
}

/** Analyse with retries: SonarQube being down is an outside failure, never a try (docs/06 6.5). */
export async function analyseWithRetry(
  ctx: TargetContext,
  sonar: SonarClient,
  files: string[],
  attempts = 3,
): Promise<Map<string, SonarIssue[]> | null> {
  for (let n = 0; n < attempts; n++) {
    try {
      return await sonar.analyse(ctx.root, files);
    } catch (e) {
      if (!(e instanceof SonarUnavailable)) throw e;
      await ctx.recorder.event("sonar.unavailable", { error: e.message, attempt: n + 1 });
      if (ctx.shouldStop() || n === attempts - 1) return null;
      await ctx.sleep(Math.min(30_000 * 2 ** n, 10 * 60_000));
    }
  }
  return null;
}

export type FinalSonarResult = "checked" | "unavailable";

/**
 * The final check on the finished branch, after the merge and before the commit (ADR-0007).
 * Only issues inside tests Saboteur merged count (docs/03-engine.md 3.7 step 6). A merged test
 * that SonarQube still flags is taken out of the real test file and shown as unmerged. If
 * SonarQube is down, the run pushes without this check and the report says so (docs/06 6.5).
 */
export async function finalSonarCheck(
  ctx: TargetContext,
  sonar: SonarClient,
  merges: { file: string; merged: string[]; unmerged: string[] }[],
): Promise<FinalSonarResult> {
  const withTests = merges.filter((m) => m.merged.length > 0);
  if (withTests.length === 0) return "checked";
  const found = await analyseWithRetry(
    ctx,
    sonar,
    withTests.map((m) => m.file),
  );
  if (!found) {
    await ctx.recorder.event("sonar.final_skipped", { reason: "SonarQube unavailable" });
    return "unavailable";
  }
  const rows = await Q.listTests(ctx.db, { targetId: ctx.targetId, states: ["merged"] });
  for (const m of withTests) {
    const path = join(ctx.root, m.file);
    const content = await readIfExists(path);
    const flagged = matchIssuesToTests(m.file, content, found.get(m.file) ?? []).filter((f) => m.merged.includes(f.testName));
    if (flagged.length === 0) continue;
    let next = content;
    for (const f of flagged) next = removeTestFromSource(m.file, next, f.testName);
    const tracked = (await ctx.git.tryRun(`cat-file -e ${shQuote(`HEAD:${m.file}`)}`)).code === 0;
    if (!tracked && testsOf(m.file, next).length === 0) {
      await rm(path, { force: true });
      await ctx.git.tryRun(`rm -q --cached --ignore-unmatch -- ${shQuote(m.file)}`);
    } else {
      await writeFile(path, next, "utf8");
      await ctx.git.add([m.file]);
    }
    for (const f of flagged) {
      const row = rows.find((r) => r.name === f.testName && r.mergedInto === m.file);
      if (row) await Q.updateTest(ctx.db, row.id, { state: "unmerged", mergedInto: null, sonarIssues: f.issues as unknown as JsonValue });
      m.merged = m.merged.filter((n) => n !== f.testName);
      m.unmerged = [...m.unmerged, f.testName];
      await ctx.recorder.event("test.unmerged", { file: m.file, test: f.testName, reason: "final sonar check" });
    }
  }
  return "checked";
}

/** One fix try for one flagged test: take it out, ask Tirion for a corrected one, run the Judge. */
async function fixFlaggedTest(ctx: TargetContext, service: ServiceRow, test: TestRow, flagged: Flagged): Promise<boolean> {
  const wb = service.workbenchPath as string;
  const current = await dbWorkbench(ctx.db, service.id);
  const without = removeTestFromSource(wb, current, test.name);
  await writeWorkbench(ctx.root, wb, without);
  const spec = await specFor(ctx, service, test.mutantId);
  const [mutant] = test.mutantId ? await Q.getMutantsByIds(ctx.db, [test.mutantId]) : [];
  const existing = service.testFilePath ? await readIfExists(join(ctx.root, service.testFilePath)) : "";
  const before = await snapshotTree(ctx.root, ctx.executor);
  try {
    await retryInfra(ctx, "sonar_fix", () =>
      ctx.ai.run({
        role: "test_writer",
        instructions: INSTRUCTIONS.test_writer,
        pack: buildSonarFixPack({
          servicePath: service.path,
          workbenchPath: wb,
          workbenchContent: without,
          testCode: test.code,
          issues: flagged.issues,
          bug: mutant ? { original: mutant.original, replacement: mutant.replacement } : null,
          testCommand: ctx.testCommand,
        }),
        cwd: ctx.root,
        writablePaths: [wb],
        timeoutSec: ctx.aiTimeoutSec,
      }),
    );
  } catch (e) {
    await restoreWorkbench(ctx.db, ctx.root, service);
    if (e instanceof AiOutputError) return false;
    throw e;
  }
  const verdict = await judgeTest({
    root: ctx.root,
    workbenchRel: wb,
    previousWorkbench: without,
    existingTestFiles: service.testFilePath && existing ? [{ path: service.testFilePath, content: existing }] : [],
    mutants: spec ? [spec] : [],
    testCommand: ctx.testCommand,
    dependencies: ctx.dependencies,
    before,
    executor: ctx.executor,
    testTimeoutMs: ctx.testTimeoutMs,
  });
  if (!verdict.accepted || !verdict.newTest) {
    await restoreWorkbench(ctx.db, ctx.root, service);
    return false;
  }
  const snapshot = await readFile(join(ctx.root, wb), "utf8");
  await Q.updateTest(ctx.db, test.id, { state: "dropped" });
  await Q.insertTest(ctx.db, {
    jobId: test.jobId,
    serviceId: service.id,
    targetId: test.targetId,
    name: verdict.newTest.name,
    code: verdict.newTest.code,
    snapshot,
    mutantId: test.mutantId,
    state: "workbench",
  });
  return true;
}

/**
 * SonarQube once per service, after its last job (ADR-0007). Flagged tests go back to Tirion with
 * SonarQube's reasons, through the Judge again, up to three tries; what still fails is dropped.
 */
export async function sonarCheckService(ctx: TargetContext, sonar: SonarClient, service: ServiceRow): Promise<SonarStatus> {
  const { db, recorder } = ctx;
  const wb = service.workbenchPath;
  if (!wb || (await Q.listTests(db, { serviceId: service.id, states: ["workbench"] })).length === 0) {
    await Q.updateService(db, service.id, { sonarStatus: "passed" });
    return "passed";
  }
  let fixed = false;
  const finish = async (status: SonarStatus, tries: number) => {
    await Q.updateService(db, service.id, { sonarStatus: status, sonarTries: tries });
    await recorder.event("sonar.checked", { service: service.path, status, tries });
    return status;
  };

  for (let tryNo = 1; tryNo <= MAX_TRIES + 1; tryNo++) {
    const found = await analyseWithRetry(ctx, sonar, [wb]);
    if (!found) return finish("pending", tryNo - 1); // SonarQube is down; the report says so
    const content = await dbWorkbench(db, service.id);
    const flagged = matchIssuesToTests(wb, content, found.get(wb) ?? []);
    const live = await Q.listTests(db, { serviceId: service.id, states: ["workbench"] });
    for (const f of flagged) {
      const t = live.find((x) => x.name === f.testName);
      if (t) await Q.updateTest(db, t.id, { sonarIssues: f.issues as unknown as JsonValue });
    }
    if (flagged.length === 0) return finish(fixed ? "fixed" : "passed", tryNo - 1);
    if (tryNo > MAX_TRIES) {
      // Out of tries: the flagged tests are dropped, with SonarQube's reasons kept on their rows.
      for (const f of flagged) {
        const t = live.find((x) => x.name === f.testName);
        if (t) await dropTest(db, ctx.root, service, t, "dropped");
        await recorder.event("test.dropped", { service: service.path, test: f.testName, reason: "sonar" });
      }
      return finish("partial", MAX_TRIES);
    }
    for (const f of flagged) {
      const t = live.find((x) => x.name === f.testName);
      if (t && (await fixFlaggedTest(ctx, service, t, f))) fixed = true;
    }
  }
  return finish("partial", MAX_TRIES);
}
