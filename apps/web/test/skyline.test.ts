import { describe, expect, it } from "vitest";
import { nightWindow } from "../lib/night-window.ts";
import { seededServices, skyline } from "../lib/skyline.ts";

describe("past-run skyline", () => {
  const services = [
    { total: 40, before: 20, after: 40 },
    { total: 10, before: 0, after: 5 },
  ];

  it("draws one building per service, the biggest tallest, inside the given box", () => {
    const b = skyline(services, 200, 80);
    expect(b).toHaveLength(2);
    expect(b[0]!.h).toBe(80);
    expect(b[1]!.h).toBeLessThan(80);
    expect(b.at(-1)!.x + b.at(-1)!.w).toBeLessThanOrEqual(200);
  });

  it("lights orange windows for the share still missed, more of them last night", () => {
    const miss = (mode: "before" | "after", i: number) => skyline(services, 200, 80, mode)[i]!.windows.filter((w) => w === "miss").length;
    expect(miss("after", 0)).toBe(0);
    expect(miss("before", 0)).toBeGreaterThan(0);
    expect(miss("before", 1)).toBeGreaterThan(miss("after", 1));
  });

  it("skips empty services and gives the same decoration for the same name", () => {
    expect(skyline([{ total: 0, before: 0, after: 0 }], 100, 50)).toEqual([]);
    expect(seededServices("shop")).toEqual(seededServices("shop"));
    expect(seededServices("shop")).not.toEqual(seededServices("blog"));
  });
});

describe("settings night preview", () => {
  it("shows start, wrap-up and stop, across midnight", () => {
    expect(nightWindow("01:00", "10", "30")).toEqual({ start: "01:00", wrapUp: "10:30", stop: "11:00", wrapAt: 95, valid: true });
    expect(nightWindow("22:30", 4, 60)).toMatchObject({ wrapUp: "01:30", stop: "02:30" });
  });

  it("waits for valid times", () => {
    expect(nightWindow("1am", "10", "30").valid).toBe(false);
    expect(nightWindow("01:00", "0", "30").valid).toBe(false);
  });
});
