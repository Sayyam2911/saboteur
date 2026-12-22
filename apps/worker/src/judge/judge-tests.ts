import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { JUDGE_STABILITY_RUNS, type JudgeReason } from "@saboteur/shared";
import { removeTestFromSource, writeWorkbench } from "../engine/workbench.ts";
import type { Executor } from "../exec/executor.ts";
import { PlantError, withPlantedMutant, type PlantSpec } from "../mutants/plant.ts";
import { buildTestCommand, changedPaths, errorText, snapshotTree, typeErrors, type TreeSnapshot } from "./judge.ts";
import { checkDuplicate, checkImports, checkReadsSource, checkSyntax, checkToStringOnImports, testsOf } from "./static.ts";
import type { ExtractedTest } from "./test-source.ts";

export interface JudgeTestsInput {
  /** Checkout root on the host. */
  root: string;
  /** Workbench path relative to the root, with forward slashes. */
  workbenchRel: string;
  /** The workbench exactly as last accepted ("" if there is none yet). */
  previousWorkbench: string;
  /** Existing test files of the service, for near-copy detection. */
  existingTestFiles: { path: string; content: string }[];
  /** The bugs the session worked on, each with the test it says catches it. */
  bugs: { spec: PlantSpec; testName?: string }[];
  testCommand: string;
  dependencies: ReadonlySet<string>;
  /** Tree snapshot taken before the session. */
  before: TreeSnapshot;
  executor: Executor;
  testTimeoutMs?: number;
  stabilityRuns?: number;
}

export interface Rejection {
  reason: JudgeReason | "infrastructure";
  detail: string;
  errorExcerpt?: string;
  code?: string;
}

export interface TestsVerdict {
  /** Tests that stay in the workbench. `catches` are indexes into `bugs`. */
  accepted: { name: string; code: string; catches: number[] }[];
  /** Why each other bug still has no test. */
  rejected: Map<number, Rejection>;
}

/**
 * The Judge for a session that wrote several tests (docs/03-engine.md 3.4). The checks are the same
 * as for one test, but a test that fails one is taken out of the file and the rest go on. Afterwards
 * the workbench on disk holds the earlier tests and the accepted ones, nothing else.
 */
export async function judgeTests(input: JudgeTestsInput): Promise<TestsVerdict> {
  const { root, workbenchRel, executor, bugs } = input;
  const run = (testName?: string) =>
    executor.exec(buildTestCommand(input.testCommand, workbenchRel, testName), { cwd: root, timeoutMs: input.testTimeoutMs ?? 10 * 60_000 });
  const rejectAll = (rejection: Rejection): TestsVerdict => ({ accepted: [], rejected: new Map(bugs.map((_, i) => [i, rejection])) });

  // Whole-file checks: other files untouched, it parses, earlier tests intact, imports, no source reading.
  const touched = changedPaths(input.before, await snapshotTree(root, executor)).filter((p) => p !== workbenchRel);
  if (touched.length > 0) return rejectAll({ reason: "touched_other_files", detail: `Changed other files: ${touched.join(", ")}.` });
  let code: string;
  try {
    code = await readFile(join(root, workbenchRel), "utf8");
  } catch {
    return rejectAll({ reason: "touched_other_files", detail: "The workbench file is missing." });
  }
  const parseError = checkSyntax(workbenchRel, code);
  if (parseError) return rejectAll(parseError);
  const previous = testsOf(workbenchRel, input.previousWorkbench);
  const current = testsOf(workbenchRel, code);
  for (const p of previous) {
    if (current.find((t) => t.name === p.name)?.text !== p.text) {
      return rejectAll({ reason: "touched_other_files", detail: `The earlier test "${p.name}" was changed or removed.` });
    }
  }
  if (new Set(current.map((t) => t.name)).size < current.length) return rejectAll({ reason: "syntax", detail: "Two tests have the same title; every title must be different." });
  let added = current.filter((t) => !previous.some((p) => p.name === t.name));
  if (added.length === 0) return rejectAll({ reason: "touched_other_files", detail: "Found no new test in the workbench file." });
  const wholeFile = checkImports(workbenchRel, code, input.dependencies) ?? checkReadsSource(workbenchRel, code) ?? checkToStringOnImports(workbenchRel, code);
  if (wholeFile) return rejectAll(wholeFile);

  // From here on each test stands alone.
  const dropped = new Map<string, Rejection>();
  const drop = async (test: ExtractedTest, rejection: Rejection) => {
    dropped.set(test.name, { ...rejection, code: test.text });
    added = added.filter((t) => t.name !== test.name);
    code = removeTestFromSource(workbenchRel, code, test.name);
    await writeWorkbench(root, workbenchRel, code);
  };
  const verdict = (accepted: TestsVerdict["accepted"], extra = new Map<number, Rejection>()): TestsVerdict => {
    const caught = new Set(accepted.flatMap((t) => t.catches));
    const rejected = new Map<number, Rejection>();
    for (const [i, bug] of bugs.entries()) {
      if (caught.has(i)) continue;
      const claimed = bug.testName ? dropped.get(bug.testName) : undefined;
      rejected.set(
        i,
        extra.get(i) ??
          claimed ?? { reason: "passes_with_bug", detail: `No new test failed when \`${bug.spec.original}\` was changed to \`${bug.spec.replacement}\`.` },
      );
    }
    return { accepted, rejected };
  };

  // Not compared with tonight's own earlier tests: none of those catches these bugs, which was
  // checked before the session, so a test that does is no copy of them.
  const existing = input.existingTestFiles.map((f) => ({ source: f.path, tests: testsOf(f.path, f.content) }));
  for (const t of added) {
    const duplicate = checkDuplicate(t, existing);
    if (duplicate) await drop(t, duplicate);
  }
  while (added.length > 0) {
    const wrong = await typeErrors(root, workbenchRel);
    if (!wrong) break;
    const inside = testsOf(workbenchRel, code).find((t) => wrong.position >= t.start && wrong.position < t.end);
    const culprit = added.find((t) => t.name === inside?.name);
    if (!culprit) return rejectAll(wrong);
    await drop(culprit, wrong);
  }
  if (added.length === 0) return verdict([]);

  // They pass on the real code, together with the earlier tests, several times in a row.
  let first = await run();
  if (first.code !== 0) {
    for (const t of added) {
      const alone = await run(t.name);
      if (alone.code !== 0) await drop(t, { reason: "fails_on_original", detail: "The test fails on the real code.", errorExcerpt: errorText(alone) });
    }
    if (added.length === 0) return verdict([]);
    first = await run();
    if (first.code !== 0) return rejectAll({ reason: "fails_on_original", detail: "The workbench fails on the real code.", errorExcerpt: errorText(first) });
  }
  for (let i = 1; i < (input.stabilityRuns ?? JUDGE_STABILITY_RUNS); i++) {
    const again = await run();
    if (again.code !== 0) return rejectAll({ reason: "flaky", detail: `Run ${i + 1} failed.`, errorExcerpt: errorText(again) });
  }

  // Each bug, planted: which new test notices it? The one written for it is asked first.
  const infrastructure = new Map<number, Rejection>();
  const catches = new Map<string, number[]>();
  const worksAlone = new Map<string, boolean>();
  for (const [i, bug] of bugs.entries()) {
    const order = [...added].sort((a, b) => Number(b.name === bug.testName) - Number(a.name === bug.testName));
    let killer: ExtractedTest | null = null;
    try {
      killer = await withPlantedMutant(bug.spec, async () => {
        const [claimed, ...rest] = order;
        if (claimed && (await run(claimed.name)).code !== 0) return claimed;
        if (rest.length === 0 || (await run()).code === 0) return null;
        for (const t of rest) if ((await run(t.name)).code !== 0) return t;
        return null;
      });
    } catch (e) {
      if (!(e instanceof PlantError)) throw e;
      infrastructure.set(i, { reason: "infrastructure", detail: e.message });
    }
    if (!killer) continue;
    // A test that needs the others to pass would "fail" with any bug planted.
    if (!worksAlone.has(killer.name)) {
      const alone = await run(killer.name);
      worksAlone.set(killer.name, alone.code === 0);
      if (alone.code !== 0) {
        await drop(killer, { reason: "fails_on_original", detail: "The test fails when it runs on its own on the real code.", errorExcerpt: errorText(alone) });
        continue;
      }
    }
    catches.set(killer.name, [...(catches.get(killer.name) ?? []), i]);
  }

  // A test that catches nothing does not belong in anyone's project.
  const useless = added.filter((t) => !catches.has(t.name));
  for (const t of useless) await drop(t, { reason: "passes_with_bug", detail: "The test passes with the bug planted, so it does not check the changed behaviour." });
  if (added.length === 0) return verdict([], infrastructure);
  if (useless.length > 0) {
    const last = await run();
    if (last.code !== 0) return rejectAll({ reason: "fails_on_original", detail: "The accepted tests fail without the rejected ones.", errorExcerpt: errorText(last) });
  }
  return verdict(added.map((t) => ({ name: t.name, code: t.text, catches: catches.get(t.name) ?? [] })), infrastructure);
}
