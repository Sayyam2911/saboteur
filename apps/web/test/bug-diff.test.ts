import { describe, expect, it } from "vitest";
import { bugDiff } from "../lib/bug-diff.ts";

const text = (o: string, r: string) => bugDiff(o, r)?.map((l) => `${{ same: " ", removed: "-", added: "+" }[l.kind]}${l.text}`);

describe("bugDiff", () => {
  it("leaves one-line changes to the inline arrow", () => {
    expect(bugDiff(">", ">=")).toBeNull();
    expect(bugDiff("        audit(order);", "")).toBeNull();
  });

  it("drops the file's deep indentation and shows unchanged lines once", () => {
    const deep = " ".repeat(32);
    const original = `${deep}tableMap[tableName] = tableId;\n${deep}// Also store with just table name (for simpler lookups)\n${deep}tableMap[simpleTableName] = tableId;`;
    expect(text(original, `${deep}tableMap[tableName] = tableId;`)).toEqual([
      " tableMap[tableName] = tableId;",
      "-// Also store with just table name (for simpler lookups)",
      "-tableMap[simpleTableName] = tableId;",
    ]);
  });

  it("keeps the nesting when the first line starts mid-line, with tabs and Windows line ends", () => {
    expect(text("if (a > b) {\r\n\t\t\treturn a;\r\n\t\t}", "if (a >= b) {\r\n\t\t\treturn a;\r\n\t\t}")).toEqual(["-if (a > b) {", "+if (a >= b) {", "   return a;", " }"]);
  });

  it("shows only removed lines when the code is gone, and never counts a repeated line twice", () => {
    expect(text("a();\nb();", "")).toEqual(["-a();", "-b();"]);
    expect(text("a();\na();", "a();")).toEqual([" a();", "-a();"]);
  });
});
