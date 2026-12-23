import { describe, expect, it } from "vitest";
import { githubErrorMessage, listPublicRepos, sortChoices } from "../lib/github.ts";
import { describeEvent, judgeChecklist, workerUp } from "../lib/live-view.ts";

describe("live view", () => {
  it("counts the worker as down after 30 seconds without a heartbeat", () => {
    const now = new Date("2026-12-20T20:00:30Z");
    expect(workerUp("2026-12-20T20:00:05Z", now)).toBe(true);
    expect(workerUp("2026-12-20T20:00:00Z", now)).toBe(false);
    expect(workerUp(null, now)).toBe(false);
  });

  it("ticks off the Judge's checks in order and leaves the rest waiting", () => {
    const lines = judgeChecklist([
      { check: "touched_other_files", passed: true, detail: "" },
      { check: "syntax", passed: true, detail: "" },
      { check: "forbidden_import", passed: false, detail: "fs" },
    ]);
    expect(lines.slice(0, 4).map((l) => l.state)).toEqual(["passed", "passed", "failed", "waiting"]);
    expect(lines.at(-1)).toMatchObject({ check: "passes_with_bug", label: "Fails when the bug is planted", state: "waiting" });
    expect(judgeChecklist(null).every((l) => l.state === "waiting")).toBe(true);
  });

  it("puts journal events into words, and still shows events it does not know", () => {
    expect(describeEvent("try.judged", { tryNo: 2, accepted: false, reason: "passes_with_bug" })).toEqual({ text: "Try 2 rejected: passes with bug.", tone: "bad" });
    expect(describeEvent("test.accepted", { name: "allows equal refund" }).tone).toBe("good");
    expect(describeEvent("push.skipped", { reason: "no merged tests" }).text).toBe("No new tests to add here, so nothing was pushed.");
    expect(describeEvent("target.started", { kind: "pr", pr: 7 }).text).toBe("Started on pull request #7.");
    expect(describeEvent("target.started", { kind: "pr" }).text).toBe("Started on a pull request.");
    expect(describeEvent("something.new", {}).text).toBe("something new");
  });
});

describe("repository picker", () => {
  const repo = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    owner: { login: "sayyam" },
    default_branch: "main",
    description: null,
    language: "TypeScript",
    fork: false,
    private: false,
    archived: false,
    stargazers_count: 0,
    pushed_at: "2026-12-01T00:00:00Z",
    ...extra,
  });

  it("lists public, unarchived repositories across pages, TypeScript first", async () => {
    const urls: string[] = [];
    const pages = [
      [...Array.from({ length: 98 }, (_, i) => repo(`r${i}`, { language: "Go" })), repo("secret", { private: true }), repo("old", { archived: true })],
      [repo("shop", { fork: true, default_branch: "trunk" })],
    ];
    const fakeFetch = async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(pages[urls.length - 1] ?? []), { status: 200 });
    };
    const list = await listPublicRepos("sayyam", fakeFetch, "https://api.test");
    expect(urls).toHaveLength(2);
    expect(urls[0]).toBe("https://api.test/users/sayyam/repos?type=owner&sort=pushed&per_page=100&page=1");
    expect(list).toHaveLength(99);
    expect(list[0]).toMatchObject({ name: "shop", fork: true, defaultBranch: "trunk" });
    expect(list.some((r) => r.name === "secret" || r.name === "old")).toBe(false);
  });

  it("reports a GitHub error instead of an empty list", async () => {
    await expect(listPublicRepos("x", async () => new Response("", { status: 403 }))).rejects.toThrow("403");
  });

  it("says when GitHub's hourly limit is used up, and until when", () => {
    const res = new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse("2026-12-20T21:45:00Z") / 1000) } });
    expect(githubErrorMessage(res)).toContain("hourly limit");
    expect(githubErrorMessage(res)).toContain("21:45 UTC");
  });

  it("sorts newer pushes first within a language group", () => {
    const a = { owner: "o", name: "a", defaultBranch: "main", description: null, language: "Go", fork: false, stars: 0, pushedAt: "2026-01-01" };
    const b = { ...a, name: "b", pushedAt: "2026-06-01" };
    const c = { ...a, name: "c", language: "TypeScript", pushedAt: "2025-01-01" };
    expect(sortChoices([a, b, c]).map((r) => r.name)).toEqual(["c", "b", "a"]);
  });
});
