import * as Q from "@saboteur/db";
import { decryptSignIn, encryptSignIn, type GitHubSignIn } from "@saboteur/shared/crypto";

/** Renew this long before the token ends, so that no request or push is caught by it. */
const MARGIN_SEC = 10 * 60;

export interface SignInOptions {
  db: Q.Db;
  userId: string;
  encryptionKey: string;
  clientId: string | null;
  clientSecret: string | null;
  fetchFn?: typeof fetch;
  now?: () => number;
}

/** Hands out a working token. `refused` is a token GitHub just answered 401 to. */
export interface TokenSource {
  token(refused?: string): Promise<string>;
}

export const fixedToken = (token: string): TokenSource => ({ token: () => Promise.resolve(token) });

/**
 * The signed-in user's GitHub token, for a night that can outlast it. It is renewed shortly before
 * it ends, or when GitHub refuses it. The stored sign-in is read again each time, so signing in
 * again on the website also rescues a run that is already going.
 */
export class StoredSignIn implements TokenSource {
  private readonly o: SignInOptions;
  private current: GitHubSignIn | null = null;
  private pending: Promise<string> | null = null;

  constructor(options: SignInOptions) {
    this.o = options;
  }

  async token(refused?: string): Promise<string> {
    if (this.current && this.current.accessToken !== refused && !this.endsSoon(this.current)) return this.current.accessToken;
    // One renewal at a time: a refresh token works only once.
    this.pending ??= this.load(refused).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private endsSoon(signIn: GitHubSignIn): boolean {
    const nowSec = (this.o.now ?? Date.now)() / 1000;
    return signIn.expiresAt !== undefined && signIn.expiresAt - nowSec < MARGIN_SEC;
  }

  private async load(refused?: string): Promise<string> {
    const user = await Q.getUser(this.o.db, this.o.userId);
    if (!user) throw new Error("the signed-in user no longer exists");
    let signIn = decryptSignIn(user.accessToken, this.o.encryptionKey);
    if ((signIn.accessToken === refused || this.endsSoon(signIn)) && signIn.refreshToken) signIn = await this.renew(user, signIn.refreshToken);
    this.current = signIn;
    return signIn.accessToken;
  }

  private async renew(user: { githubId: number; login: string }, refreshToken: string): Promise<GitHubSignIn> {
    const { clientId, clientSecret } = this.o;
    if (!clientId || !clientSecret) throw new Error("AUTH_GITHUB_ID and AUTH_GITHUB_SECRET are needed to renew the GitHub sign-in");
    const res = await (this.o.fetchFn ?? fetch)("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token", refresh_token: refreshToken }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };
    if (!body.access_token) throw new Error(`GitHub did not renew the sign-in (${body.error ?? res.status}): sign in to Saboteur again`);
    const nowSec = Math.floor((this.o.now ?? Date.now)() / 1000);
    const signIn: GitHubSignIn = {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresAt: body.expires_in ? nowSec + body.expires_in : undefined,
    };
    // The old pair is dead from here on, so the new one is saved before anything uses it.
    await Q.upsertUser(this.o.db, { githubId: user.githubId, login: user.login, accessToken: encryptSignIn(signIn, this.o.encryptionKey) });
    return signIn;
  }
}
