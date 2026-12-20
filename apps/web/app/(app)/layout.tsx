import * as Q from "@saboteur/db";
import { Logo } from "@/components/Logo.tsx";
import { NavLinks } from "@/components/NavLinks.tsx";
import { db } from "@/lib/db.ts";
import { requireUser } from "@/lib/session.ts";
import { signOutAction } from "../actions.ts";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const repo = await Q.getActiveRepositoryForUser(db(), user.id);
  return (
    <div style={{ background: "#F5F3EF", color: "#0B1024", minHeight: "100vh" }}>
      <header className="wrap topbar">
        <div className="left">
          <Logo href="/dashboard" day />
          <span className="repo">{repo ? `${repo.owner}/${repo.name}` : "no repository yet"}</span>
        </div>
        <nav aria-label="Dashboard">
          <NavLinks />
          <form action={signOutAction} style={{ margin: 0 }}>
            <button type="submit">Sign out {user.login}</button>
          </form>
        </nav>
      </header>
      {children}
    </div>
  );
}
