import type { Metadata } from "next";
import Link from "next/link";
import * as Q from "@saboteur/db";
import { resolveSettings, type Report as ReportData } from "@saboteur/shared";
import { AppHeader } from "@/components/AppHeader.tsx";
import { CommandButton } from "@/components/CommandButton.tsx";
import { LiveRun } from "@/components/LiveRun.tsx";
import { Report } from "@/components/Report.tsx";
import { db } from "@/lib/db.ts";
import { liveSnapshot } from "@/lib/live.ts";
import { buildReportView } from "@/lib/report-view.ts";
import { nextShiftLabel } from "@/lib/schedule.ts";
import { requireRepo } from "@/lib/session.ts";
import { nightShift } from "@/lib/shift.ts";

export const metadata: Metadata = { title: "Dashboard" };

// Home (docs/07 7.2): the live view while a run is going, otherwise the latest report.

export default async function Dashboard() {
  const { repo } = await requireRepo();
  const settings = resolveSettings(repo.settings);
  const snapshot = await liveSnapshot(repo.id);
  if (snapshot.run)
    return (
      <>
        <AppHeader />
        <LiveRun initial={snapshot} timeZone={settings.timezone} />
      </>
    );

  const last = await Q.latestReportedRun(db(), repo.id);
  if (last?.report) {
    const report = last.report as unknown as ReportData;
    return (
      <>
        <AppHeader day />
        <main id="content" tabIndex={-1}>
          <div className="wrap row" style={{ justifyContent: "flex-end" }}>
            <CommandButton type="run_now" label="Run now" className="btn btn-sm btn-ink" />
          </div>
          <Report view={buildReportView(report, settings.timezone, await Q.sonarGates(db(), last.id), await Q.targetSpans(db(), last.id))} city={report.services} nextShift={nextShiftLabel(settings.nightlyStart)} dark={await nightShift()} />
        </main>
      </>
    );
  }

  return (
    <main id="content" tabIndex={-1} className="first-night">
      <AppHeader
        nox="sleeping"
        eyebrow={`${repo.owner}/${repo.name}`.toUpperCase()}
        title={
          <>
            The first night
            <br />
            <span style={{ color: "#FF9A55" }}>hasn&apos;t happened yet.</span>
          </>
        }
        lede={`Saboteur starts at ${settings.nightlyStart} (${settings.timezone}). The first run scans all of main, so it takes the longest. Or start one now.`}
        note={snapshot.worker.up ? "the worker is awake and waiting" : "the worker isn't running yet"}
      >
        <CommandButton type="run_now" label="Run now" className="btn btn-orange" />
        <Link href="/sample" className="btn btn-ghost-night">
          See a sample morning
        </Link>
      </AppHeader>
    </main>
  );
}
