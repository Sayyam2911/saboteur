import type { Metadata } from "next";
import { Logo } from "@/components/Logo.tsx";
import { NightShiftToggle } from "@/components/NightShiftToggle.tsx";
import { Report } from "@/components/Report.tsx";
import { buildReportView } from "@/lib/report-view.ts";
import { SAMPLE_GATES, SAMPLE_REPORT } from "@/lib/sample-report.ts";
import { nightShift } from "@/lib/shift.ts";

export const metadata: Metadata = { title: "A sample morning report" };

export default async function SampleReport() {
  const night = await nightShift();
  const view = buildReportView(SAMPLE_REPORT, "Asia/Kolkata", SAMPLE_GATES);
  return (
    <main id="content" tabIndex={-1} data-shift="" className={night ? "shift-night" : undefined} style={{ background: "var(--paper)", color: "var(--text-day)", minHeight: "100vh" }}>
      <div className="wrap topbar">
        <div className="left">
          <Logo day />
          <span className="repo">{view.repository}</span>
        </div>
        <span className="hand" style={{ fontSize: 24, color: "var(--orange-deep)" }}>
          a sample night, made up for show
        </span>
        <nav aria-label="Display">
          <NightShiftToggle initial={night} />
        </nav>
      </div>
      <Report view={view} city={SAMPLE_REPORT.services} nextShift="tonight, 1:00 AM." demo dark={night} />
    </main>
  );
}
