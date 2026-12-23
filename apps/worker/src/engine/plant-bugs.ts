import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as Q from "@saboteur/db";
import { byCodeUnit } from "@saboteur/shared";
import { INSTRUCTIONS, buildBugPlanterPack } from "../ai/prompts.ts";
import type { BugPlanterResult } from "../ai/roles.ts";
import { buildTestCommand, typeErrors } from "../judge/judge.ts";
import { withPlantedMutant, type PlantSpec } from "../mutants/plant.ts";
import { buildSourceMap, toOffset } from "../mutants/analyze.ts";
import { acceptBugs, type RealisticBug } from "../mutants/realistic.ts";
import { StopRequested, type TargetContext } from "./context.ts";
import { readDirectImports, retryInfra } from "./job.ts";

/** Bugs asked for in one pass over a file. Some are always caught or refused; at most three become jobs. */
export const BUGS_ASKED = 5;
/** How much of each imported file the AI is shown: enough for its types. */
const IMPORT_CHARS = 6_000;
/** A run with a bug planted may take this many times as long as without: some bugs never end. */
const SLOWEST = 5;
const SHORTEST_LIMIT_MS = 60_000;

export interface FileToPlant {
  path: string;
  /** Tests that load the file, the closest first. */
  tests: readonly string[];
}

/** Ask the AI for realistic bugs in one file and keep the ones that can be planted. */
export async function inventBugs(ctx: TargetContext, file: FileToPlant, serviceId: string | null, pass: number): Promise<RealisticBug[]> {
  const source = await readFile(join(ctx.root, file.path), "utf8");
  const earlier = serviceId ? await Q.listMutants(ctx.db, serviceId) : [];
  const changed = ctx.changedLines ? (ctx.changedLines.get(file.path) ?? []) : null;
  const imports = await readDirectImports(ctx, file.path, source, IMPORT_CHARS);
  const ai = await retryInfra(ctx, "bug_planter", () =>
    ctx.ai.run({
      role: "bug_planter",
      instructions: INSTRUCTIONS.bug_planter,
      pack: buildBugPlanterPack({
        path: file.path,
        source,
        count: BUGS_ASKED,
        changed,
        imports,
        earlier: earlier.map((m) => ({ line: m.line, what: m.description ?? `${m.original} to ${m.replacement}` })),
      }),
      cwd: ctx.root,
      writablePaths: [],
      timeoutSec: ctx.aiTimeoutSec,
    }),
  );
  const map = buildSourceMap(source);
  const { bugs, refused } = acceptBugs(file.path, source, (ai.output as unknown as BugPlanterResult).bugs, {
    changed,
    taken: earlier.map((m) => ({ start: toOffset(map, m.line, m.column), end: toOffset(map, m.endLine, m.endColumn) })),
    idPrefix: `ai-${pass + 1}-`,
  });
  await ctx.recorder.event("bugs.invented", { file: file.path, bugs: bugs.map((b) => `${b.mutator}: ${b.description}`), refused });
  return bugs;
}

const specOf = (ctx: TargetContext, bug: RealisticBug): PlantSpec => ({
  file: join(ctx.root, bug.path),
  start: bug.start,
  end: bug.end,
  original: bug.original,
  replacement: bug.replacement,
});

/** A bug the compiler would report never reaches anyone's users, so it is no realistic bug. */
export async function onlyCompiling(ctx: TargetContext, bugs: readonly RealisticBug[]): Promise<RealisticBug[]> {
  const [first] = bugs;
  // A file with type errors of its own cannot tell a bug's errors apart.
  if (!first || (await typeErrors(ctx.root, first.path))) return [...bugs];
  const out: RealisticBug[] = [];
  for (const bug of bugs) {
    const wrong = await withPlantedMutant(specOf(ctx, bug), () => typeErrors(ctx.root, bug.path));
    if (wrong) await ctx.recorder.event("bug.refused", { file: bug.path, bug: bug.description, why: wrong.detail.slice(0, 300) });
    else out.push(bug);
  }
  return out;
}

/** One failure says a bug is caught, so the runner stops there instead of running the rest. */
export function stopAtFirstFailure(testCommand: string): string {
  if (/\bvitest\b/.test(testCommand)) return `${testCommand} --bail=1`;
  return /\bjest\b/.test(testCommand) ? `${testCommand} --bail` : testCommand;
}

/**
 * Do the project's own tests notice each bug? The closest tests are asked first, the rest that
 * load the file only when those say nothing. A file that no test loads needs no run.
 */
export async function askTests(ctx: TargetContext, file: FileToPlant & { ownTests: readonly string[] }, bugs: readonly RealisticBug[]): Promise<RealisticBug[]> {
  const own = file.tests.filter((t) => file.ownTests.includes(t));
  const groups = [own, file.tests.filter((t) => !own.includes(t))].filter((g) => g.length > 0);
  if (groups.length === 0 || bugs.length === 0) return [...bugs];
  const command = (tests: readonly string[]) => buildTestCommand(ctx.testCommand, [...tests].sort(byCodeUnit));
  const planted = (tests: readonly string[]) => buildTestCommand(stopAtFirstFailure(ctx.testCommand), [...tests].sort(byCodeUnit));
  const limits: number[] = [];
  for (const g of groups) {
    const run = () => ctx.executor.exec(command(g), { cwd: ctx.root, timeoutMs: ctx.testTimeoutMs });
    let began = Date.now();
    let clean = await run();
    if (clean.code !== 0) {
      // Tests that time out on a busy machine pass on a second try; broken ones fail again.
      began = Date.now();
      clean = await run();
    }
    // Without this, a broken test run would look like tests that catch every bug.
    if (clean.code !== 0) throw new Error(`the tests of ${file.path} fail before any bug is planted: ${(clean.stderr || clean.stdout).slice(-400)}`);
    limits.push(Math.min(ctx.testTimeoutMs, Math.max(SHORTEST_LIMIT_MS, (Date.now() - began) * SLOWEST)));
  }
  const out: RealisticBug[] = [];
  for (const bug of bugs) {
    if (ctx.shouldStop()) throw new StopRequested();
    const caught = await withPlantedMutant(specOf(ctx, bug), async () => {
      for (const [i, g] of groups.entries()) {
        const run = await ctx.executor.exec(planted(g), { cwd: ctx.root, timeoutMs: limits[i] });
        if (run.code !== 0) return true; // a run that never ends counts as caught
      }
      return false;
    });
    out.push({ ...bug, status: caught ? "killed" : "survived", coveredBy: caught ? [] : [...file.tests] });
  }
  return out;
}
