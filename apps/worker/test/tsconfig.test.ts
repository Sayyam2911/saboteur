import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadDependencies, typeErrors } from "../src/judge/judge.ts";
import { checkImports } from "../src/judge/static.ts";
import { projectConfig } from "../src/judge/tsconfig.ts";

/** The layout Vite's template gives a project: a root config with only references, and a path alias. */
let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sab-tsconfig-"));
  const app = { compilerOptions: { composite: true, strict: true, noUnusedLocals: true, noEmit: true, module: "ESNext", moduleResolution: "bundler", types: [], skipLibCheck: true, baseUrl: ".", paths: { "@/*": ["./src/*"] } }, include: ["src"] };
  const files: Record<string, string> = {
    "package.json": '{"dependencies":{"lodash":"4"}}',
    "tsconfig.json": '{"files":[],"references":[{"path":"./tsconfig.node.json"},{"path":"./tsconfig.app.json"}]}',
    "tsconfig.node.json": '{"compilerOptions":{"composite":true,"types":[]},"include":["vite.config.ts"]}',
    "tsconfig.app.json": JSON.stringify(app),
    "vite.config.ts": "export default {};",
    "src/globals.d.ts": "declare const BUILD: string;",
    "src/lib/a.ts": "export const a = (n: number): string => BUILD + String(n);",
    "src/lib/good.ts": 'import { a } from "@/lib/a";\nconst unused = 1;\nexport const g = a(1);',
    "src/lib/bad.ts": 'import { a } from "@/lib/a";\nexport const b = a("1");',
  };
  for (const [f, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, f)), { recursive: true });
    await writeFile(join(root, f), text);
  }
});

describe("a project whose tsconfig.json only holds references", () => {
  it("type-checks with the config that covers the file, or its folder for a new file", async () => {
    expect(await typeErrors(root, "src/lib/good.ts")).toBeNull();
    expect((await typeErrors(root, "src/lib/bad.ts"))?.detail).toContain("line 2");
    expect(projectConfig(root, "src/lib/new.test.ts")?.path).toBe("tsconfig.app.json");
    expect(projectConfig(root, "src/lib/new.test.ts")?.aliases).toEqual([{ prefix: "@/", folders: ["src"] }]);
  });

  it("lets tests import through the project's path aliases, and nothing else that is unknown", async () => {
    const allowed = await loadDependencies(root);
    expect([...allowed]).toEqual(["lodash", "@/*"]);
    expect(checkImports("t.ts", 'import { a } from "@/lib/a";\nimport "lodash";', allowed)).toBeNull();
    expect(checkImports("t.ts", 'import x from "@other/x";', allowed)?.reason).toBe("forbidden_import");
  });
});
