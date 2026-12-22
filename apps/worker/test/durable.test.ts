import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runOmegaDurableTaskEpoch } from "@future-agi/omega-core";
import { createTestDb } from "@saboteur/db/testing";
import type { Db } from "@saboteur/db";
import { changedPiece, mutatePatterns } from "../src/engine/pieces.ts";
import { Git, inRanges, parseChangedLines, restoreLockfiles } from "../src/git/git.ts";
import { LocalExecutor } from "../src/exec/executor.ts";
import { PostgresDurableTaskJournalStore } from "../src/omega/journal-store.ts";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(async () => {
  await close();
});

describe("PostgresDurableTaskJournalStore", () => {
  it("replays a finished step after a restart instead of running it again", async () => {
    const effects: string[] = [];
    const steps = [
      {
        stepId: "push",
        stepKind: "activity" as const,
        input: { branch: "saboteur/2026-12-21" },
        handler: () => {
          effects.push("pushed");
          return { result: { sha: "abc" } };
        },
      },
      {
        stepId: "comment",
        stepKind: "activity" as const,
        handler: ({ priorResults }: { priorResults: Record<string, unknown> }) => {
          effects.push(`commented on ${(priorResults.push as { sha: string }).sha}`);
          return { result: { id: 1 } };
        },
      },
    ];
    // First "process": the second step fails, as if the worker died there.
    const failing = [
      steps[0]!,
      {
        stepId: "comment",
        stepKind: "activity" as const,
        handler: () => {
          throw new Error("worker killed");
        },
      },
    ];
    const first = await runOmegaDurableTaskEpoch({
      taskId: "run-1",
      epochId: "main",
      steps: failing,
      journal: new PostgresDurableTaskJournalStore(db),
    });
    expect(first.status).toBe("failed");

    // A new process with a new store object over the same database. The failed step is retried
    // under a new epoch id in Saboteur; here the same epoch replays the succeeded step.
    const store = new PostgresDurableTaskJournalStore(db);
    const records = await store.list({ taskId: "run-1" });
    expect(records.map((r) => `${r.stepId}:${r.status}`)).toEqual(["push:succeeded", "comment:failed"]);

    const second = await runOmegaDurableTaskEpoch({
      taskId: "run-1",
      epochId: "main-2",
      steps: [
        { ...steps[0]!, idempotencyKey: records[0]!.idempotencyKey },
        steps[1]!,
      ],
      journal: store,
    });
    expect(second.status).toBe("succeeded");
    // The push ran once, in the first process; the second process replayed it from the journal.
    expect(effects).toEqual(["pushed", "commented on abc"]);
  });
});

describe("git helpers", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -3,0 +4,2 @@ ctx",
    "+x",
    "+y",
    "@@ -10 +12 @@",
    "-z",
    "+w",
    "@@ -20,2 +21,0 @@",
    "-gone1",
    "-gone2",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ /dev/null",
    "@@ -1,3 +0,0 @@",
  ].join("\n");

  it("reads new-side ranges, skips pure deletions and deleted files", () => {
    const changed = parseChangedLines(diff);
    expect([...changed.keys()]).toEqual(["src/a.ts"]);
    expect(changed.get("src/a.ts")).toEqual([
      { start: 4, end: 5 },
      { start: 12, end: 12 },
    ]);
  });

  it("builds Stryker --mutate patterns", () => {
    const changed = parseChangedLines(diff);
    expect(mutatePatterns([changedPiece("src/a.ts", changed.get("src/a.ts")!)])).toEqual(["src/a.ts:4-5", "src/a.ts:12-12"]);
    expect(inRanges(5, changed.get("src/a.ts")!)).toBe(true);
    expect(inRanges(6, changed.get("src/a.ts")!)).toBe(false);
  });

  it("commits without naming any path of the worker's machine, and puts lockfiles back", async () => {
    const root = await mkdtemp(join(tmpdir(), "saboteur-commit-"));
    try {
      const exec = new LocalExecutor();
      const commands: string[] = [];
      const git = new Git({ exec: (c, o) => (commands.push(c), exec.exec(c, o)) }, root);
      await exec.exec("git init -q && git config commit.gpgsign false", { cwd: root });
      await writeFile(join(root, "package-lock.json"), "{}\n");
      await writeFile(join(root, "a.txt"), "a");
      await git.add(["a.txt", "package-lock.json"]);
      await git.commit("test: one\n\n- body line", { email: "saboteur@example.com" });
      // In production this command runs in the run container, where only the checkout exists.
      expect(commands.join("\n")).not.toContain(tmpdir());
      expect(await git.run("log -1 --format=%B")).toContain("- body line");
      expect(await git.run("status --porcelain")).toBe("");

      await writeFile(join(root, "package-lock.json"), "{ }\n");
      await writeFile(join(root, "a.txt"), "b");
      await restoreLockfiles(git);
      expect(await git.modifiedTracked()).toEqual(["a.txt"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never runs the watched repository's own hooks", async () => {
    const root = await mkdtemp(join(tmpdir(), "saboteur-hooks-"));
    try {
      const exec = new LocalExecutor();
      await exec.exec("git init -q && git config commit.gpgsign false && git config core.hooksPath hooks && mkdir hooks", { cwd: root });
      await writeFile(join(root, "hooks/pre-commit"), "#!/bin/sh\nexit 1\n");
      await chmod(join(root, "hooks/pre-commit"), 0o755);
      await writeFile(join(root, "a.txt"), "a");
      const git = new Git(exec, root);
      await git.add(["a.txt"]);
      expect(await git.commit("test: hooks stay off", { email: "saboteur@example.com" })).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
