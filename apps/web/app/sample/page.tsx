import type { Metadata } from "next";
import { Logo } from "@/components/Logo.tsx";
import { Report } from "@/components/Report.tsx";
import { buildReportView } from "@/lib/report-view.ts";
import { SAMPLE_REPORT } from "@/lib/sample-report.ts";

export const metadata: Metadata = { title: "Saboteur: a sample morning report" };

export default function SampleReport() {
  const view = buildReportView(SAMPLE_REPORT, "Asia/Kolkata");
  return (
    <main style={{ background: "#F5F3EF", color: "#0B1024", minHeight: "100vh" }}>
      <div className="wrap topbar">
        <div className="left">
          <Logo day />
          <span className="repo">{view.repository}</span>
        </div>
        <span className="hand" style={{ fontSize: 24, color: "#B53D0A" }}>
          a sample night, made up for show
        </span>
      </div>
      <Report view={view} city={SAMPLE_REPORT.services} nextShift="tonight, 1:00 AM." demo />
    </main>
  );
}
