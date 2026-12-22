/** `yyyy-mm-dd` of an instant in a time zone, for the `saboteur/<date>` branch name. */
export function localDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

function partsIn(at: Date, timeZone: string) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const get = (type: string) => Number(f.formatToParts(at).find((p) => p.type === type)?.value);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** Milliseconds that `timeZone` is ahead of UTC at that instant. */
function offsetMs(at: Date, timeZone: string): number {
  const p = partsIn(at, timeZone);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(at.getTime() / 1000) * 1000;
}

/** `yyyy-mm-dd hh:mm:ss +05:30`: the wall clock in a zone, with its offset so it means one instant. */
export function localStamp(at: Date, timeZone: string): string {
  const p = partsIn(at, timeZone);
  const two = (n: number) => String(n).padStart(2, "0");
  const offset = Math.round(offsetMs(at, timeZone) / 60_000);
  const ahead = Math.abs(offset);
  return `${p.y}-${two(p.mo)}-${two(p.d)} ${two(p.h)}:${two(p.mi)}:${two(p.s)} ${offset < 0 ? "-" : "+"}${two(Math.floor(ahead / 60))}:${two(ahead % 60)}`;
}

/**
 * The next time the wall clock in `timeZone` reads `hhmm` ("01:00"), strictly after `after`.
 * Handles zones with and without daylight saving by correcting the offset at the target instant.
 */
export function nextNightlyStart(after: Date, hhmm: string, timeZone: string): Date {
  const [hh, mm] = hhmm.split(":").map(Number) as [number, number];
  const p = partsIn(after, timeZone);
  for (let dayShift = 0; dayShift <= 2; dayShift++) {
    const guess = Date.UTC(p.y, p.mo - 1, p.d + dayShift, hh, mm, 0);
    let at = new Date(guess - offsetMs(new Date(guess), timeZone));
    at = new Date(guess - offsetMs(at, timeZone));
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error(`could not find the next ${hhmm} in ${timeZone}`);
}
