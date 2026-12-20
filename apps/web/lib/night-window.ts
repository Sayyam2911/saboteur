// The settings page's preview: when a night starts, when it must stop, and when wrap-up begins.

export interface NightWindow {
  start: string;
  wrapUp: string;
  stop: string;
  /** Where wrap-up begins along the night, 0..100. */
  wrapAt: number;
  valid: boolean;
}

const fmt = (mins: number) => {
  const m = ((Math.round(mins) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};

export function nightWindow(nightlyStart: string, timeLimitHours: string | number, wrapUpMinutes: string | number): NightWindow {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(nightlyStart.trim());
  const hours = Number(timeLimitHours);
  const wrap = Number(wrapUpMinutes);
  if (!m || !Number.isFinite(hours) || hours <= 0 || !Number.isFinite(wrap) || wrap < 0) return { start: "--:--", wrapUp: "--:--", stop: "--:--", wrapAt: 90, valid: false };
  const start = Number(m[1]) * 60 + Number(m[2]);
  const len = hours * 60;
  const w = Math.min(wrap, len);
  return { start: fmt(start), wrapUp: fmt(start + len - w), stop: fmt(start + len), wrapAt: ((len - w) / len) * 100, valid: true };
}
