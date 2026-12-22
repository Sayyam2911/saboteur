"use client";

import { useState } from "react";
import type { ServiceRow } from "@/lib/report-view.ts";
import { CommandButton } from "./CommandButton.tsx";

// "Every service, a little harder to fool.": one table, one row per file. The bar is a single
// line read left to right: caught last night, won overnight, still slipping through.

interface Props {
  services: ServiceRow[];
  bestGain: string | null;
  /** False while the city shows last night: the overnight part of each bar is still empty. */
  after: boolean;
  demo: boolean;
}

const FIRST_TESTS = 4;

/** The same file can be on main and in a pull request on one night. */
const rowId = (v: ServiceRow) => `${v.target}:${v.path}`;
const delay = (ms: number): React.CSSProperties => ({ ["--d" as string]: `${ms}ms` });
const gainText = (gain: number) => (gain > 0 ? `+${gain}` : String(gain));

function Detail({ v, id, demo }: { v: ServiceRow; id: string; demo: boolean }) {
  const [all, setAll] = useState(false);
  const tests = all ? v.tests : v.tests.slice(0, FIRST_TESTS);
  const more = v.tests.length - tests.length;
  return (
    <div id={id} className="svc-detail">
      <div className="svc-facts">
        <span>
          <b>{v.tests.length}</b> test{v.tests.length === 1 ? "" : "s"} added
        </span>
        <span>
          <b>{v.left}</b> bug{v.left === 1 ? "" : "s"} still slip{v.left === 1 ? "s" : ""} through
        </span>
        <span className="mono path">{v.path}</span>
      </div>
      {v.caption ? <p>{v.caption}</p> : null}
      {tests.length > 0 ? (
        <ul>
          {tests.map((t) => (
            <li key={t.testId}>
              <span className="what">
                <b>{t.name}</b>
                <span className="catches">
                  catches <span className="mono">{t.catches.replace(/`/g, "")}</span>
                  {t.state === "unmerged" ? <span className="note-err"> · not merged</span> : null}
                </span>
              </span>
              {t.state === "merged" ? <CommandButton demo={demo} type="drop_test" payload={{ testId: t.testId }} label="Drop this test" /> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {more > 0 ? (
        <button type="button" className="btn btn-sm svc-more" onClick={() => setAll(true)}>
          Show {more} more
        </button>
      ) : null}
    </div>
  );
}

export function Services({ services, bestGain, after, demo }: Props) {
  const [open, setOpen] = useState<string | null>(services[0] ? rowId(services[0]) : null);
  return (
    <section className="rv wrap-narrow" data-rv="services" style={{ paddingTop: 140, paddingBottom: 40 }}>
      <h2 className="svc-title">
        Every service,
        <br />
        <span>a little harder to fool.</span>
      </h2>
      <div className="svc-intro">
        <p>How many planted bugs your tests catch, file by file. Click a service to see what changed.</p>
        {bestGain ? (
          <div className="hand pop" aria-hidden="true" style={{ ...delay(1800), ["--r" as string]: "-2deg" }}>
            {bestGain}
          </div>
        ) : null}
      </div>

      <div className="svc-table">
        <div className="svc-key">
          <span>
            <i className="was" />
            Caught last night
          </span>
          <span>
            <i className="won" />
            Won overnight
          </span>
          <span>
            <i className="left" />
            Still slips through
          </span>
        </div>
        <div className="svc-head" aria-hidden="true">
          <span>Service</span>
          <span />
          <span className="num">Last night</span>
          <span className="num">This morning</span>
          <span className="num">Gain</span>
          <span />
        </div>
        {services.map((v, i) => {
          const id = rowId(v);
          const isOpen = open === id;
          const kept = Math.min(v.before, v.after);
          const won = after ? v.after - kept : 0;
          return (
            <div key={id} className={`svc-row${isOpen ? " open" : ""}`}>
              <button type="button" className="svc" aria-expanded={isOpen} aria-controls={isOpen ? `svc-${i}` : undefined} onClick={() => setOpen(isOpen ? null : id)}>
                <span className="name">
                  {v.name}
                  {v.target === "main" ? null : <span className="mono target">{v.target}</span>}
                </span>
                <span className="bar" aria-hidden="true">
                  <span className="was grow" style={{ ...delay(200 + i * 90), width: `${kept}%` }} />
                  <span className="won" style={{ width: `${won}%`, transitionDelay: `${i * 70}ms` }} />
                </span>
                <span className="num before">
                  <span className="sr-only">last night </span>
                  {v.before}%
                </span>
                <span className="num after">
                  <span className="sr-only">this morning </span>
                  {v.after}%
                </span>
                <span className={`num gain${v.gain > 0 ? " up" : ""}`}>{v.gain === 0 ? "same" : gainText(v.gain)}</span>
                <svg className="chev" aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3.5 6 L8 10.5 L12.5 6" />
                </svg>
              </button>
              {isOpen ? <Detail v={v} id={`svc-${i}`} demo={demo} /> : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
