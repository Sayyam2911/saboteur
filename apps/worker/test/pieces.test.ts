import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { findOwnTests } from "../src/engine/own-tests.ts";
import { mutatePatterns, nextBatch, splitSource } from "../src/engine/pieces.ts";

const block = (head: string, lines: number) => `${head} {\n${"  x();\n".repeat(lines - 2)}}\n`;

describe("pieces", () => {
  it("keeps a small file whole", () => {
    const [p, ...rest] = splitSource("a.ts", block("function a()", 20), 50);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ key: "all", ranges: null });
    expect(mutatePatterns([p!])).toEqual(["a.ts"]);
  });

  it("cuts between statements, covers every line once, and never cuts a long function", () => {
    const source = block("function a()", 30) + block("function b()", 30) + "// about c\n" + block("function c()", 90) + block("function d()", 10);
    const pieces = splitSource("a.ts", source, 50);
    expect(pieces.map((p) => p.key)).toEqual(["1-30", "31-60", "61-151", "152-162"]);
  });

  it("cuts a class between its members", () => {
    const source = `export class A {\n${block("  a()", 30)}${block("  b()", 30)}}\n`;
    expect(splitSource("a.ts", source, 40).map((p) => p.key)).toEqual(["1-31", "32-63"]);
  });

  it("gives every file a turn before any gets a second one", () => {
    const p = (path: string, key: string) => ({ path, key, ranges: null, lines: 40 });
    const batch = nextBatch([[p("a", "1"), p("a", "2")], [p("b", "1")], [p("c", "1"), p("c", "2")]], 165);
    expect(batch.map((x) => x.path + x.key)).toEqual(["a1", "b1", "c1", "a2"]);
    expect(nextBatch([[{ ...p("a", "1"), lines: 900 }]], 100)).toHaveLength(1); // a long piece still gets scanned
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
