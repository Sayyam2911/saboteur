// Night shift: a dark version of the dashboard's paper pages. The choice lives in a cookie so the
// server draws the right colours on the first paint (no flash of paper at 2 AM).

export const SHIFT_COOKIE = "saboteur-shift";

export function isNightShift(value: string | undefined): boolean {
  return value === "night";
}

export function shiftCookie(night: boolean): string {
  return `${SHIFT_COOKIE}=${night ? "night" : "day"}; path=/; max-age=31536000; samesite=lax`;
}
