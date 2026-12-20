import { describe, expect, it } from "vitest";
import { landingCity, reportCity, spiralCells, towersFor } from "../lib/city.ts";

describe("landing city", () => {
  it("is the same city every time, with some bugs that flip to caught and a few that stay", () => {
    const a = landingCity();
    expect(a).toEqual(landingCity());
    const looks = new Set(a.map((t) => t.look));
    expect([...looks].sort()).toEqual(["flip", "hot", "night"]);
  });
});

describe("report city", () => {
  const services = [
    { path: "src/a.service.ts", mutantsTotal: 40, caughtBefore: 20, caughtAfter: 40 },
    { path: "src/b.service.ts", mutantsTotal: 8, caughtBefore: 8, caughtAfter: 8 },
    { path: "src/c.service.ts", mutantsTotal: 12, caughtBefore: 0, caughtAfter: 6 },
  ];
  const data = (mode: "before" | "after") => reportCity(services, mode).filter((t) => t.look !== "plot");

  it("gives each service a block of towers sized by its planted bugs", () => {
    const byService = (path: string) => data("after").filter((t) => t.service === path).length;
    expect([byService("src/a.service.ts"), byService("src/b.service.ts"), byService("src/c.service.ts")]).toEqual([towersFor(40), towersFor(8), towersFor(12)]);
  });

  it("colours the share of towers that still miss bugs orange, and the newly caught ones blue", () => {
    const of = (mode: "before" | "after", path: string, look: string) => data(mode).filter((t) => t.service === path && t.look === look).length;
    // a: half missed last night, none this morning
    expect(of("before", "src/a.service.ts", "fire")).toBe(5);
    expect(of("after", "src/a.service.ts", "fire")).toBe(0);
    expect(of("after", "src/a.service.ts", "caught")).toBe(5);
    // b: never missed anything
    expect(data("before").filter((t) => t.service === "src/b.service.ts").every((t) => t.look === "day")).toBe(true);
    // c: all missed, half still missed
    expect(of("before", "src/c.service.ts", "fire")).toBe(3);
    expect(of("after", "src/c.service.ts", "fire")).toBe(2);
  });

  it("keeps the layout fixed between last night and this morning, so only colours change", () => {
    const pos = (mode: "before" | "after") => reportCity(services, mode).map((t) => [t.x, t.y, t.h]);
    expect(pos("before")).toEqual(pos("after"));
  });

  it("fits a large codebase inside the city", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ path: `src/s${i}.service.ts`, mutantsTotal: 50, caughtBefore: 10, caughtAfter: 40 }));
    const towers = reportCity(many, "after").filter((t) => t.look !== "plot");
    expect(towers.length).toBeLessThanOrEqual(spiralCells().length);
    expect(new Set(towers.map((t) => `${t.x},${t.y}`)).size).toBe(towers.length);
  });
});
