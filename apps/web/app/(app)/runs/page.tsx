import Link from "next/link";
import * as Q from "@saboteur/db";
import { resolveSettings } from "@saboteur/shared";
import { db } from "@/lib/db.ts";
import { dayStamp, duration } from "@/lib/format.ts";
import { requireRepo } from "@/lib/session.ts";

const STATUS: Record<string, string> = {
  queued: "waiting to start",
  preparing: "starting",
  working: "running now",
  wrapping_up: "wrapping up",
  complete: "complete",
  partial: "partial (time limit)",
  failed: "failed",
  stopped: "stopped by hand",
};

export default async function PastRuns() {
  const { repo } = await requireRepo();
  const tz = resolveSettings(repo.settings).timezone;
  const runs = await Q.listRuns(db(), repo.id);
  return (
    <main className="wrap" style={{ paddingBottom: 160 }}>
      <h1 className="page-title">Past nights.</h1>
      <p className="lede">Every run, newest first. Each opens its morning report.</p>
      <div style={{ marginTop: 60 }}>
        {runs.length === 0 ? <p className="lede">No runs yet.</p> : null}
        {runs.map((r) => {
          const minutes = r.startedAt && r.endedAt ? Math.round((r.endedAt.getTime() - r.startedAt.getTime()) / 60000) : null;
          return (
            <Link key={r.id} href={`/runs/${r.id}`} className="repo-row" style={{ textDecoration: "none" }}>
              <span style={{ fontSize: 20 }}>{dayStamp(r.startedAt ?? r.createdAt, tz)}</span>
              <span className="mono" style={{ fontSize: 14, color: r.status === "failed" ? "#B53D0A" : "#5B6178" }}>
                {r.trigger} · {STATUS[r.status] ?? r.status}
                {minutes !== null ? ` · ${duration(minutes)}` : ""}
                {r.hasReport ? "" : " · no report"}
              </span>
            </Link>
          );
        })}
      </div>
    </main>
  );
}
