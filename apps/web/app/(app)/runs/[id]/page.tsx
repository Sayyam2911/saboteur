import Link from "next/link";
import { notFound } from "next/navigation";
import * as Q from "@saboteur/db";
import { resolveSettings, type Report as ReportData } from "@saboteur/shared";
import { Report } from "@/components/Report.tsx";
import { db } from "@/lib/db.ts";
import { buildReportView } from "@/lib/report-view.ts";
import { nextShiftLabel } from "@/lib/schedule.ts";
import { requireRepo } from "@/lib/session.ts";

// One run's report. The main PR description and PR comments link here (REPORT_BASE_URL/runs/<id>).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function RunReport({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { repo } = await requireRepo();
  if (!UUID.test(id)) notFound();
  const run = await Q.getRun(db(), id);
  if (!run || run.repositoryId !== repo.id) notFound();
  const settings = resolveSettings(repo.settings);
  if (!run.report) {
    return (
      <main className="wrap" style={{ paddingBottom: 160 }}>
        <h1 className="page-title">No report for this night.</h1>
        <p className="lede">
          {["complete", "partial", "failed", "stopped"].includes(run.status) ? "The run ended before its report was written." : "This run is still going."}{" "}
          <Link href="/dashboard">Go to the live view</Link>.
        </p>
      </main>
    );
  }
  const report = run.report as unknown as ReportData;
  return <Report view={buildReportView(report, settings.timezone)} city={report.services} nextShift={nextShiftLabel(settings.nightlyStart)} />;
}
