import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findExistingTestFile, isWorkbenchFile, realTestFileFor, workbenchPathFor } from "../src/engine/workbench.ts";

let root = "";

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = "";
});

async function project(files: string[]): Promise<string> {
  root = await mkdtemp(join(tmpdir(), "saboteur-wb-"));
  for (const f of files) {
    await mkdir(dirname(join(root, f)), { recursive: true });
    await writeFile(join(root, f), "");
  }
  return root;
}

describe("where a service's tests live", () => {
  it.each([
    ["next to the service", "src/a.service.ts", "src/a.service.spec.ts"],
    ["in a folder that mirrors the full path", "lib/ui/table.ts", "test/lib/ui/table.spec.ts"],
    ["in a folder that mirrors the path without its top folder", "lib/services/mapper.ts", "test/services/mapper.spec.ts"],
    ["flat in the tests folder", "src/deep/a.ts", "tests/a.test.ts"],
  ])("finds a test file %s", async (_where, service, testFile) => {
    expect(await findExistingTestFile(await project([service, testFile]), service)).toBe(testFile);
  });

  it("finds nothing when the service has no tests", async () => {
    expect(await findExistingTestFile(await project(["src/a.ts", "src/b.spec.ts"]), "src/a.ts")).toBeNull();
  });
});

describe("workbench file name", () => {
  it("uses the ending and folder of the service's own tests", () => {
    expect(workbenchPathFor("src/a.ts", "src/a.spec.ts")).toBe("src/a.saboteur.spec.ts");
    expect(workbenchPathFor("lib/x/a.ts", "test/x/a.test.ts")).toBe("test/x/a.saboteur.test.ts");
  });

  it("follows the project's usual layout when the service has no tests", () => {
    expect(workbenchPathFor("src/a.ts", null, ["src/b.test.ts", "src/c.test.ts", "src/d.spec.ts"])).toBe("src/a.saboteur.test.ts");
    expect(workbenchPathFor("lib/ui/a.ts", null, ["test/lib/b.spec.ts", "test/lib/c.spec.ts"])).toBe("test/lib/ui/a.saboteur.spec.ts");
    expect(workbenchPathFor("lib/ui/a.ts", null, ["test/x/b.spec.ts", "test/c.spec.ts"])).toBe("test/ui/a.saboteur.spec.ts");
  });

  it("uses the tests folder beside the code when the project keeps its tests there", () => {
    const tests = ["src/x/__tests__/x-core.test.ts", "src/y/__tests__/y.test.ts", "src/z.test.ts"];
    expect(workbenchPathFor("src/x/x.ts", null, tests)).toBe("src/x/__tests__/x.saboteur.test.ts");
    expect(workbenchPathFor("src/new/a.ts", null, tests)).toBe("src/new/__tests__/a.saboteur.test.ts");
    expect(workbenchPathFor("src/a.ts", null, tests)).toBe("src/a.saboteur.test.ts");
  });

  it("stays next to the service when only the end-to-end tests have their own folder", () => {
    expect(workbenchPathFor("src/a.ts", null, ["test/e2e/a.test.ts", "test/e2e/b.test.ts", "src/b.spec.ts"])).toBe("src/a.saboteur.spec.ts");
    expect(workbenchPathFor("src/a.ts", null)).toBe("src/a.saboteur.spec.ts");
  });

  it("becomes the real test file in the same folder", () => {
    expect(realTestFileFor("test/ui/a.saboteur.spec.ts")).toBe("test/ui/a.spec.ts");
    expect(isWorkbenchFile("src/a.saboteur.test.ts")).toBe(true);
    expect(isWorkbenchFile("src/a.test.ts")).toBe(false);
  });
});
