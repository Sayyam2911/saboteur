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

/** The service's real test file, if the project has one next to it or in a tests folder. */
export async function findExistingTestFile(root: string, servicePath: string): Promise<string | null> {
  const dir = posix.dirname(servicePath);
  const name = stem(servicePath);
  const candidates: string[] = [];
  for (const base of [dir, posix.join(dir, "__tests__"), posix.join(dir, "tests"), "test", "tests", "__tests__"]) {
    for (const suffix of TEST_SUFFIXES) candidates.push(posix.join(base, `${name}${suffix}`));
  }
  for (const rel of candidates) {
    if (await exists(join(root, rel))) return rel;
  }
  return null;
}

/** `<name>.saboteur.test.ts` next to the existing tests, or next to the service (ADR-0006). */
export function workbenchPathFor(servicePath: string, existingTestFile: string | null): string {
  const dir = existingTestFile ? posix.dirname(existingTestFile) : posix.dirname(servicePath);
  return posix.join(dir, `${stem(servicePath)}.saboteur.test.ts`);
}

/** The name the project would give the real test file when the service has none. */
export function defaultTestFileFor(servicePath: string): string {
  return posix.join(posix.dirname(servicePath), `${stem(servicePath)}.spec.ts`);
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
