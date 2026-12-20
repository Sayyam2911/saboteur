import type { Metadata } from "next";
import * as Q from "@saboteur/db";
import { AppHeader } from "@/components/AppHeader.tsx";
import { Skyline } from "@/components/Skyline.tsx";
import { db } from "@/lib/db.ts";
import { listPublicRepos, type RepoChoice } from "@/lib/github.ts";
import { seededServices } from "@/lib/skyline.ts";
import { requireUser } from "@/lib/session.ts";
import { chooseRepoAction } from "../../actions.ts";

export const metadata: Metadata = { title: "Choose a repository" };

// Choose repository (docs/07 7.2): the user's public repositories; pick one to monitor.

export default async function ChooseRepo() {
  const user = await requireUser();
  const current = await Q.getActiveRepositoryForUser(db(), user.id);
  let repos: RepoChoice[] = [];
  let error: string | null = null;
  try {
    repos = await listPublicRepos(user.login);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return (
    <>
      <AppHeader
        eyebrow="ONE REPOSITORY AT A TIME"
        title={
          <>
            Which city
            <br />
            <span style={{ color: "#FF9A55" }}>do we sabotage?</span>
          </>
        }
        lede="Pick one of your public repositories. TypeScript projects tested with Jest or Vitest work best. Switching keeps the old one's history."
        note={current ? `watching ${current.name} right now` : "pick one and go to bed"}
      />
      <main id="content" tabIndex={-1} className="wrap" style={{ paddingTop: 60, paddingBottom: 160 }}>
        {error ? (
          <p className="note-err" role="alert">
            Couldn&apos;t list your repositories: {error}. Try again in a minute.
          </p>
        ) : null}
        <div className="repo-grid">
          {repos.map((r, i) => {
            const picked = current?.owner === r.owner && current?.name === r.name;
            return (
              <form key={`${r.owner}/${r.name}`} action={chooseRepoAction} className={`repo-card rise ${picked ? "picked" : ""}`} style={{ ["--d" as string]: `${Math.min(i, 12) * 50}ms` }}>
                <input type="hidden" name="owner" value={r.owner} />
                <input type="hidden" name="name" value={r.name} />
                <input type="hidden" name="defaultBranch" value={r.defaultBranch} />
                <div className="sky">
                  <Skyline services={seededServices(r.name)} width={290} height={70} />
                </div>
                <div>
                  <div style={{ fontSize: 22, fontWeight: 500, letterSpacing: "-0.01em", overflowWrap: "anywhere" }}>{r.name}</div>
                  <div className="mono" style={{ marginTop: 6, fontSize: 13, color: picked ? "#A7B0CC" : "var(--muted-day)" }}>
                    {[r.language ?? "no language", r.fork ? "fork" : null, r.defaultBranch].filter(Boolean).join(" · ")}
                  </div>
                  {r.description ? <p style={{ margin: "10px 0 0", fontSize: 15, lineHeight: 1.45, color: picked ? "#C3CADF" : "#3B4260" }}>{r.description}</p> : null}
                </div>
                <div className="row" style={{ marginTop: "auto", justifyContent: "space-between" }}>
                  {picked ? (
                    <span className="hand" style={{ fontSize: 24, color: "#FF9A55" }}>
                      on the night shift
                    </span>
                  ) : (
                    <span />
                  )}
                  <button type="submit" className={`btn btn-sm ${picked ? "btn-orange" : "btn-outline-day"}`} disabled={picked}>
                    {picked ? "Watching" : "Watch this one"}
                  </button>
                </div>
              </form>
            );
          })}
        </div>
        {!error && repos.length === 0 ? <p className="lede">No public repositories found for {user.login}.</p> : null}
      </main>
    </>
  );
}
