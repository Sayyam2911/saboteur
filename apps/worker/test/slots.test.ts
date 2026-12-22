import { describe, expect, it } from "vitest";
import { Slots } from "../src/run/slots.ts";

describe("Slots", () => {
  it("runs at most so many at once, first come first served, and frees the slot of one that fails", async () => {
    const slots = new Slots(2);
    const order: number[] = [];
    let running = 0;
    let most = 0;
    const work = (n: number) =>
      slots.use(async () => {
        order.push(n);
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        if (n === 1) throw new Error("one");
        return n;
      });
    const done = await Promise.allSettled([0, 1, 2, 3, 4].map((n) => work(n)));
    expect(order).toEqual([0, 1, 2, 3, 4]);
    expect(most).toBe(2);
    expect(done.map((d) => d.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled"]);
  });
});
