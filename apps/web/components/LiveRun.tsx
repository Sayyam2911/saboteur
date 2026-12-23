"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { clock } from "@/lib/format.ts";
import { bugDiff, type DiffLine } from "@/lib/bug-diff.ts";
import type { LiveSnapshot } from "@/lib/live-view.ts";
import { Nox } from "./Nox.tsx";
import { CommandButton } from "./CommandButton.tsx";

// The live run (docs/07 7.2): current target, service and job; the planted bug as a diff;
// Tirion's try; the Judge's checks ticking off; the event stream; the worker heartbeat.
// Polls the journal every 3 seconds; when the run ends, the page reloads into the report.

const POLL_MS = 3_000;

const SIGN: Record<DiffLine["kind"], string> = { same: " ", removed: "-", added: "+" };

/** One-line bugs read as `before → after`; longer ones as a small diff. */
function BugChange({ original, replacement }: { original: string; replacement: string }) {
  const lines = bugDiff(original, replacement);
  if (!lines)
    return (
      <>
        <span style={{ color: "#8D97B8", textDecoration: "line-through" }}>{original.trim()}</span>
        <span style={{ color: "#8D97B8" }}> → </span>
        <mark style={{ color: "#04060D", background: "#FF8A3D", padding: "0 .1em", borderRadius: ".08em" }}>{replacement.trim() || "(removed)"}</mark>
      </>
    );
  return (
    <div
      className="bug-diff"
      role="group"
      aria-label="The planted change"
      tabIndex={0} // NOSONAR S6845: the box scrolls (max-height, overflow: auto); focus is how keyboard users scroll it
    >
      {lines.map((l, i) => (
        <div key={i} className={l.kind}>
          <span className="sign">{SIGN[l.kind]}</span>
          <span>{l.text || " "}</span>
        </div>
      ))}
    </div>
  );
}

export function LiveRun({ initial, timeZone }: { initial: LiveSnapshot; timeZone: string }) {
  const [snap, setSnap] = useState(initial);
  const router = useRouter();

  useEffect(() => {
    let stop = false;
    let busy = false;
    const tick = async () => {
      // A slow answer must not pile requests up behind it.
      if (busy) return;
      busy = true;
      try {
        const res = await fetch("/api/live", { cache: "no-store" });
        if (stop) return;
        if (res.status === 401 || res.status === 404) {
          // Signed out or repository gone: let the server page decide where to go.
          router.refresh();
          return;
        }
        if (res.ok) {
          const next = (await res.json()) as LiveSnapshot;
          if (stop) return;
          if (!next.run) {
            router.refresh();
            return;
          }
          setSnap(next);
        }
      } catch {
        // The next tick tries again.
      } finally {
        busy = false;
      }
    };
    // Only poll while the tab is visible; catch up at once when it comes back (a phone left on
    // the nightstand should not ask the server every 3 seconds all night).
    const id = setInterval(() => {
      if (!document.hidden) void tick();
    }, POLL_MS);
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stop = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router]);

  const { run, worker, job, counts, events } = snap;

  // A tab left open overnight shows the catch count in its title.
  useEffect(() => {
    const base = document.title.replace(/^\(\d+ caught\) /, "");
    document.title = counts.accepted > 0 ? `(${counts.accepted} caught) ${base}` : base;
    return () => {
      document.title = base;
    };
  }, [counts.accepted]);

  // Each time the Judge accepts a test, Nox pops up with the bug in a jar for a few seconds.
  const [caught, setCaught] = useState(0);
  const lastAccepted = useRef(counts.accepted);
  useEffect(() => {
    const gained = counts.accepted - lastAccepted.current;
    lastAccepted.current = counts.accepted;
    if (gained <= 0) return;
    setCaught(gained);
    const t = setTimeout(() => setCaught(0), 4_500);
    return () => clearTimeout(t);
  }, [counts.accepted]);
  const pct = counts.total ? Math.round((counts.done / counts.total) * 100) : 0;

  return (
    <main id="content" tabIndex={-1} style={{ background: "#04060D", color: "#E9ECF6", paddingBottom: 120 }} className="night">
      <div className="caught-toast-slot" role="status" aria-live="polite">
        {caught ? (
          <div className="caught-toast rise">
            <Nox mood="caught" size={72} />
            <span>
              <b style={{ fontWeight: 600, color: "#7FA0FF" }}>Caught.</b> The Judge accepted {caught === 1 ? "a new test" : `${caught} new tests`}.
            </span>
          </div>
        ) : null}
      </div>
      <div className="wrap" style={{ paddingTop: 60 }}>
        <div className="row" style={{ justifyContent: "space-between", gap: 20 }}>
          <div className="mono" style={{ fontSize: 14, color: "#8D97B8", letterSpacing: "0.04em" }}>
            {run ? `${run.trigger === "manual" ? "STARTED BY HAND" : "NIGHTLY RUN"} · SINCE ${clock(run.startedAt, timeZone)}` : ""}
            {run?.deadlineAt ? ` · STOPS BY ${clock(run.deadlineAt, timeZone)}` : ""}
          </div>
          <div className="row" style={{ gap: 10, fontSize: 14 }}>
            <span className={`dot ${worker.up ? "pulse" : ""}`} style={{ background: worker.up ? "#7FA0FF" : "#FF8A3D" }} />
            <span>{worker.up ? "Worker is up" : "Worker is down. It resumes where it stopped when it comes back."}</span>
          </div>
        </div>

        <div style={{ position: "relative" }}>
          <Nox
            mood={worker.up ? "hunting" : "unplugged"}
            size={170}
            labelled
            className="nox-hide-sm"
            style={{ position: "absolute", right: 0, top: 10 }}
          />
        </div>
        <h1 className="page-title" style={{ color: "#E9ECF6" }}>
          {run?.status === "wrapping_up" || run?.stopRequested ? "Wrapping up." : run?.status === "queued" ? "About to start." : "The night shift is on."}
        </h1>

        <div style={{ marginTop: 40 }}>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span style={{ fontSize: 18 }}>
              <b style={{ fontWeight: 500 }}>{counts.done}</b> of {counts.total} missed bugs worked on · <span style={{ color: "#7FA0FF" }}>{counts.accepted} new test{counts.accepted === 1 ? "" : "s"}</span>
            </span>
            {run && !run.stopRequested ? <CommandButton type="stop_run" label="Stop and wrap up" className="btn btn-sm btn-ghost-night" /> : null}
          </div>
          <div style={{ marginTop: 16, height: 10, borderRadius: 5, background: "#141C38", overflow: "hidden" }} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Jobs done">
            <div style={{ height: 10, width: `${pct}%`, background: "linear-gradient(90deg, #FF8A3D, #7FA0FF)", transition: "width 600ms ease" }} />
          </div>
        </div>

        <div className="live-grid">
          <section className="night-panel" aria-label="Current job">
            {job ? (
              <>
                <div className="mono" style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", fontSize: 14, color: "#8D97B8" }}>
                  <span style={{ color: "#FF9A55" }}>{job.service}</span>
                  <span>
                    {job.target} · round {job.round + 1}
                    {job.tryNo ? ` · try ${job.tryNo} of 3` : ""}
                  </span>
                </div>
                <div style={{ marginTop: 28, display: "flex", flexDirection: "column", gap: 14 }}>
                  {job.mutants.map((m, i) => (
                    <div key={i} className="mono" style={{ fontSize: m.description ? 15 : "clamp(20px, 2.2vw, 30px)", letterSpacing: "-0.02em", lineHeight: m.description ? 1.5 : 1.3, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                      <span style={{ fontSize: 14, color: "#8D97B8", letterSpacing: 0, display: "block", marginBottom: 8 }}>line {m.line} · {m.mutator}</span>
                      {m.description ? (
                        <span style={{ display: "block", marginBottom: 12, fontFamily: "var(--sans)", fontSize: "clamp(20px, 2.2vw, 28px)", lineHeight: 1.3, color: "#E9ECF6" }}>
                          With this bug, {m.description}.
                        </span>
                      ) : null}
                      <BugChange original={m.original} replacement={m.replacement} />
                    </div>
                  ))}
                </div>
                {job.testName ? (
                  <p style={{ margin: "28px 0 0", fontSize: 17, color: "#C3CADF" }}>
                    Tirion&apos;s test: <b style={{ fontWeight: 500, color: "#E9ECF6" }}>{job.testName}</b>
                  </p>
                ) : (
                  <p style={{ margin: "28px 0 0", fontSize: 17, color: "#8D97B8" }}>
                    Tirion is writing a test<span className="blink">_</span>
                  </p>
                )}
                <div style={{ marginTop: 28 }}>
                  <div className="mono" style={{ fontSize: 13, color: "#7A84A6", marginBottom: 8 }}>
                    THE JUDGE
                  </div>
                  {job.checks.map((c) => (
                    <div key={c.check} className={`check ${c.state}`}>
                      <i aria-hidden="true" />
                      <span style={{ color: c.state === "waiting" ? "#747EA2" : "#E9ECF6" }}>{c.label}</span>
                      <span className="sr-only">{c.state}</span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <p style={{ margin: 0, fontSize: 18, color: "#A7B0CC" }}>{run?.status === "queued" ? "Waiting for the worker to pick the run up." : "Between tests: planting bugs, reviewing a pull request, merging or checking with SonarQube."}</p>
            )}
          </section>

          <section className="night-panel" aria-label="What happened">
            <div className="mono" style={{ fontSize: 13, color: "#7A84A6", marginBottom: 12 }}>
              THE JOURNAL
            </div>
            <ul className="events" aria-live="polite">
              {events.map((e) => (
                <li key={e.id} className={e.tone}>
                  <span style={{ color: "#747EA2" }}>{clock(e.at, timeZone)}</span>
                  <span>{e.text}</span>
                </li>
              ))}
              {events.length === 0 ? <li>Nothing yet.</li> : null}
            </ul>
          </section>
        </div>
      </div>
    </main>
  );
}
