import * as Q from "@saboteur/db";
import { db } from "@/lib/db.ts";
import { listPublicRepos, type RepoChoice } from "@/lib/github.ts";
import { requireUser } from "@/lib/session.ts";
import { chooseRepoAction } from "../../actions.ts";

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
    <main className="wrap" style={{ paddingBottom: 160 }}>
      <h1 className="page-title">
        Which repository
        <br />
        <span style={{ color: "#5B6178" }}>do we sabotage?</span>
      </h1>
      <p className="lede">One repository at a time. Public TypeScript projects tested with Jest or Vitest work best. Switching keeps the old one&apos;s history.</p>
      {error ? <p className="note-err" role="alert">{error}</p> : null}
      <div style={{ marginTop: 60 }}>
        {repos.map((r) => {
          const picked = current?.owner === r.owner && current?.name === r.name;
          return (
            <form key={`${r.owner}/${r.name}`} action={chooseRepoAction} className="repo-row">
              <input type="hidden" name="owner" value={r.owner} />
              <input type="hidden" name="name" value={r.name} />
              <input type="hidden" name="defaultBranch" value={r.defaultBranch} />
              <div style={{ minWidth: 0, flex: "1 1 320px" }}>
                <div style={{ fontSize: 20, fontWeight: 500 }}>
                  {r.name}
                  {r.fork ? <span className="mono" style={{ fontSize: 13, color: "#5B6178", marginLeft: 10 }}>fork</span> : null}
                </div>
                <div style={{ marginTop: 4, fontSize: 15, color: "#5B6178" }}>
                  {[r.language, r.description].filter(Boolean).join(" · ") || "No description"}
                </div>
              </div>
              <button type="submit" className={`btn btn-sm ${picked ? "btn-ink" : "btn-outline-day"}`} disabled={picked}>
                {picked ? "Watching" : "Watch this one"}
              </button>
            </form>
          );
        })}
        {!error && repos.length === 0 ? <p className="lede">No public repositories found for {user.login}.</p> : null}
      </div>
    </main>
  );
}
