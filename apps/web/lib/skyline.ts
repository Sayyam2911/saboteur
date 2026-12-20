// A small front-on skyline: one building per service, height by size, windows lit orange for
// planted bugs that still slip through and blue for ones caught. Used on past runs and as
// decoration (with made-up numbers from a seed) on the repository picker.

export interface SkylineInput {
  total: number;
  before: number;
  after: number;
}

export interface Building {
  x: number;
  w: number;
  h: number;
  /** One entry per window, bottom row first: "miss" (orange), "caught" (blue) or "dark". */
  windows: ("miss" | "caught" | "dark")[];
  cols: number;
}

const WIN = 8;

/** Up to `max` buildings across `width` px, tallest `height` px, for this morning or last night. */
export function skyline(services: SkylineInput[], width: number, height: number, mode: "before" | "after" = "after", max = 14): Building[] {
  const list = services.filter((s) => s.total > 0).slice(0, max);
  if (list.length === 0) return [];
  const biggest = Math.max(...list.map((s) => s.total));
  const gap = 4;
  const w = Math.max(14, Math.min(46, Math.floor((width - gap * (list.length - 1)) / list.length)));
  const cols = Math.max(1, Math.floor((w - 4) / WIN));
  return list.map((s, i) => {
    const h = Math.round(height * (0.3 + 0.7 * Math.sqrt(s.total / biggest)));
    const rows = Math.max(1, Math.floor((h - 6) / WIN));
    const slots = rows * cols;
    const caught = mode === "after" ? s.after : s.before;
    const miss = Math.round((slots * Math.max(0, s.total - caught)) / s.total);
    const blue = Math.round((slots * Math.min(caught, s.total)) / s.total * 0.6);
    const windows: Building["windows"] = Array.from({ length: slots }, (_, k) => (k < miss ? "miss" : k < miss + blue ? "caught" : "dark"));
    // Spread the lit windows around the building instead of filling from the bottom.
    for (let k = windows.length - 1; k > 0; k--) {
      const j = (k * 7 + i * 13) % (k + 1);
      [windows[k], windows[j]] = [windows[j]!, windows[k]!];
    }
    return { x: i * (w + gap), w, h, windows, cols };
  });
}

/** Made-up services for decoration, the same for the same name. */
export function seededServices(name: string, n = 9): SkylineInput[] {
  let s = [...name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 233280, 7);
  const r = () => {
    s = (s * 9301 + 49297) % 233280;
    return s / 233280;
  };
  return Array.from({ length: n }, () => {
    const total = 4 + Math.round(r() * 40);
    return { total, before: Math.round(total * (0.3 + r() * 0.5)), after: total };
  });
}
