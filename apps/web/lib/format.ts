// Times are shown in the repository's time zone (settings), never UTC.

export function clock(iso: string | Date | null | undefined, timeZone: string): string {
  if (!iso) return "--:--";
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone }).format(new Date(iso));
}

/** "MONDAY 22 DEC · 08:31 AM" */
export function dayStamp(iso: string | Date | null | undefined, timeZone: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone }).format(d);
  const time = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone }).format(d);
  return `${day.replace(",", "")} · ${time}`.toUpperCase();
}

export function duration(minutes: number | null): string {
  if (minutes === null) return "";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h} h ${String(m).padStart(2, "0")} min` : `${m} min`;
}

/** "12 s ago" style age, for the worker heartbeat. */
export function age(from: Date | string, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - new Date(from).getTime()) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

/** "src/refunds/refunds.service.ts" -> "refunds" */
export function serviceName(path: string): string {
  const file = path.split("/").pop() ?? path;
  return file.replace(/\.(service|controller|helper|utils?)?\.?tsx?$/, "").replace(/\.$/, "") || file;
}
