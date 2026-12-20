import type { Metadata } from "next";
import Link from "next/link";
import * as Q from "@saboteur/db";
import { resolveSettings } from "@saboteur/shared";
import { AppHeader } from "@/components/AppHeader.tsx";
import { Skyline } from "@/components/Skyline.tsx";
import { db } from "@/lib/db.ts";
import { dayStamp, duration } from "@/lib/format.ts";
import { requireRepo } from "@/lib/session.ts";

export const metadata: Metadata = { title: "Past nights" };

const STATUS: Record<string, { text: string; color: string }> = {
  queued: { text: "waiting to start", color: "var(--muted-day)" },
  preparing: { text: "starting", color: "var(--blue-deep)" },
  working: { text: "running now", color: "var(--blue-deep)" },
  wrapping_up: { text: "wrapping up", color: "var(--blue-deep)" },
  complete: { text: "complete", color: "var(--blue-deep)" },
  partial: { text: "partial, hit the time limit", color: "var(--orange-deep)" },
  failed: { text: "failed", color: "var(--orange-deep)" },
  stopped: { text: "stopped by hand", color: "var(--muted-day)" },
};

export default async function PastRuns() {
  const { repo } = await requireRepo();
  const tz = resolveSettings(repo.settings).timezone;
  const runs = await Q.listRuns(db(), repo.id);
  return (
    <>
      <AppHeader eyebrow={`${runs.length} NIGHT${runs.length === 1 ? "" : "S"} ON THE JOB`} title="Past nights." lede="Every run, newest first. Each skyline is that night's codebase: orange windows are bugs that still slipped through by morning." note="click one to open its report" />
      <main id="content" tabIndex={-1} className="wrap" style={{ paddingTop: 30, paddingBottom: 160 }}>
        {runs.length === 0 ? <p className="lede">No nights yet. The first one starts at the nightly time in Settings, or with Run now on Home.</p> : null}
        {runs.map((r, i) => {
          const minutes = r.startedAt && r.endedAt ? Math.round((r.endedAt.getTime() - r.startedAt.getTime()) / 60000) : null;
          const st = STATUS[r.status] ?? { text: r.status, color: "var(--muted-day)" };
          const h = r.headline;
          const tests = h ? h.testsAddedMain + h.testsAddedPrs : null;
          return (
            <Link key={r.id} href={`/runs/${r.id}`} className="run-card rise" style={{ ["--d" as string]: `${Math.min(i, 8) * 80}ms` }}>
              <div className="run-sky">
                {r.skyline?.length ? (
                  <Skyline services={r.skyline} width={264} height={84} label={`${r.skyline.length} services`} />
                ) : (
                  <div className="mono" style={{ height: 86, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, color: "#747EA2" }}>
                    {r.hasReport ? "nothing scanned" : "no report"}
                  </div>
                )}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <span style={{ fontSize: 26, fontWeight: 400, letterSpacing: "-0.01em" }}>{dayStamp(r.startedAt ?? r.createdAt, tz)}</span>
                <span className="mono" style={{ fontSize: 14, color: st.color }}>
                  {r.trigger === "manual" ? "started by hand" : "nightly"} · {st.text}
                  {minutes !== null ? ` · ${duration(minutes)}` : ""}
                </span>
                {h ? (
                  <span style={{ fontSize: 16, color: "var(--body-day)" }}>
                    <b style={{ fontWeight: 600 }}>{tests}</b> tests added · <b style={{ fontWeight: 600, color: h.realBugs ? "var(--orange-deep)" : undefined }}>{h.realBugs}</b> real bug{h.realBugs === 1 ? "" : "s"} · <b style={{ fontWeight: 600 }}>{h.prsStrengthened}</b> PR{h.prsStrengthened === 1 ? "" : "s"} strengthened
                  </span>
                ) : null}
              </div>
              <div style={{ textAlign: "right" }}>
                {h?.after !== null && h?.after !== undefined ? (
                  <>
                    <div className="run-pct">
                      {h.after}
                      <span style={{ fontSize: "0.4em", color: "var(--muted-day)" }}>%</span>
                    </div>
                    <div className="hand" style={{ fontSize: 24, color: h.before !== null && h.after > h.before ? "var(--blue-deep)" : "var(--faint-day)" }}>
                      {h.before !== null ? (h.after > h.before ? `up from ${h.before}%` : `was ${h.before}%`) : "caught"}
                    </div>
                  </>
                ) : (
                  <div className="run-pct" style={{ color: "#C9C3B6" }}>--</div>
                )}
              </div>
            </Link>
          );
        })}
      </main>
    </>
  );
}
