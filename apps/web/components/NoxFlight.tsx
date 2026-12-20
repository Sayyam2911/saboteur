"use client";

import { useEffect, useRef } from "react";

// Nox's entrance on the landing page: he flies in from the left along a curved path over the
// city, beats his wings in time with the flight (harder when climbing, gliding when diving),
// banks into the turns, leaves a soft glow trail and lands on his corner with a little bounce.
// The flying Nox is the hunting SVG inlined, so each wing can be moved frame by frame.
// Skipped under prefers-reduced-motion and on small screens; the resting Nox then just shows.

const SIZE = 170;
const DURATION = 3600; // ms of flight
const DELAY = 450;
const TRAIL_MS = 700;

type Pt = { x: number; y: number };

/** Index into an array the code has already bounds-checked. */
const nth = <T,>(a: readonly T[], i: number): T => a[i] as T;

/** Catmull-Rom spline through the points, sampled evenly by distance. */
function samplePath(points: Pt[], n: number): Pt[] {
  const raw: Pt[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = nth(points, Math.max(i - 1, 0));
    const p1 = nth(points, i);
    const p2 = nth(points, i + 1);
    const p3 = nth(points, Math.min(i + 2, points.length - 1));
    for (let k = 0; k < 60; k++) {
      const t = k / 60;
      const t2 = t * t;
      const t3 = t2 * t;
      const f = (a: number, b: number, c: number, d: number) =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      raw.push({ x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y) });
    }
  }
  raw.push(nth(points, points.length - 1));
  const lens = [0];
  for (let i = 1; i < raw.length; i++) {
    const a = nth(raw, i - 1);
    const b = nth(raw, i);
    lens.push(nth(lens, i - 1) + Math.hypot(b.x - a.x, b.y - a.y));
  }
  const total = nth(lens, lens.length - 1);
  const out: Pt[] = [];
  let j = 0;
  for (let i = 0; i <= n; i++) {
    const want = (total * i) / n;
    while (j < lens.length - 2 && nth(lens, j + 1) < want) j++;
    const span = nth(lens, j + 1) - nth(lens, j) || 1;
    const u = (want - nth(lens, j)) / span;
    const a = nth(raw, j);
    const b = nth(raw, j + 1);
    out.push({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u });
  }
  return out;
}

/** Fast in from off screen, a long easy glide, a slow careful landing. */
function ease(t: number): number {
  return t < 0.5 ? 0.5 * (1 - Math.pow(1 - 2 * t, 1.35)) * 1.12 : 1 - 0.44 * Math.pow(2 - 2 * t, 2.2);
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

/** Our own static SVG, with its ids renamed so they can't clash with anything else on the page. */
function prepareSvg(text: string): string {
  return text
    .replace(/<metadata>[\s\S]*?<\/metadata>/, "")
    .replaceAll('id="', 'id="fly-')
    .replaceAll("url(#", "url(#fly-");
}

export function NoxFlight() {
  const flier = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = flier.current;
    const cv = canvas.current;
    const hero = el?.closest("section");
    const rest = hero?.querySelector<HTMLElement>(".hero-nox");
    if (!el || !cv || !hero || !rest) return;
    const showRest = () => {
      rest.style.animation = "none";
      rest.style.opacity = "1";
    };
    if (matchMedia("(prefers-reduced-motion: reduce)").matches || matchMedia("(max-width: 900px)").matches) {
      showRest();
      return;
    }
    rest.style.animation = "none";
    rest.style.opacity = "0";

    let raf = 0;
    let cancelled = false;
    const timers: number[] = [];

    const fly = (svgText: string) => {
      if (cancelled) return;
      el.innerHTML = prepareSvg(svgText);
      const svg = el.querySelector("svg");
      const wingL = el.querySelector<SVGGElement>(".nx-flapL");
      const wingR = el.querySelector<SVGGElement>(".nx-flapR");
      if (!svg || !wingL || !wingR) return showRest();
      svg.setAttribute("width", String(SIZE));
      svg.setAttribute("height", String(SIZE));
      svg.removeAttribute("role");
      svg.querySelector(":scope > ellipse")?.remove(); // the ground shadow; he is in the air

      const W = hero.clientWidth;
      const H = Math.min(hero.clientHeight, window.innerHeight);
      const target = { x: rest.offsetLeft, y: rest.offsetTop };
      const path = samplePath(
        [
          { x: -SIZE * 1.6, y: H * 0.72 },
          { x: W * 0.16, y: H * 0.3 },
          { x: W * 0.4, y: H * 0.6 },
          { x: W * 0.58, y: H * 0.5 },
          { x: target.x - 80, y: target.y - 34 },
          target,
        ],
        600,
      );
      const at = (s: number): Pt => path[Math.round(clamp(s, 0, 1) * (path.length - 1))] ?? target;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(hero.clientHeight * dpr);
      cv.style.width = `${W}px`;
      cv.style.height = `${hero.clientHeight}px`;
      const ctx = cv.getContext("2d");
      ctx?.scale(dpr, dpr);

      const trail: { x: number; y: number; t: number }[] = [];
      const sparks: { x: number; y: number; vx: number; vy: number; t: number; r: number }[] = [];
      let ring: number | null = null;
      let start = 0;
      let last = 0;
      let prev = at(0);
      let lean = 0;
      let amp = 1;
      let freq = 3;
      let phase = 0;
      let landed = false;

      const land = (now: number) => {
        landed = true;
        ring = now;
        el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: "forwards" });
        rest.style.opacity = "1";
        rest.animate(
          [
            { transform: "translateY(-6px) scale(1)", opacity: 0.4 },
            { transform: "translateY(5px) scale(1.07, .92)", opacity: 1, offset: 0.32 },
            { transform: "translateY(-6px) scale(.98, 1.03)", offset: 0.62 },
            { transform: "translateY(1px) scale(1.01, .99)", offset: 0.82 },
            { transform: "none", opacity: 1 },
          ],
          { duration: 720, easing: "cubic-bezier(.3,.7,.4,1)" },
        );
      };

      const draw = (now: number) => {
        if (!ctx) return;
        ctx.clearRect(0, 0, W, hero.clientHeight);
        ctx.globalCompositeOperation = "lighter";
        while (trail.length && now - nth(trail, 0).t > TRAIL_MS) trail.shift();
        for (let i = 1; i < trail.length; i++) {
          const a = nth(trail, i - 1);
          const b = nth(trail, i);
          const life = 1 - (now - b.t) / TRAIL_MS;
          ctx.strokeStyle = `rgba(127,160,255,${0.32 * life * life})`;
          ctx.lineWidth = 1 + 9 * life;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        for (let i = sparks.length - 1; i >= 0; i--) {
          const s = nth(sparks, i);
          const life = 1 - (now - s.t) / 1100;
          if (life <= 0) {
            sparks.splice(i, 1);
            continue;
          }
          s.x += s.vx;
          s.y += s.vy;
          const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, s.r * 4);
          g.addColorStop(0, `rgba(255,214,140,${0.85 * life})`);
          g.addColorStop(1, "rgba(255,200,97,0)");
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r * 4, 0, Math.PI * 2);
          ctx.fill();
        }
        if (ring !== null) {
          const k = (now - ring) / 650;
          if (k < 1) {
            ctx.strokeStyle = `rgba(127,160,255,${0.45 * (1 - k)})`;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.ellipse(target.x + SIZE / 2, target.y + SIZE * 0.93, 30 + 60 * k, 6 + 10 * k, 0, 0, Math.PI * 2);
            ctx.stroke();
          } else ring = null;
        }
      };

      const frame = (now: number) => {
        if (!start) start = last = now;
        const dt = Math.min((now - last) / 1000, 0.05) || 1 / 60;
        last = now;
        const t = clamp((now - start) / DURATION, 0, 1);

        if (!landed) {
          const p = at(ease(t));
          const vx = (p.x - prev.x) / dt;
          const vy = (p.y - prev.y) / dt;
          prev = p;

          // Wings: beat harder and faster when climbing, nearly still in a dive, a quick
          // flurry to brake for the landing.
          const flare = clamp((t - 0.86) / 0.14, 0, 1);
          const wantFreq = flare > 0 ? 5.2 : 2.8 + clamp(-vy / 260, 0, 2.2);
          const wantAmp = flare > 0 ? 1.15 : vy > 220 ? 0.3 : 1;
          freq = lerp(freq, wantFreq, 0.08);
          amp = lerp(amp, wantAmp, 0.08);
          phase += Math.PI * 2 * freq * dt;
          const beat = Math.sin(phase);
          wingL.style.transform = `rotate(${5 + 14 * amp * beat}deg)`;
          wingR.style.transform = `rotate(${-5 - 14 * amp * beat}deg)`;

          // Bank into the travel direction; pull up (lean back) while braking.
          const wantLean = clamp(vx / 75, -12, 12) + clamp(vy / 110, -7, 7) - 9 * flare;
          lean = lerp(lean, wantLean, 0.1);
          const lift = 5 * amp * beat; // the body rises on each downstroke
          const scale = 0.6 + 0.4 * ease(t);
          el.style.transform = `translate(${p.x}px, ${p.y + lift}px) rotate(${lean}deg) scale(${scale})`;
          el.style.opacity = String(clamp(t * 8, 0, 1));

          const cx = p.x + SIZE / 2;
          const cy = p.y + SIZE * 0.55;
          trail.push({ x: cx, y: cy, t: now });
          if (Math.random() < 0.45) {
            sparks.push({ x: cx + (Math.random() - 0.5) * 30, y: cy + (Math.random() - 0.2) * 20, vx: (Math.random() - 0.5) * 0.4, vy: 0.3 + Math.random() * 0.5, t: now, r: 0.8 + Math.random() * 1.4 });
          }
          if (t >= 1) land(now);
        }

        draw(now);
        if (!landed || trail.length || sparks.length || ring !== null) raf = requestAnimationFrame(frame);
        else ctx?.clearRect(0, 0, W, hero.clientHeight);
      };

      timers.push(window.setTimeout(() => (raf = requestAnimationFrame(frame)), DELAY));
    };

    fetch("/nox/nox-hunting.svg")
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then(fly)
      .catch(showRest);

    // The path is measured once; if the window changes size mid-flight, he just lands at once.
    const onResize = () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
      el.style.opacity = "0";
      cv.getContext("2d")?.clearRect(0, 0, cv.width, cv.height);
      showRest();
    };
    window.addEventListener("resize", onResize, { once: true });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  return (
    <>
      <canvas ref={canvas} className="nox-trail" />
      <div ref={flier} className="nox-flier" aria-hidden="true" />
    </>
  );
}
