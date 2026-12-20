// "Next shift starts tonight, 1:00 AM." from the repository's nightly start (24h "HH:MM").

export function nextShiftLabel(nightlyStart: string): string {
  const [h, m] = nightlyStart.split(":").map(Number);
  if (h === undefined || m === undefined || !Number.isFinite(h) || !Number.isFinite(m)) return "tonight.";
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  const ampm = h < 12 ? "AM" : "PM";
  const when = h < 6 || h >= 18 ? "tonight" : "today";
  return `${when}, ${hour12}:${String(m).padStart(2, "0")} ${ampm}.`;
}
