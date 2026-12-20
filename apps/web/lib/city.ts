// The codebase as a city (website design "night city"). Pure functions so the layout is the same
// on the server and in the browser, and can be tested.

export type TowerLook = "night" | "hot" | "flip" | "day" | "caught" | "fire" | "plot";

export interface Tower {
  x: number;
  y: number;
  /** Height in px. */
  h: number;
  look: TowerLook;
  /** Animation or transition delay in ms. */
  delay: number;
  /** Which service the tower belongs to (report city only). */
  service?: string;
}

/** The deterministic random numbers the design canvas used. */
function lcg(seed: number) {
  let s = seed;
  return () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
}

/**
 * The landing page's night city: a made-up codebase. A third of the towers hold a planted bug;
 * most of those flip from orange to blue (caught), a few stay orange.
 */
export function landingCity(): Tower[] {
  const r = lcg(29);
  const out: Tower[] = [];
  for (let gx = 0; gx < 13; gx++)
    for (let gy = 0; gy < 13; gy++) {
      const d = Math.hypot(gx - 6, gy - 6);
      if (d > 6.3 || r() < 0.2) continue;
      const h = Math.round(10 + Math.pow(r(), 1.8) * (320 - d * 45));
      const roll = r();
      const flip = r();
      const bug = roll < 0.3 && h > 24;
      const stays = bug && flip < 0.35;
      out.push({ x: gx * 58 + 9, y: gy * 58 + 9, h, look: stays ? "hot" : bug ? "flip" : "night", delay: Math.round(1600 + r() * 5200) });
    }
  return out;
}

export interface CityService {
  path: string;
  mutantsTotal: number;
  caughtBefore: number;
  caughtAfter: number;
}

/** Grid cells inside the city's circle, nearest the centre first. */
export function spiralCells(size = 13, radius = 6.3): { gx: number; gy: number }[] {
  const c = (size - 1) / 2;
  const cells: { gx: number; gy: number; d: number; a: number }[] = [];
  for (let gx = 0; gx < size; gx++)
    for (let gy = 0; gy < size; gy++) {
      const d = Math.hypot(gx - c, gy - c);
      if (d <= radius) cells.push({ gx, gy, d, a: Math.atan2(gy - c, gx - c) });
    }
  cells.sort((p, q) => Math.round(p.d * 2) - Math.round(q.d * 2) || p.a - q.a);
  return cells.map(({ gx, gy }) => ({ gx, gy }));
}

/** How many towers stand for a service: one per few planted bugs, at least one, at most twelve. */
export function towersFor(total: number): number {
  return Math.max(1, Math.min(12, Math.round(total / 4)));
}

/**
 * The report's city by day, from real numbers. Each service is a block of towers; tower height
 * follows the service's size (planted bugs), and the share of orange towers is the share of its
 * planted bugs that still slip through, last night or this morning.
 */
export function reportCity(services: CityService[], mode: "before" | "after", cell = 50): Tower[] {
  const cells = spiralCells();
  const sorted = [...services].sort((a, b) => b.mutantsTotal - a.mutantsTotal || a.path.localeCompare(b.path));
  let counts = sorted.map((s) => towersFor(s.mutantsTotal));
  const usable = Math.floor(cells.length * 0.8);
  const need = counts.reduce((a, b) => a + b, 0);
  if (need > usable) counts = counts.map((n) => Math.max(1, Math.floor((n * usable) / need)));

  const r = lcg(17);
  const out: Tower[] = [];
  let i = 0;
  sorted.forEach((s, si) => {
    const n = counts[si] ?? 1;
    const caught = mode === "after" ? s.caughtAfter : s.caughtBefore;
    const missed = Math.max(0, s.mutantsTotal - caught);
    const hadMisses = s.mutantsTotal - s.caughtBefore > 0;
    const hot = s.mutantsTotal > 0 ? Math.round((n * missed) / s.mutantsTotal) : 0;
    const blue = s.mutantsTotal > 0 ? Math.round((n * Math.max(0, s.mutantsTotal - s.caughtBefore)) / s.mutantsTotal) : 0;
    const base = 30 + Math.min(220, Math.sqrt(s.mutantsTotal) * 22);
    for (let k = 0; k < n; k++) {
      const c = cells[i++];
      if (!c) return;
      const h = Math.round(base * (0.55 + r() * 0.6));
      const look: TowerLook = k < hot ? "fire" : hadMisses && k < Math.max(blue, hot) ? "caught" : "day";
      out.push({ x: c.gx * cell + 8, y: c.gy * cell + 8, h, look, delay: (c.gx + c.gy) * 55, service: s.path });
    }
  });
  // Empty lots: flat ground so a small codebase still reads as a town, not as data.
  for (; i < cells.length; i++) {
    const c = cells[i]!;
    if (r() < 0.45) out.push({ x: c.gx * cell + 8, y: c.gy * cell + 8, h: 3, look: "plot", delay: 0 });
  }
  return out;
}

/** Colours of each face: top, front side (a), right side (b), back sides (c), and the glow. */
export const LOOKS: Record<TowerLook, { top: string; a: string; b: string; c: string; glow: string }> = {
  night: { top: "#22356F", a: "#101C45", b: "#0A1232", c: "#0D173B", glow: "inset 0 0 0 1px #3D57AE" },
  flip: { top: "#22356F", a: "#101C45", b: "#0A1232", c: "#0D173B", glow: "inset 0 0 0 1px #3D57AE" },
  hot: { top: "#FFB27A", a: "#E2621F", b: "#9C3A10", c: "#C24F17", glow: "0 0 60px 14px rgba(255,120,40,.5)" },
  day: { top: "#FFFFFF", a: "#C8D3F2", b: "#8FA3DE", c: "#A9B8E6", glow: "inset 0 0 0 1px #B9C5EA" },
  caught: { top: "#3A5FD9", a: "#2448C9", b: "#16308F", c: "#1D3BAA", glow: "none" },
  fire: { top: "#FFB27A", a: "#FF8A3D", b: "#B53D0A", c: "#D9581C", glow: "0 0 50px 10px rgba(255,138,61,.45)" },
  plot: { top: "#E4DFD4", a: "#D6D0C4", b: "#CFC8BA", c: "#D6D0C4", glow: "none" },
};

/** The report city under night shift: plain towers go dark like the landing city, lots go dim. */
export const NIGHT_SHIFT_LOOKS: Record<TowerLook, { top: string; a: string; b: string; c: string; glow: string }> = {
  ...LOOKS,
  day: LOOKS.night,
  plot: { top: "#0F1838", a: "#0B1330", b: "#08102A", c: "#0B1330", glow: "none" },
};
