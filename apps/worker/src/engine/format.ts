import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shQuote } from "../exec/executor.ts";
import { testsOf } from "../judge/static.ts";
import type { TargetContext } from "./context.ts";
import { readIfExists } from "./workbench.ts";

const FORMAT_TIMEOUT_MS = 60_000;

async function usesPrettier(root: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    return Boolean(pkg["devDependencies"]?.["prettier"] ?? pkg["dependencies"]?.["prettier"]);
  } catch {
    return false;
  }
}

/**
 * Lay out a test file with the project's own Prettier, when it has one: many projects fail their
 * build on layout alone. `original` is the author's version of the file ("" when it is new). If one
 * of their tests would change, the file stays as it was.
 */
export async function formatLikeProject(ctx: TargetContext, rel: string, original = ""): Promise<void> {
  const path = join(ctx.root, rel);
  const before = await readIfExists(path);
  if (!before || !(await usesPrettier(ctx.root))) return;
  // A failure only means the file keeps its layout.
  await ctx.executor.exec(`npx --no-install prettier --write ${shQuote(rel)}`, { cwd: ctx.root, timeoutMs: FORMAT_TIMEOUT_MS });
  const after = await readIfExists(path);
  if (after === before) return;
  const now = new Map(testsOf(rel, after).map((t) => [t.name, t.text]));
  const changed = testsOf(rel, original).some((t) => now.get(t.name) !== t.text);
  const lost = testsOf(rel, before).some((t) => !now.has(t.name));
  if (changed || lost) await writeFile(path, before, "utf8");
}
