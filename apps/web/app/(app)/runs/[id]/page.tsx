import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import * as Q from "@saboteur/db";
import { resolveSettings, type Report as ReportData } from "@saboteur/shared";
import { AppHeader } from "@/components/AppHeader.tsx";
import { Report } from "@/components/Report.tsx";
import { db } from "@/lib/db.ts";
import { buildReportView } from "@/lib/report-view.ts";
import { nextShiftLabel } from "@/lib/schedule.ts";
import { requireRepo } from "@/lib/session.ts";
import { nightShift } from "@/lib/shift.ts";

export const metadata: Metadata = { title: "Night report" };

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
    const ended = ["complete", "partial", "failed", "stopped"].includes(run.status);
    return (
      <AppHeader title="No report for this night." lede={ended ? "The run ended before its report was written." : "This run is still going."}>
        <Link href={ended ? "/runs" : "/dashboard"} className="btn btn-ghost-night">
          {ended ? "Back to past nights" : "Watch it live"}
        </Link>
      </AppHeader>
    );
  }
  const report = run.report as unknown as ReportData;
  return (
    <>
      <AppHeader day />
      <main id="content" tabIndex={-1}>
        <Report view={buildReportView(report, settings.timezone, await Q.sonarGates(db(), run.id), await Q.targetSpans(db(), run.id))} city={report.services} nextShift={nextShiftLabel(settings.nightlyStart)} dark={await nightShift()} />
      </main>
    </>
  );
}
