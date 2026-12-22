import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { chooseBugs, findSpots, mutatePatterns, spotsOfPass } from "../src/engine/focus.ts";
import { findOwnTests } from "../src/engine/own-tests.ts";
import { noiseContext } from "../src/mutants/analyze.ts";
import type { ScannedMutant } from "../src/mutants/stryker-report.ts";

const NOISE = noiseContext({ noiseCallees: [], noisePatterns: [] });
const SOURCE = `const atImport = process.env.X === "1";
export function price(qty: number, vip?: boolean) {
  if (qty > 10 && vip) return 5;
  for (let i = 0; i < qty; i++) log(i);
  const label = "a" + "b";
  return qty === 0 ? 0 : 7;
}
export function name(n?: string) {
  if (!n) return "none";
  return n ?? "x";
}
`;
const textOf = (s: { start: number; end: number }) => SOURCE.slice(s.start, s.end);

describe("findSpots", () => {
  it("finds decisions, whole, and leaves out loops, strings and code that runs at import", () => {
    expect(findSpots("a.ts", SOURCE, NOISE).map((s) => [textOf(s), s.weight, s.functionName])).toEqual([
      ["qty > 10 && vip", 3, "price"],
      ["qty === 0", 2, "price"],
      ["!n", 3, "name"],
      ['n ?? "x"', 1, "name"],
    ]);
  });

  it("keeps only decisions on changed lines", () => {
    expect(findSpots("a.ts", SOURCE, NOISE, [{ start: 9, end: 9 }]).map(textOf)).toEqual(["!n"]);
  });

  it("gives every function a turn, best first, and goes on in the next pass", () => {
    const spots = findSpots("a.ts", SOURCE, NOISE);
    expect(spotsOfPass(spots, 0, 2).map(textOf)).toEqual(["qty > 10 && vip", "!n"]);
    expect(spotsOfPass(spots, 1, 2).map(textOf)).toEqual(["qty === 0", 'n ?? "x"']);
  });

  it("names each spot by line and zero-based column for StrykerJS", () => {
    const [spot] = findSpots("a.ts", SOURCE, NOISE);
    expect(mutatePatterns("a.ts", [spot!])).toEqual(["a.ts:3:6-3:21"]);
  });
});

describe("chooseBugs", () => {
  const spots = findSpots("a.ts", SOURCE, NOISE);
  const bug = (text: string, mutator: string, replacement: string): ScannedMutant => {
    const start = SOURCE.indexOf(text);
    return {
      path: "a.ts", strykerId: replacement, mutator, line: 1, column: 1, endLine: 1, endColumn: 1, start, end: start + text.length,
      original: text, replacement, status: "survived", priority: 0, coveredBy: [], functionName: null, noise: false, fingerprint: replacement,
    };
  };
  const missed = [
    bug("qty > 10", "EqualityOperator", "qty >= 10"),
    bug("qty > 10 && vip", "ConditionalExpression", "true"),
    bug("qty > 10 && vip", "LogicalOperator", "qty > 10 || vip"),
    bug("qty === 0", "EqualityOperator", "qty !== 0"),
    bug('"x"', "StringLiteral", '""'),
    bug("!n", "BooleanLiteral", "n"),
  ];

  it("takes one bug per decision, the clearest, spread over the functions", () => {
    expect(chooseBugs(missed, spots, 3).map((m) => m.replacement)).toEqual(["true", "n", "qty !== 0"]);
    expect(chooseBugs(missed, spots, 1).map((m) => m.replacement)).toEqual(["true"]);
  });
});

describe("findOwnTests", () => {
  it("finds tests that import the file, by relative path, alias or folder index, and no others", async () => {
    const root = await mkdtemp(join(tmpdir(), "sab-own-"));
    const files: Record<string, string> = {
      "src/lib/a/a.ts": "",
      "src/lib/b/index.ts": "",
      "src/lib/c.ts": "",
      "src/lib/a/__tests__/a.test.ts": 'import { a } from "../a";',
      "test/alias.test.ts": 'import { a } from "@/lib/a/a";\nimport b from "@/lib/b";',
      "src/lib/a/a.saboteur.test.ts": 'import { a } from "./a";',
      "test/other.test.ts": 'import { expect } from "vitest";\nimport x from "@/other/a";',
    };
    for (const [f, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, f)), { recursive: true });
      await writeFile(join(root, f), text);
    }
    const own = await findOwnTests(root, Object.keys(files), ["src/lib/a/a.ts", "src/lib/b/index.ts", "src/lib/c.ts"]);
    expect(own.get("src/lib/a/a.ts")).toEqual(["src/lib/a/__tests__/a.test.ts", "test/alias.test.ts"]);
    expect(own.get("src/lib/b/index.ts")).toEqual(["test/alias.test.ts"]);
    expect(own.get("src/lib/c.ts")).toEqual([]);
  });
});
