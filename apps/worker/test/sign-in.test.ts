import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Q from "@saboteur/db";
import { createTestDb } from "@saboteur/db/testing";
import { decryptSignIn, encryptSignIn, encryptToken, type GitHubSignIn } from "@saboteur/shared/crypto";
import { GitHubRest } from "../src/github/client.ts";
import { StoredSignIn } from "../src/github/sign-in.ts";

const KEY = "app-key";
const NOW = 1_800_000_000;
let t: Awaited<ReturnType<typeof createTestDb>>;
let userId = "";

beforeEach(async () => {
  t = await createTestDb();
});
afterEach(async () => {
  await t.close();
});

const save = async (accessToken: string) => {
  userId = (await Q.upsertUser(t.db, { githubId: 1, login: "s", accessToken })).id;
};
const stored = async (): Promise<GitHubSignIn> => decryptSignIn((await Q.getUser(t.db, userId))?.accessToken ?? "", KEY);

/** GitHub's token address: every refresh token works once. */
function github() {
  const asked: string[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const { refresh_token } = JSON.parse(String(init?.body)) as { refresh_token: string };
    if (asked.includes(refresh_token)) return Response.json({ error: "bad_refresh_token" });
    asked.push(refresh_token);
    return Response.json({ access_token: `new-${asked.length}`, refresh_token: `r-${asked.length + 1}`, expires_in: 28_800 });
  }) as typeof fetch;
  return { asked, fetchFn };
}
const source = (fetchFn?: typeof fetch) =>
  new StoredSignIn({ db: t.db, userId, encryptionKey: KEY, clientId: "id", clientSecret: "secret", fetchFn, now: () => NOW * 1000 });

describe("the saved GitHub sign-in", () => {
  it("renews a token that is about to end, once, and saves the new pair", async () => {
    await save(encryptSignIn({ accessToken: "old", refreshToken: "r-1", expiresAt: NOW + 60 }, KEY));
    const gh = github();
    const signIn = source(gh.fetchFn);
    expect(await Promise.all([signIn.token(), signIn.token(), signIn.token()])).toEqual(["new-1", "new-1", "new-1"]);
    expect(gh.asked).toEqual(["r-1"]);
    expect(await stored()).toEqual({ accessToken: "new-1", refreshToken: "r-2", expiresAt: NOW + 28_800 });
  });

  it("leaves a token alone that lasts, also one stored the old way", async () => {
    await save(encryptToken("gho_plain", KEY));
    const gh = github();
    expect(await source(gh.fetchFn).token()).toBe("gho_plain");
    expect(gh.asked).toEqual([]);
  });

  it("picks up a new sign-in when GitHub refuses the old token in the middle of a run", async () => {
    await save(encryptToken("old", KEY));
    const signIn = source();
    await signIn.token();
    await save(encryptToken("fresh", KEY));
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      return auth === "Bearer fresh" ? Response.json({ sha: "abc" }) : new Response("Bad credentials", { status: 401 });
    }) as typeof fetch;
    expect(await new GitHubRest({ owner: "o", repo: "r", signIn, fetchFn }).getBranchSha("main")).toBe("abc");
  });

  it("asks for a new sign-in when nothing can renew the old one", async () => {
    await save(encryptToken("old", KEY));
    const refuse = (async () => new Response("Bad credentials", { status: 401 })) as typeof fetch;
    const gh = new GitHubRest({ owner: "o", repo: "r", signIn: source(), fetchFn: refuse });
    await expect(gh.getBranchSha("main")).rejects.toThrow(/sign in to Saboteur again/);
  });
});
