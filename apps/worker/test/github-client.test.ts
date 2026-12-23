import { describe, expect, it } from "vitest";
import { GitHubRest, MAX_BODY_LENGTH, fitBody, retryDelayMs } from "../src/github/client.ts";
import { fixedToken } from "../src/github/sign-in.ts";

const h = (o: Record<string, string>) => new Headers(o);

describe("retryDelayMs", () => {
  it("honours Retry-After first", () => {
    expect(retryDelayMs(h({ "retry-after": "7" }), 0, 0)).toBe(7000);
  });

  it("waits for the rate-limit window to reset when nothing is left", () => {
    const now = 1_000_000_000;
    expect(retryDelayMs(h({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 30) }), 0, now)).toBe(31_000);
  });

  it("backs off exponentially otherwise, and never waits more than 15 minutes", () => {
    expect(retryDelayMs(h({}), 0, 0)).toBe(2000);
    expect(retryDelayMs(h({}), 3, 0)).toBe(16_000);
    expect(retryDelayMs(h({ "retry-after": "999999" }), 0, 0)).toBe(15 * 60_000);
  });
});

describe("GitHubRest", () => {
  it("cuts a text GitHub would refuse, and leaves any other as it is", () => {
    expect(fitBody("short")).toBe("short");
    const cut = fitBody("x".repeat(MAX_BODY_LENGTH + 1));
    expect(cut).toHaveLength(MAX_BODY_LENGTH);
    expect(cut).toContain("Cut here");
  });

  it("retries a request that timed out, then succeeds", async () => {
    let calls = 0;
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      calls++;
      if (calls === 1) {
        // Hang until the client's timeout aborts us.
        await new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return new Response(JSON.stringify({ sha: "abc" }), { status: 200 });
    }) as typeof fetch;
    const gh = new GitHubRest({ owner: "o", repo: "r", signIn: fixedToken("t"), fetchFn, sleep: async () => {}, timeoutMs: 50 });
    expect(await gh.getBranchSha("main")).toBe("abc");
    expect(calls).toBe(2);
  });
});
