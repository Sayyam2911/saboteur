import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";
import * as Q from "@saboteur/db";
import { encryptSignIn } from "@saboteur/shared/crypto";
import { db } from "./lib/db.ts";
import { isAllowedLogin, requireEnv } from "./lib/env.ts";

// Plain GitHub OAuth through Auth.js (ADR-0002). Saboteur acts as the signed-in user, so the token
// is stored, encrypted with the app key, for the worker. The browser never sees it: the session
// only carries the user's ids and login.

declare module "next-auth" {
  interface Session {
    userId: string;
    login: string;
  }
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  // AUTH_SECRET, AUTH_GITHUB_ID and AUTH_GITHUB_SECRET are read from the environment.
  providers: [GitHub({ authorization: { params: { scope: "read:user public_repo" } } })],
  session: { strategy: "jwt" },
  pages: { signIn: "/", error: "/" },
  trustHost: true,
  callbacks: {
    async signIn({ account, profile }) {
      const login = typeof profile?.login === "string" ? profile.login : "";
      if (!account?.access_token || !login || !isAllowedLogin(login)) return false;
      await Q.upsertUser(db(), {
        githubId: Number(profile?.id ?? account.providerAccountId),
        login,
        accessToken: encryptSignIn(
          { accessToken: account.access_token, refreshToken: account.refresh_token, expiresAt: account.expires_at },
          requireEnv("ENCRYPTION_KEY"),
        ),
      });
      return true;
    },
    async jwt({ token, account, profile }) {
      if (account && profile) {
        const user = await Q.getUserByGithubId(db(), Number(profile.id ?? account.providerAccountId));
        token.userId = user?.id;
        token.login = profile.login;
      }
      return token;
    },
    async session({ session, token }) {
      session.userId = String(token.userId ?? "");
      session.login = String(token.login ?? "");
      return session;
    },
  },
});
