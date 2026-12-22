import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import * as Q from "@saboteur/db";
import { testsOf } from "../judge/static.ts";

const TEST_SUFFIXES = [".spec.ts", ".test.ts", ".spec.tsx", ".test.tsx"];

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** `src/refunds.service.ts` -> `refunds.service` */
function stem(servicePath: string): string {
  return basename(servicePath).replace(/\.(ts|tsx)$/, "");
}

/** Folders at the top of a repository that hold the tests, away from the code they cover. */
const TEST_ROOTS = ["test", "tests", "__tests__", "spec"];
const UNIT_TEST = /\.(spec|test)\.tsx?$/;
const END_TO_END = /(^|\/)e2e\//;
const WORKBENCH_FILE = /\.saboteur\.(spec|test)\.ts$/;

/** Git patterns that keep every workbench file out of status and commits. */
export const WORKBENCH_IGNORES = ["*.saboteur.test.ts", "*.saboteur.spec.ts"];

export function isWorkbenchFile(rel: string): boolean {
  return WORKBENCH_FILE.test(rel);
}

/** Folder names that hold the tests right beside the code they cover: `lib/__tests__/a.test.ts`. */
const BESIDE = ["__tests__", "tests"];

/** The folder beside the code that these tests live in, if most of them do. */
function besideFolder(tests: readonly string[]): string | undefined {
  return BESIDE.find((name) => tests.filter((f) => f.includes(`/${name}/`)).length * 2 > tests.length);
}

/** Where a tests folder may mirror the service: `test/lib/a` or `test/a` for `lib/a/x.ts`. */
function mirroredDirs(testRoot: string, serviceDir: string): string[] {
  const inner = serviceDir.split("/").slice(1).join("/");
  return [posix.join(testRoot, serviceDir), posix.join(testRoot, inner)];
}

/** The service's real test file, if the project has one next to it or in a tests folder. */
export async function findExistingTestFile(root: string, servicePath: string): Promise<string | null> {
  const dir = posix.dirname(servicePath);
  const name = stem(servicePath);
  const dirs = [dir, ...BESIDE.map((name) => posix.join(dir, name))];
  for (const testRoot of TEST_ROOTS) dirs.push(...mirroredDirs(testRoot, dir), testRoot);
  for (const base of new Set(dirs)) {
    for (const suffix of TEST_SUFFIXES) {
      const rel = posix.join(base, `${name}${suffix}`);
      if (await exists(join(root, rel))) return rel;
    }
  }
  return null;
}

/**
 * `<name>.saboteur.spec.ts` (or `.test.ts`) where the project's own test runner will find it
 * (ADR-0006): many projects only run one of the two endings, or only one folder. It follows the
 * service's existing tests; without any, it follows how most of the project's tests are laid out.
 */
export function workbenchPathFor(servicePath: string, existingTestFile: string | null, projectFiles: readonly string[] = []): string {
  if (existingTestFile) return workbenchIn(posix.dirname(existingTestFile), servicePath, endingOf(existingTestFile));
  const dir = posix.dirname(servicePath);
  const tests = projectFiles.filter((f) => UNIT_TEST.test(f) && !END_TO_END.test(f) && !isWorkbenchFile(f));
  const ending = tests.filter((f) => endingOf(f) === "test").length * 2 > tests.length ? "test" : "spec";
  // The tests of this very folder say more than the project's average.
  const near = tests.filter((f) => [dir, ...BESIDE.map((name) => posix.join(dir, name))].includes(posix.dirname(f)));
  const beside = besideFolder(near.length > 0 ? near : tests);
  if (beside) return workbenchIn(posix.join(dir, beside), servicePath, ending);
  if (near.length > 0) return workbenchIn(dir, servicePath, ending);
  const testRoot = TEST_ROOTS.find((r) => tests.filter((f) => f.startsWith(`${r}/`)).length * 2 > tests.length);
  if (!testRoot) return workbenchIn(dir, servicePath, ending);
  const [full, inner] = mirroredDirs(testRoot, dir) as [string, string];
  const keepsTopFolder = tests.some((f) => f.startsWith(`${testRoot}/${dir.split("/")[0]}/`));
  return workbenchIn(keepsTopFolder ? full : inner, servicePath, ending);
}

function endingOf(testFile: string): "spec" | "test" {
  return /\.spec\.tsx?$/.test(testFile) ? "spec" : "test";
}

function workbenchIn(dir: string, servicePath: string, ending: "spec" | "test"): string {
  return posix.join(dir, `${stem(servicePath)}.saboteur.${ending}.ts`);
}

/** The real test file a workbench becomes when the service has none: same folder, so imports hold. */
export function realTestFileFor(workbenchPath: string): string {
  return workbenchPath.replace(/\.saboteur\.(spec|test)\.ts$/, ".$1.ts");
}

export async function readIfExists(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

export async function writeWorkbench(root: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, rel)), { recursive: true });
  await writeFile(join(root, rel), content, "utf8");
}

/** Tests that still count toward a service's workbench. */
const LIVE_STATES = ["workbench", "sonar_failed"];

/** The workbench as the database knows it: the snapshot taken with the latest live test. */
export async function dbWorkbench(db: Q.Db, serviceId: string): Promise<string> {
  const live = await Q.listTests(db, { serviceId, states: LIVE_STATES });
  const last = live.at(-1);
  return last?.snapshot ?? "";
}

/**
 * Rebuild a service's workbench file from the database, replacing whatever is on disk. Used after
 * every failed try and on resume, so a half-written file never survives (docs/06-durability.md 6.2).
 */
export async function restoreWorkbench(
  db: Q.Db,
  root: string,
  service: { id: string; workbenchPath: string | null },
): Promise<string> {
  if (!service.workbenchPath) return "";
  const content = await dbWorkbench(db, service.id);
  if (content) await writeWorkbench(root, service.workbenchPath, content);
  else await rm(join(root, service.workbenchPath), { force: true });
  return content;
}

/**
 * Take one test out of a service's workbench: its row gets `newState`, and the workbench
 * (rebuilt from the latest live test's snapshot) no longer contains it.
 */
export async function dropTest(
  db: Q.Db,
  root: string,
  service: { id: string; workbenchPath: string | null },
  test: { id: string; name: string },
  newState: "dropped" | "unmerged",
): Promise<void> {
  const live = await Q.listTests(db, { serviceId: service.id, states: LIVE_STATES });
  const current = live.at(-1)?.snapshot ?? "";
  await Q.updateTest(db, test.id, { state: newState });
  if (!service.workbenchPath || !current) return;
  const next = removeTestFromSource(service.workbenchPath, current, test.name);
  const remaining = live.filter((t) => t.id !== test.id);
  const last = remaining.at(-1);
  if (last) {
    await Q.updateTest(db, last.id, { snapshot: next });
    await writeWorkbench(root, service.workbenchPath, next);
  } else {
    await rm(join(root, service.workbenchPath), { force: true });
  }
}

/** Remove one test (by title) from workbench source text. */
export function removeTestFromSource(fileName: string, source: string, testName: string): string {
  const test = testsOf(fileName, source).find((t) => t.name === testName);
  if (!test) return source;
  // Take the whole statement: the call, its trailing semicolon and the line break.
  let end = test.end;
  if (source[end] === ";") end++;
  while (source[end] === "\r" || source[end] === "\n") end++;
  return source.slice(0, test.start) + source.slice(end);
}
