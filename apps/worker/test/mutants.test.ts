import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@saboteur/shared";
import { PlantError, patchSource, withPlantedMutant } from "../src/mutants/plant.ts";
import { mutatorPriority, parseStrykerReport, mapStatus, type StrykerReport } from "../src/mutants/stryker-report.ts";

const SOURCE = `export class Refunds {
  refund(paid: number, amount: number) {
    console.log("refunding", amount);
    if (amount > paid) {
      throw new Error("too much");
    }
    const timeout = 500 + 100;
    return paid - amount;
  }
}
export function helper(a: number) {
  return a + 1;
}
`;

/** 1-based location of the first occurrence of `needle`. */
function loc(needle: string, from = 0) {
  const idx = SOURCE.indexOf(needle, from);
  const before = SOURCE.slice(0, idx).split("\n");
  const line = before.length;
  const column = before[before.length - 1]!.length + 1;
  return { start: { line, column }, end: { line, column: column + needle.length } };
}

const report: StrykerReport = {
  files: {
    "src/refunds.service.ts": {
      source: SOURCE,
      mutants: [
        { id: "1", mutatorName: "EqualityOperator", replacement: ">=", status: "Survived", location: loc(">") },
        { id: "2", mutatorName: "StringLiteral", replacement: '""', status: "Survived", location: loc('"refunding"') },
        { id: "3", mutatorName: "StringLiteral", replacement: '""', status: "Survived", location: loc('"too much"') },
        { id: "4", mutatorName: "ArithmeticOperator", replacement: "-", status: "Survived", location: loc("+ 100") },
        { id: "5", mutatorName: "ArithmeticOperator", replacement: "+", status: "NoCoverage", location: loc("paid - amount") },
        { id: "6", mutatorName: "ArithmeticOperator", replacement: "-", status: "NoCoverage", location: loc("a + 1") },
        { id: "7", mutatorName: "ArithmeticOperator", replacement: "-", status: "CompileError", location: loc("a + 1") },
        { id: "8", mutatorName: "EqualityOperator", replacement: "<", status: "Killed", location: loc(">") },
      ],
    },
  },
};

describe("stryker report", () => {
  const scanned = parseStrykerReport(report, DEFAULT_SETTINGS);
  const byId = (id: string) => scanned.find((m) => m.strykerId === id)!;

  it("maps statuses and drops compile errors", () => {
    expect(mapStatus("Timeout")).toBe("killed");
    expect(mapStatus("CompileError")).toBeNull();
    expect(scanned.map((m) => m.strykerId)).not.toContain("7");
  });

  it("slices the original text from the source", () => {
    expect(byId("1").original).toBe(">");
    expect(byId("5").original).toBe("paid - amount");
  });

  it("flags logging, error-message and timing mutants as noise", () => {
    expect(byId("2").noise).toBe(true); // console.log argument
    expect(byId("3").noise).toBe(true); // string inside new Error(...)
    expect(byId("4").noise).toBe(true); // value of `timeout`
    expect(byId("1").noise).toBe(false);
    expect(byId("5").noise).toBe(false);
  });

  it("names the enclosing function and ranks logic first", () => {
    expect(byId("1").functionName).toBe("Refunds.refund");
    expect(byId("6").functionName).toBe("helper");
    expect(byId("1").priority).toBeLessThan(byId("4").priority);
    expect(mutatorPriority("ConditionalExpression")).toBeLessThan(mutatorPriority("ArrayDeclaration"));
  });

  it("fingerprints are stable and differ per mutant", () => {
    const again = parseStrykerReport(report, DEFAULT_SETTINGS);
    expect(again.map((m) => m.fingerprint)).toEqual(scanned.map((m) => m.fingerprint));
    expect(new Set(scanned.map((m) => m.fingerprint)).size).toBe(scanned.length);
  });
});

describe("planting", () => {
  it("patches by location and refuses a changed file", () => {
    const spec = { start: 3, end: 4, original: "b", replacement: "X" };
    expect(patchSource("abcd", { ...spec, start: 1, end: 2 })).toBe("aXcd");
    expect(() => patchSource("abzd", { ...spec, start: 1, end: 2, original: "c" })).toThrow(PlantError);
  });

  it("restores the file after the check, even when it throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sab-plant-"));
    const file = join(dir, "a.ts");
    const text = "export const f = (a: number) => a > 1;\n";
    await writeFile(file, text);
    const start = text.indexOf("> 1");
    const spec = { file, start, end: start + 1, original: ">", replacement: ">=" };
    const seen = await withPlantedMutant(spec, async () => readFile(file, "utf8"));
    expect(seen).toContain("a >= 1");
    await expect(withPlantedMutant(spec, async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(await readFile(file, "utf8")).toBe(text);
  });

  it("rejects a mutant whose patched file does not parse", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sab-plant-"));
    const file = join(dir, "a.ts");
    const text = "const a = 1 + 2;\n";
    await writeFile(file, text);
    const start = text.indexOf("+");
    await expect(
      withPlantedMutant({ file, start, end: start + 1, original: "+", replacement: "+ +)" }, async () => 1),
    ).rejects.toThrow(PlantError);
    expect(await readFile(file, "utf8")).toBe(text);
  });
});
