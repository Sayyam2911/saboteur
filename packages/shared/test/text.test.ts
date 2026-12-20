import { describe, expect, it } from "vitest";
import { byCodeUnit } from "../src/text.ts";

describe("byCodeUnit", () => {
  it("sorts exactly like the default sort, whatever the locale", () => {
    const paths = ["src/b.ts", "src/B.ts", "src/a.ts", "src/ä.ts", "src/a.ts", "Z.ts"];
    expect([...paths].sort(byCodeUnit)).toEqual([...paths].sort());
  });

  it("returns 0 only for equal strings", () => {
    expect(byCodeUnit("x", "x")).toBe(0);
    expect(byCodeUnit("a", "b")).toBe(-1);
    expect(byCodeUnit("b", "a")).toBe(1);
  });
});
