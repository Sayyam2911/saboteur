import { describe, expect, it } from "vitest";
import { SHIFT_COOKIE, isNightShift, shiftCookie } from "../lib/shift-cookie.ts";

describe("night shift cookie", () => {
  it("is on only for the exact value night", () => {
    expect(isNightShift("night")).toBe(true);
    expect(isNightShift("day")).toBe(false);
    expect(isNightShift(undefined)).toBe(false);
    expect(isNightShift("NIGHT")).toBe(false);
  });

  it("writes a site-wide cookie that lasts a year", () => {
    expect(shiftCookie(true)).toBe(`${SHIFT_COOKIE}=night; path=/; max-age=31536000; samesite=lax`);
    expect(shiftCookie(false).startsWith(`${SHIFT_COOKIE}=day;`)).toBe(true);
  });
});
