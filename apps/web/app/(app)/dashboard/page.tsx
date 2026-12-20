import * as Q from "@saboteur/db";
import { resolveSettings, type Report as ReportData } from "@saboteur/shared";
import { CommandButton } from "@/components/CommandButton.tsx";
import { LiveRun } from "@/components/LiveRun.tsx";
import { Report } from "@/components/Report.tsx";
import { db } from "@/lib/db.ts";
import { liveSnapshot } from "@/lib/live.ts";
import { buildReportView } from "@/lib/report-view.ts";
import { nextShiftLabel } from "@/lib/schedule.ts";
import { requireRepo } from "@/lib/session.ts";

// Home (docs/07 7.2): the live view while a run is going, otherwise the latest report.

export default async function Dashboard() {
  const { repo } = await requireRepo();
  const settings = resolveSettings(repo.settings);
  const snapshot = await liveSnapshot(repo.id);
  if (snapshot.run) return <LiveRun initial={snapshot} timeZone={settings.timezone} />;

  const last = await Q.latestReportedRun(db(), repo.id);
  if (last?.report) {
    const report = last.report as unknown as ReportData;
    return (
      <>
        <div className="wrap row" style={{ justifyContent: "flex-end" }}>
          <CommandButton type="run_now" label="Run now" className="btn btn-sm btn-ink" />
        </div>
        <Report view={buildReportView(report, settings.timezone)} city={report.services} nextShift={nextShiftLabel(settings.nightlyStart)} />
      </>
    );
  }

  return (
    <main className="wrap" style={{ paddingBottom: 160 }}>
      <h1 className="page-title">
        The first night
        <br />
        <span style={{ color: "#5B6178" }}>hasn&apos;t happened yet.</span>
      </h1>
      <p className="lede">
        Saboteur starts on {repo.owner}/{repo.name} at {settings.nightlyStart} ({settings.timezone}). The first run scans all of main, so it takes the longest. You can also start one now.
      </p>
      <div className="row" style={{ marginTop: 36 }}>
        <CommandButton type="run_now" label="Run now" className="btn btn-orange" />
        <span className="mono" style={{ fontSize: 14, color: "#5B6178" }}>
          worker {snapshot.worker.up ? "is up" : "is not running"}
        </span>
      </div>
    </main>
  );
}
