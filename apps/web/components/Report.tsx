"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { reportCity, type CityService } from "@/lib/city.ts";
import type { ReportView } from "@/lib/report-view.ts";
import { City } from "./City.tsx";
import { Nox } from "./Nox.tsx";
import { CommandButton } from "./CommandButton.tsx";

// The morning report (docs/07 7.1, website design "Report"). The city opens as last night and
// ripples into this morning; sections play their hand-drawn notes as they scroll in. With
// reduce-motion on, everything is simply in its final place.

interface Props {
  view: ReportView;
  city: CityService[];
  nextShift: string;
  /** The sample report shows the buttons but sends nothing. */
  demo?: boolean;
  /** Night shift is on: draw the city in night colours. */
  dark?: boolean;
}

function useReduceMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduce(mq.matches);
    const on = () => setReduce(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return reduce;
}

/** Counts a number up (or down) when `to` changes. */
function CountUp({ to, from = 0, ms = 1400, start = true }: { to: number; from?: number; ms?: number; start?: boolean }) {
  const [n, setN] = useState(from);
  const reduce = useReduceMotion();
  const last = useRef(from);
  useEffect(() => {
    if (!start) return;
    if (reduce) {
      setN(to);
      last.current = to;
      return;
    }
    const a = last.current;
    const t0 = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / ms);
      const e = 1 - Math.pow(1 - p, 3);
      const v = Math.round(a + (to - a) * e);
      setN(v);
      if (p < 1) raf = requestAnimationFrame(step);
      else last.current = to;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [to, ms, start, reduce]);
  return <>{n}</>;
}

/** Marks `.rv` sections "on" once they scroll into view, so their entrances play then. */
function useReveal(root: React.RefObject<HTMLDivElement | null>, onReveal: (el: Element) => void) {
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    el.classList.add("js");
    const secs = el.querySelectorAll(".rv");
    if (!("IntersectionObserver" in window)) {
      secs.forEach((s) => {
        s.classList.add("on");
        onReveal(s);
      });
      return;
    }
    const io = new IntersectionObserver(
      (entries) =>
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add("on");
            onReveal(e.target);
            io.unobserve(e.target);
          }
        }),
      { threshold: 0.12 },
    );
    secs.forEach((s) => io.observe(s));
    return () => io.disconnect();
  }, [root, onReveal]);
}

const TONE = { blue: "var(--blue-deep)", orange: "var(--orange-deep)", ink: "var(--text-day)", muted: "var(--muted-day)" } as const;

function Squiggle({ color, delay }: { color: string; delay: number }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 200 20" preserveAspectRatio="none" style={{ position: "absolute", left: 0, bottom: -14, width: "100%", height: 14, overflow: "visible" }}>
      <path className="draw" pathLength={1} style={{ ["--d" as string]: `${delay}ms`, ["--dur" as string]: "700ms", stroke: color }} d="M4 12 C 50 4, 120 18, 196 6" fill="none" strokeWidth="4" strokeLinecap="round" />
    </svg>
  );
}

/** Three little drawings, one per pattern card. */
function PatternDoodle({ i }: { i: number }) {
  const d = (ms: number): React.CSSProperties => ({ ["--d" as string]: `${ms}ms` });
  if (i % 3 === 0)
    return (
      <svg aria-hidden="true" width="100%" height="96" viewBox="0 0 300 96" style={{ overflow: "visible" }}>
        <g fill="none" stroke="#0B1024" strokeWidth="2.4" strokeLinecap="round">
          <path className="draw" pathLength={1} style={d(300)} d="M6 62 C 80 60, 190 64, 290 61" />
          <path className="draw" pathLength={1} style={{ ...d(900), ["--dur" as string]: "400ms" }} d="M170 50 L170 74" />
        </g>
        <g className="edge" style={{ ["--to" as string]: "130px" }}>
          <circle cx="40" cy="62" r="9" fill="#FF8A3D" />
        </g>
        <g className="pop" style={d(1400)}>
          <text x="150" y="30" fontFamily="Caveat, cursive" fontSize="27" fill="#B53D0A">
            right on the edge!
          </text>
        </g>
      </svg>
    );
  if (i % 3 === 1)
    return (
      <svg aria-hidden="true" width="100%" height="96" viewBox="0 0 300 96" style={{ overflow: "visible" }}>
        <g fill="none" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
          <path className="draw" pathLength={1} style={d(300)} stroke="#0B1024" d="M6 50 L90 50" />
          <path className="draw" pathLength={1} style={d(900)} stroke="#0B1024" d="M90 50 C 130 50, 140 20, 220 20" />
          <path className="draw" pathLength={1} style={d(900)} stroke="#2448C9" d="M90 50 C 130 50, 140 80, 220 80" />
          <path className="draw" pathLength={1} style={{ ...d(1700), ["--dur" as string]: "300ms" }} stroke="#2448C9" d="M212 72 L222 80 L212 88" />
        </g>
        <g className="pop" style={d(2000)}>
          <text x="230" y="86" fontFamily="Caveat, cursive" fontSize="25" fill="#2448C9">
            now tested
          </text>
        </g>
      </svg>
    );
  return (
    <svg aria-hidden="true" width="100%" height="96" viewBox="0 0 300 96" style={{ overflow: "visible" }}>
      <g fill="none" stroke="#0B1024" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path className="draw" pathLength={1} style={d(300)} d="M20 90 L20 44 L76 44 L76 90" />
        <path className="draw" pathLength={1} style={d(700)} d="M30 58 L66 58 M30 68 L60 68 M30 78 L64 78" />
      </g>
      {[0, 1, 2].map((k) => (
        <text key={k} className="z" style={{ animationDelay: `${k}s` }} x="86" y="44" fontFamily="Caveat, cursive" fontSize="26" fill="#5B6178" fontWeight="700">
          z
        </text>
      ))}
      <g className="pop" style={d(1400)}>
        <text x="140" y="84" fontFamily="Caveat, cursive" fontSize="25" fill="#5B6178">
          worth a look
        </text>
      </g>
    </svg>
  );
}

function Stars() {
  const stars = useMemo(() => {
    let seed = 5;
    const rr = () => {
      seed = (seed * 9301 + 49297) % 233280;
      return seed / 233280;
    };
    return Array.from({ length: 46 }, () => ({ x: Math.round(rr() * 1000) / 10, y: Math.round(34 + rr() * 50), s: rr() < 0.2 ? 3 : 2, t: (2 + rr() * 3).toFixed(1), dl: Math.round(rr() * 3000) }));
  }, []);
  return (
    <div aria-hidden="true">
      {stars.map((st, i) => (
        <span key={i} className="star tw" style={{ ["--t" as string]: `${st.t}s`, left: `${st.x}%`, top: `${st.y}%`, width: st.s, height: st.s, animationDelay: `${st.dl}ms` }} />
      ))}
    </div>
  );
}

export function Report({ view, city, nextShift, demo = false, dark = false }: Props) {
  const [mode, setMode] = useState<"before" | "after">("before");
  const [open, setOpen] = useState<string | null>(view.services[0]?.path ?? null);
  const [showAll, setShowAll] = useState<string | null>(null);
  const reduce = useReduceMotion();
  const root = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const onReveal = useMemo(
    () => (el: Element) => {
      const id = el.getAttribute("data-rv");
      if (id) setRevealed((s) => new Set(s).add(id));
    },
    [],
  );
  useReveal(root, onReveal);

  // The morning moment: the city opens as last night, then ripples into this morning.
  useEffect(() => {
    const t = setTimeout(() => setMode("after"), reduce ? 0 : 900);
    return () => clearTimeout(t);
  }, [reduce]);

  const after = mode === "after";
  const towers = useMemo(() => reportCity(city, mode), [city, mode]);
  const pct = after ? view.after : view.before;
  const bugCount = view.bugs.length;
  const d = (ms: number, r?: string): React.CSSProperties => ({ ["--d" as string]: `${ms}ms`, ...(r ? { ["--r" as string]: r } : {}) });

  return (
    <div ref={root} className="report">
      {/* HERO: the city by day */}
      <section className="rv wrap report-hero" data-rv="hero">
        <div className="sun sunglow" aria-hidden="true" />
        <City towers={towers} size={34} plate={660} variant="day" dark={dark} style={{ left: "70%", top: "58%" }} />

        <div aria-hidden="true" style={{ position: "absolute", right: 40, top: 640, width: 290, zIndex: 3 }}>
          <svg width="120" height="90" viewBox="0 0 120 90" style={{ position: "absolute", left: -116, top: -78, overflow: "visible" }}>
            <g fill="none" stroke="#2448C9" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
              <path className="draw" pathLength={1} style={d(2600)} d="M112 76 C 80 80, 40 60, 22 18" />
              <path className="draw" pathLength={1} style={{ ...d(3400), ["--dur" as string]: "300ms" }} d="M12 30 L22 16 L36 26" />
            </g>
          </svg>
          <div className="hand pop" style={{ ...d(2900, "-3deg"), fontSize: 27, lineHeight: 1.05, color: "var(--blue-deep)" }}>
            {after ? view.cityNote.after : view.cityNote.before}
          </div>
        </div>

        <div style={{ position: "relative", zIndex: 2, maxWidth: 640 }}>
          <div className="mono" style={{ fontSize: 14, color: "var(--muted-day)", letterSpacing: "0.04em" }}>
            {view.stamp}
            {view.duration ? ` · ${view.duration.toUpperCase()}` : ""}
            {view.partial ? " · PARTIAL NIGHT" : ""}
          </div>
          <div style={{ position: "relative", display: "inline-block" }}>
            <h1 className="big-pct">
              {pct === null ? "--" : <CountUp to={pct} from={view.before ?? 0} ms={1600} />}
              <small>%</small>
            </h1>
            <svg aria-hidden="true" viewBox="0 0 400 260" preserveAspectRatio="none" style={{ position: "absolute", left: -36, top: -6, width: "calc(100% + 60px)", height: "calc(100% + 30px)", overflow: "visible", pointerEvents: "none" }}>
              <path className="draw" pathLength={1} style={{ ...d(2200), ["--dur" as string]: "1300ms" }} d="M210 24 C 90 10, 14 60, 20 140 C 26 220, 150 252, 270 236 C 380 220, 398 120, 352 60 C 316 16, 240 8, 170 22" fill="none" stroke="#FF8A3D" strokeWidth="4" strokeLinecap="round" />
            </svg>
            <div className="hand pop" aria-hidden="true" style={{ ...d(3300, "6deg"), position: "absolute", right: -150, top: 40, fontSize: 34, color: "var(--orange-deep)", whiteSpace: "nowrap" }}>
              {after ? view.deltaNote.after : view.deltaNote.before}
            </div>
            <Nox mood="morning" size={150} className="nox-hide-sm pop" style={{ ...d(3600), position: "absolute", right: -200, top: 96 }} />
          </div>
          <p style={{ margin: "28px 0 0", fontSize: "clamp(22px, 2.3vw, 32px)", lineHeight: 1.25, fontWeight: 300, maxWidth: 560 }}>{after ? view.heroLine.after : view.heroLine.before}</p>
          <div className="row" style={{ marginTop: 36, gap: 14 }}>
            <div role="group" aria-label="Show the city" className="toggle">
              <button type="button" aria-pressed={!after} onClick={() => setMode("before")}>
                Last night
              </button>
              <button type="button" aria-pressed={after} onClick={() => setMode("after")}>
                This morning
              </button>
            </div>
            <span className="hand" aria-hidden="true" style={{ fontSize: 25, color: "var(--muted-day)" }}>
              &lt;- flip it, watch the city
            </span>
          </div>
          <div className="legend">
            <span>
              <i style={{ background: "var(--blue-deep)" }} />
              Planted bug, caught
            </span>
            <span>
              <i style={{ background: "#FF8A3D" }} />
              Planted bug, still slips through
            </span>
            <span>Each block is one file. Taller = more planted bugs.</span>
          </div>
        </div>
      </section>

      {/* three numbers */}
      <section className="rv wrap stats" data-rv="stats">
        {view.stats.map((s, i) => (
          <div key={s.label} className="stat rise" style={d(i * 150)}>
            <div className="n" style={{ color: TONE[s.tone] }}>
              <CountUp to={s.n} start={revealed.has("stats")} />
              <Squiggle color={TONE[s.tone]} delay={1300 + i * 150} />
            </div>
            <div className="l">{s.label}</div>
            <div className="s">{s.sub}</div>
          </div>
        ))}
      </section>

      {/* REAL BUGS */}
      {bugCount > 0 ? (
        <section className="rv bugs" data-rv="bugs">
          <div style={{ maxWidth: 1280, margin: "0 auto" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 30, flexWrap: "wrap" }}>
              <div>
                <div className="mono" style={{ fontSize: 14, color: "#FF9A55", letterSpacing: "0.04em" }}>
                  {bugCount} REAL BUG{bugCount === 1 ? "" : "S"}
                </div>
                <h2 style={{ margin: "18px 0 0", fontWeight: 300, fontSize: "clamp(44px, 6vw, 92px)", lineHeight: 0.98, letterSpacing: "-0.04em", maxWidth: 1000 }}>
                  Not planted by us.
                  <br />
                  <span style={{ color: "#7A84A6" }}>Already in your code.</span>
                </h2>
              </div>
              <div aria-hidden="true" className="pop" style={{ ...d(400), position: "relative", width: 200, height: 140, marginRight: 40 }}>
                <div className="crawl" style={{ position: "absolute", left: 30, top: 10 }}>
                  <svg width="120" height="110" viewBox="0 0 120 110" style={{ overflow: "visible" }}>
                    <g fill="none" stroke="#FF9A55" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                      <g className="legA">
                        <path d="M40 48 L18 38" />
                        <path d="M38 66 L14 70" />
                        <path d="M44 82 L26 98" />
                      </g>
                      <g className="legB">
                        <path d="M80 48 L102 38" />
                        <path d="M82 66 L106 70" />
                        <path d="M76 82 L94 98" />
                      </g>
                      <ellipse className="draw" pathLength={1} style={d(600)} cx="60" cy="66" rx="24" ry="30" fill="#1A1020" />
                      <path className="draw" pathLength={1} style={{ ...d(1200), ["--dur" as string]: "500ms" }} d="M60 38 L60 96" />
                      <circle className="draw" pathLength={1} style={{ ...d(1000), ["--dur" as string]: "500ms" }} cx="60" cy="30" r="11" fill="#1A1020" />
                      <path d="M54 21 C 50 10, 44 6, 38 6" />
                      <path d="M66 21 C 70 10, 76 6, 82 6" />
                      <circle cx="52" cy="58" r="3" fill="#FF9A55" stroke="none" />
                      <circle cx="68" cy="74" r="3" fill="#FF9A55" stroke="none" />
                      <circle cx="66" cy="54" r="2.4" fill="#FF9A55" stroke="none" />
                    </g>
                  </svg>
                </div>
                <div className="hand" style={{ position: "absolute", right: -30, bottom: -18, fontSize: 26, color: "#FFB78A", transform: "rotate(-6deg)", whiteSpace: "nowrap" }}>
                  {bugCount === 1 ? "caught a real one!" : `caught ${bugCount} real ones!`}
                </div>
              </div>
            </div>
            <div className="bug-grid" style={{ marginTop: 80, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(420px, 100%), 1fr))", gap: 28 }}>
              {view.bugs.map((b, i) => (
                <article key={b.analysisId} className="bug rise" style={d(200 + i * 200)}>
                  <div className="glow" />
                  <Nox mood="realbug" size={130} className="nox-peek nox-hide-sm" style={{ position: "absolute", right: -14, bottom: -20 }} />
                  <div className="mono" style={{ position: "relative", display: "flex", justifyContent: "space-between", gap: 16, flexWrap: "wrap", fontSize: 14 }}>
                    <span style={{ color: "#FF9A55" }}>{b.file}</span>
                    <span style={{ color: "#A7B0CC" }}>{b.where}</span>
                  </div>
                  <h3 style={{ position: "relative", margin: "36px 0 0", fontSize: "clamp(28px, 2.6vw, 38px)", fontWeight: 400, lineHeight: 1.12, letterSpacing: "-0.02em" }}>{b.title}</h3>
                  <p style={{ position: "relative", margin: "16px 0 0", fontSize: 18, lineHeight: 1.45, color: "#C3CADF" }}>{b.question}</p>
                  {b.code ? (
                    <div style={{ position: "relative", marginTop: 44 }}>
                      <pre>{b.code}</pre>
                      <div className="hand pop" aria-hidden="true" style={{ ...d(1900 + i * 300, "-4deg"), position: "absolute", right: 10, top: -34, fontSize: 25, color: "#FFB78A" }}>
                        {b.note}
                      </div>
                    </div>
                  ) : null}
                  <div style={{ position: "relative", marginTop: 28, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 20, fontSize: 15, lineHeight: 1.5 }}>
                    <div>
                      <div className="kv">FIX, IN WORDS</div>
                      <div style={{ marginTop: 6 }}>{b.fix || "No fix suggested."}</div>
                    </div>
                    <div>
                      <div className="kv">HOW SURE</div>
                      <div style={{ marginTop: 10, height: 6, borderRadius: 3, background: "#1E2648" }}>
                        <div className="grow" style={{ ...d(1200 + i * 300), height: 6, borderRadius: 3, width: `${b.confidence}%`, background: "#FF8A3D" }} />
                      </div>
                      <div style={{ marginTop: 8 }}>{b.confidenceText}</div>
                    </div>
                  </div>
                  <details style={{ position: "relative", marginTop: 20 }}>
                    <summary>Why?</summary>
                    <p style={{ margin: "8px 0 0", fontSize: 15, lineHeight: 1.6, color: "#C3CADF", whiteSpace: "pre-wrap" }}>{b.reasoning}</p>
                  </details>
                  <div style={{ position: "relative", marginTop: 16 }}>
                    <CommandButton demo={demo} type="mark_bug_fine" payload={{ analysisId: b.analysisId }} label="Yes, that's intended" className="btn btn-sm btn-ghost-night" />
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>
      ) : null}

      {/* SERVICES */}
      {view.services.length > 0 ? (
        <section className="rv wrap-narrow" data-rv="services" style={{ paddingTop: 140, paddingBottom: 40 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 30, flexWrap: "wrap" }}>
            <h2 style={{ margin: 0, fontWeight: 300, fontSize: "clamp(44px, 5.4vw, 84px)", lineHeight: 0.98, letterSpacing: "-0.04em" }}>
              Every service,
              <br />a little harder to fool.
            </h2>
            <p style={{ margin: 0, maxWidth: 340, fontSize: 17, lineHeight: 1.5, color: "var(--muted-day)" }}>The faint bar is last night. The solid bar is this morning. Click a service to see what changed.</p>
          </div>
          <div style={{ marginTop: 70 }}>
            {view.services.map((v, i) => {
              const shown = after ? v.after : v.before;
              const strong = v.gain > 20;
              const isOpen = open === v.path;
              return (
                <div key={v.path}>
                  <button type="button" className="svc" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : v.path)}>
                    <span style={{ fontSize: 20, fontWeight: 500 }}>
                      {v.name}
                      {v.target !== "main" ? (
                        <span className="mono" style={{ fontSize: 13, color: "var(--muted-day)", marginLeft: 8 }}>
                          {v.target}
                        </span>
                      ) : null}
                    </span>
                    <span className="bar">
                      <span className="b grow" style={{ ...d(200 + i * 90), width: `${v.before}%` }} />
                      <span className="a grow" style={{ ...d(700 + i * 110), width: `${shown}%`, background: strong ? "var(--blue-deep)" : "#5A6FB8" }} />
                    </span>
                    <span className="mono" style={{ fontSize: 16, textAlign: "right" }}>
                      <span style={{ color: "var(--faint-day)" }}>{v.before}</span> → <b>{shown}%</b>
                    </span>
                    <span className="hand pop" style={{ ...d(1500 + i * 110, "-5deg"), fontSize: 27, color: strong ? "var(--blue-deep)" : "var(--faint-day)" }}>
                      {after && v.gain > 0 ? `+${v.gain}` : ""}
                    </span>
                  </button>
                  {isOpen ? (
                    <div className="svc-detail">
                      <div className="row" style={{ gap: 40 }}>
                        <span>
                          <b>{v.tests.length}</b> test{v.tests.length === 1 ? "" : "s"} added
                        </span>
                        <span>
                          <b>{v.left}</b> bug{v.left === 1 ? "" : "s"} still slip through
                        </span>
                        <span className="mono" style={{ fontSize: 13, color: "var(--muted-day)" }}>
                          {v.path}
                        </span>
                      </div>
                      {v.caption ? <span style={{ color: "var(--muted-day)" }}>{v.caption}</span> : null}
                      {v.tests.length > 0 ? (
                        <ul>
                          {(showAll === v.path ? v.tests : v.tests.slice(0, 4)).map((t) => (
                            <li key={t.testId}>
                              <span>
                                <b style={{ fontWeight: 500 }}>{t.name}</b>
                                <span style={{ color: "var(--muted-day)" }}> catches {t.catches.replace(/`/g, "")}</span>
                                {t.state === "unmerged" ? <span className="note-err"> · not merged</span> : null}
                              </span>
                              {t.state === "merged" ? <CommandButton demo={demo} type="drop_test" payload={{ testId: t.testId }} label="Drop this test" /> : null}
                            </li>
                          ))}
                          {v.tests.length > 4 && showAll !== v.path ? (
                            <li>
                              <button type="button" className="btn btn-sm" style={{ paddingLeft: 0, color: "var(--blue-deep)" }} onClick={() => setShowAll(v.path)}>
                                Show {v.tests.length - 4} more
                              </button>
                            </li>
                          ) : null}
                        </ul>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          {view.bestGain ? (
            <div className="hand pop" aria-hidden="true" style={{ ...d(2600, "2deg"), margin: "26px 0 0 auto", width: "max-content", maxWidth: "100%", fontSize: 28, color: "var(--blue-deep)" }}>
              {view.bestGain}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* PATTERNS */}
      {view.patterns.length > 0 ? (
        <section className="rv wrap-narrow" data-rv="patterns" style={{ paddingTop: 120, paddingBottom: 40 }}>
          <div className="mono" style={{ fontSize: 14, color: "var(--muted-day)", letterSpacing: "0.04em" }}>
            WHAT YOUR TESTS KEEP MISSING
          </div>
          <div style={{ marginTop: 40, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(300px, 100%), 1fr))", gap: 24 }}>
            {view.patterns.map((p, i) => (
              <div key={i} className="pattern rise" style={d(i * 150)}>
                <PatternDoodle i={i} />
                <div style={{ marginTop: 18, fontSize: 22, lineHeight: 1.3, letterSpacing: "-0.01em" }}>{p}</div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* PULL REQUESTS */}
      {view.prs.length > 0 ? (
        <section className="rv wrap-narrow" data-rv="prs" style={{ paddingTop: 120, paddingBottom: 40 }}>
          <h2 style={{ margin: 0, fontWeight: 300, fontSize: "clamp(40px, 4.6vw, 72px)", lineHeight: 1, letterSpacing: "-0.04em" }}>
            {view.prs.length === 1 ? "One pull request," : `${view.prs.length} pull requests,`}
            <br />
            <span style={{ color: "var(--muted-day)" }}>checked before you review {view.prs.length === 1 ? "it" : "them"}.</span>
          </h2>
          <div style={{ marginTop: 60, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(270px, 1fr))", gap: 20 }}>
            {view.prs.map((r, i) => (
              <a key={r.number} href={r.url} className={`pr rise ${r.dark ? "dark" : ""} ${r.muted ? "muted" : ""}`} style={d(i * 120)}>
                <div style={{ fontWeight: 200, fontSize: 64, lineHeight: 1, letterSpacing: "-0.04em" }}>#{r.number}</div>
                <div style={{ marginTop: 20, display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {r.tags.map((g) => (
                    <span key={g.text} className={`tag ${g.tone}`}>
                      {g.text}
                    </span>
                  ))}
                </div>
                {r.stamp ? (
                  <div className="stamp pop" aria-hidden="true" style={{ ...d(900 + i * 200, "12deg"), color: r.stamp.tone === "orange" ? "#FF9A55" : "var(--blue-deep)" }}>
                    {r.stamp.text}
                  </div>
                ) : null}
              </a>
            ))}
          </div>
        </section>
      ) : null}

      {/* THE NIGHT: the moon crosses the night and becomes the sun */}
      {view.phases.length > 0 ? (
        <section className="rv wrap-narrow" data-rv="night" style={{ paddingTop: 120, paddingBottom: 40 }}>
          <div className="mono" style={{ fontSize: 14, color: "var(--muted-day)", letterSpacing: "0.04em" }}>
            HOW THE NIGHT WENT{view.clockMarks.length ? ` · ${view.clockMarks[0]} TO ${view.clockMarks.at(-1)}` : ""}
          </div>
          <div className="timeline">
            <div style={{ position: "absolute", left: 0, right: 0, top: -22, height: 50 }}>
              <div className="traveler" aria-hidden="true" style={{ position: "absolute", top: 0, width: 0 }}>
                <svg className="moon" width="40" height="40" viewBox="0 0 40 40" style={{ position: "absolute", left: -20, top: 0 }}>
                  <path d="M26 6 A 15 15 0 1 0 34 30 A 12 12 0 1 1 26 6 Z" fill="#2A3F86" />
                </svg>
                <svg className="sunI" width="48" height="48" viewBox="0 0 48 48" style={{ position: "absolute", left: -24, top: -4 }}>
                  <circle cx="24" cy="24" r="10" fill="#FF8A3D" />
                  <g stroke="#FF8A3D" strokeWidth="3" strokeLinecap="round">
                    <path d="M24 4v6M24 38v6M4 24h6M38 24h6M10 10l4 4M34 34l4 4M10 38l4-4M34 14l4-4" />
                  </g>
                </svg>
              </div>
            </div>
            <div className="track">
              <div className="phases fillbar">
                {view.phases.map((h, i) => (
                  <div key={i} className={`ph-${h.tone}`} style={{ flex: h.width }}>
                    {h.label}
                  </div>
                ))}
              </div>
            </div>
            {view.resumes.map((m, i) => (
              <div key={i}>
                <div style={{ position: "absolute", left: `${m.at}%`, top: 0, bottom: 0, width: 2, background: "var(--orange-deep)" }} />
                <div style={{ position: "absolute", left: `${m.at}%`, top: 0, transform: "translateX(10px)", fontSize: 14, lineHeight: 1.3, color: "var(--blue-deep)", fontWeight: 600, whiteSpace: "nowrap" }}>{m.label} worker back, nothing lost</div>
                {i === 0 ? (
                  <div className="hand pop" aria-hidden="true" style={{ ...d(800, "-2deg"), position: "absolute", left: `calc(${Math.min(m.at, 55)}% + 14px)`, bottom: -14, fontSize: 26, color: "var(--blue-deep)", whiteSpace: "nowrap" }}>
                    &lt;- the plug was pulled. It just carried on.
                  </div>
                ) : null}
              </div>
            ))}
          </div>
          <div className="mono" style={{ marginTop: 22, display: "flex", justifyContent: "space-between", fontSize: 13, color: "var(--faint-day)" }}>
            {view.clockMarks.map((c, i) => (
              <span key={i}>{c}</span>
            ))}
          </div>
          {view.skipped.length > 0 ? (
            <details style={{ marginTop: 40, color: "var(--muted-day)", fontSize: 15 }}>
              <summary style={{ cursor: "pointer", minHeight: 44, display: "flex", alignItems: "center" }}>Left out of the percentage</summary>
              <ul style={{ margin: "8px 0 0", paddingLeft: 18, lineHeight: 1.8 }}>
                {view.skipped.map((s) => (
                  <li key={s.label}>
                    {s.n} planted bug{s.n === 1 ? "" : "s"}: {s.label}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>
      ) : null}

      {/* NEEDS ATTENTION */}
      <section id="attention" className="rv wrap-narrow" data-rv="attention" style={{ paddingTop: 130, paddingBottom: 150 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(260px, 100%), 1fr))", gap: 60 }}>
          <div>
            <div style={{ position: "relative", display: "inline-block", fontWeight: 200, fontSize: 160, lineHeight: 0.85, letterSpacing: "-0.06em", color: view.attention.length ? "var(--orange-deep)" : "var(--blue-deep)" }}>
              {view.attention.length}
              <svg aria-hidden="true" viewBox="0 0 200 200" style={{ position: "absolute", left: -54, top: -34, width: 200, height: 200, overflow: "visible" }}>
                <path className="draw" pathLength={1} style={{ ...d(300), ["--dur" as string]: "1000ms", stroke: view.attention.length ? "var(--orange-deep)" : "var(--blue-deep)" }} d="M110 18 C 40 10, 8 70, 22 120 C 36 172, 120 188, 160 150 C 196 116, 184 40, 120 22 C 100 16, 80 20, 64 28" fill="none" strokeWidth="3.5" strokeLinecap="round" />
              </svg>
            </div>
            <Nox mood={view.attention.length ? "needsyou" : "caught"} size={130} style={{ display: "inline-block", verticalAlign: "bottom", marginLeft: 44 }} />
            <h2 style={{ margin: "24px 0 0", fontWeight: 400, fontSize: 30, letterSpacing: "-0.02em" }}>{view.attention.length === 1 ? "thing wants a human." : "things want a human."}</h2>
            <p style={{ margin: "12px 0 0", fontSize: 17, lineHeight: 1.5, color: "var(--muted-day)" }}>Nothing here is retried behind your back. Each waits for you.</p>
            {view.attention.length ? (
              <div className="hand pop" aria-hidden="true" style={{ ...d(1300, "-4deg"), marginTop: 20, fontSize: 27, color: "var(--muted-day)" }}>
                a few minutes, with coffee
              </div>
            ) : null}
          </div>
          <div style={{ gridColumn: "span 2" }}>
            {view.attention.length === 0 ? (
              <p style={{ margin: 0, fontSize: 20, lineHeight: 1.5, color: "var(--body-day)" }}>Nothing. Every job finished, every test merged.</p>
            ) : (
              view.attention.map((a, i) => (
                <div key={i} className="attn-row rise" style={d(i * 100)}>
                  <div style={{ minWidth: 0, flex: "1 1 320px" }}>
                    <div className="mono" style={{ fontSize: 13, color: TONE[a.tone] }}>
                      {a.kind}
                    </div>
                    <div style={{ marginTop: 6, fontSize: 18, lineHeight: 1.4 }}>{a.text}</div>
                  </div>
                  {a.action?.command ? <CommandButton demo={demo} type={a.action.command.type} payload={a.action.command.payload} label={a.action.label} /> : null}
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* footer: night falls again */}
      <section className="rv report-foot" data-rv="foot">
        <Stars />
        <svg className="pop" aria-hidden="true" style={{ ...d(300), position: "absolute", right: "12%", top: 190 }} width="70" height="70" viewBox="0 0 40 40">
          <path d="M26 6 A 15 15 0 1 0 34 30 A 12 12 0 1 1 26 6 Z" fill="#E9ECF6" />
        </svg>
        <div style={{ position: "relative", maxWidth: 1280, margin: "0 auto", display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 30, flexWrap: "wrap" }}>
          <div style={{ fontWeight: 300, fontSize: "clamp(40px, 5vw, 76px)", lineHeight: 1, letterSpacing: "-0.04em" }}>
            Next shift starts
            <br />
            <span style={{ color: "#FF9A55" }}>{nextShift}</span>
          </div>
          <div className="row">
            {view.mainPrUrl ? (
              <a href={view.mainPrUrl} className="btn btn-orange" style={{ color: "#0B1024" }}>
                Review the pull request
              </a>
            ) : null}
            <a href="/" className="btn" style={{ border: "1px solid #3A4570", fontWeight: 400 }}>
              Back to the landing page
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}
