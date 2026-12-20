import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AiRole, JsonValue } from "@saboteur/shared";
import { AiInfraError, type AiClient, type AiRequest, type AiResult } from "./client.ts";
import { SCHEMAS } from "./roles.ts";
import { validate } from "./schema.ts";

/**
 * A canned answer for offline mode (docs/02-architecture.md "Development and demo aids"). The
 * whole night can run against this before Tirion and Muse Ember are proven, at no AI cost.
 */
export interface Fixture {
  role: AiRole;
  /** Used when the starting pack contains this text; the first matching fixture wins. */
  match?: string;
  output: JsonValue;
  /** Appended to the first writable file, as the test writer would. */
  appendToWritable?: string;
  /** Whole files to write, by path relative to the checkout (used by the merger). */
  files?: Record<string, string>;
}

export class FixtureAi implements AiClient {
  readonly calls: AiRequest[] = [];
  private readonly fixtures: Fixture[];
  constructor(fixtures: Fixture[]) {
    this.fixtures = fixtures;
  }

  /** Load `*.json` fixture files from a folder; each file holds one fixture or an array. */
  static async fromDir(dir: string, names: string[]): Promise<FixtureAi> {
    const all: Fixture[] = [];
    for (const name of names) {
      const parsed = JSON.parse(await readFile(join(dir, name), "utf8")) as Fixture | Fixture[];
      all.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    }
    return new FixtureAi(all);
  }

  async run(req: AiRequest): Promise<AiResult> {
    this.calls.push(req);
    const fixture = this.fixtures.find((f) => f.role === req.role && (!f.match || req.pack.includes(f.match)));
    if (!fixture) throw new AiInfraError(`offline mode: no fixture for role ${req.role}`, false);
    const problems = validate(SCHEMAS[req.role], fixture.output);
    if (problems.length > 0) throw new Error(`bad fixture for ${req.role}: ${problems.join("; ")}`);

    const files: Record<string, string> = { ...(fixture.files ?? {}) };
    const target = req.writablePaths[0];
    if (fixture.appendToWritable && target) {
      let current = "";
      try {
        current = await readFile(join(req.cwd, target), "utf8");
      } catch {
        // New workbench file.
      }
      files[target] = `${current}${current && !current.endsWith("\n") ? "\n" : ""}${current ? "\n" : ""}${fixture.appendToWritable}`;
    }
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(dirname(join(req.cwd, rel)), { recursive: true });
      await writeFile(join(req.cwd, rel), content, "utf8");
    }
    return { output: fixture.output, files, tokens: 0, cost: 0 };
  }
}
