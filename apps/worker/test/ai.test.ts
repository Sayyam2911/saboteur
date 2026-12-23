import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@saboteur/shared";
import { CachingAi, requestHash, type ResponseStore } from "../src/ai/cache.ts";
import { AiCheckFailed, AiInfraError, type AiClient, type AiRequest } from "../src/ai/client.ts";
import { FixtureAi } from "../src/ai/fake.ts";
import { INSTRUCTIONS, angleForTry, buildFileWriterPack } from "../src/ai/prompts.ts";
import { SCHEMAS } from "../src/ai/roles.ts";
import { validate, withoutLimits, type Schema } from "../src/ai/schema.ts";
import { buildTirionArgs, readOutcome, readUsage } from "../src/ai/tirion-cli.ts";
import { tirionContainerArgs } from "../src/ai/tirion-container.ts";

const req = (over: Partial<AiRequest> = {}): AiRequest => ({
  role: "test_writer",
  instructions: INSTRUCTIONS.test_writer,
  pack: "pack",
  cwd: ".",
  writablePaths: ["src/a.saboteur.test.ts"],
  timeoutSec: 60,
  ...over,
});

describe("schema validation", () => {
  it("accepts a valid test-writer answer and names what is wrong otherwise", () => {
    expect(validate(SCHEMAS.test_writer, { result: "TEST", explanation: "x", testName: "t" })).toEqual([]);
    expect(validate(SCHEMAS.test_writer, { result: "MAYBE", explanation: "x" })[0]).toContain("must be one of");
    expect(validate(SCHEMAS.test_writer, { result: "TEST" })).toContain("$.explanation: missing");
    expect(validate(SCHEMAS.test_writer, { result: "TEST", explanation: "x", extra: 1 })).toContain("$.extra: not allowed");
  });

  it("limits the reporter to three patterns", () => {
    const base = { headline: "h", captions: [] };
    expect(validate(SCHEMAS.reporter, { ...base, patterns: ["a", "b", "c"] })).toEqual([]);
    expect(validate(SCHEMAS.reporter, { ...base, patterns: ["a", "b", "c", "d"] })[0]).toContain("more than 3");
  });
});

describe("schemas for tirion", () => {
  const SUPPORTED = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "anyOf"]);
  const keywords = (s: Schema): string[] => [
    ...Object.keys(s),
    ...Object.values(s.properties ?? {}).flatMap(keywords),
    ...(s.items ? keywords(s.items) : []),
  ];
  it("uses only the keywords tirion supports, for every role", () => {
    for (const schema of Object.values(SCHEMAS)) {
      expect(keywords(withoutLimits(schema)).filter((k) => !SUPPORTED.has(k))).toEqual([]);
    }
    expect(withoutLimits(SCHEMAS.test_writer)).toEqual(SCHEMAS.test_writer);
  });
});

describe("prompts", () => {
  it("gives one session every bug of the file, and each bug its own history", () => {
    expect([1, 2, 3].map(angleForTry)).toEqual(["no_existing_tests", "with_existing_tests", "edge_cases"]);
    const bug = { mutator: "EqualityOperator", line: 1, endLine: 1, original: "x > y", replacement: "x >= y", functionName: "f", coveredBy: ["a.test.ts > covers it"] };
    const previous = { testCode: "it('old')", reasonCode: "passes_with_bug", instruction: "assert more", errorExcerpt: "boom" };
    const base = {
      servicePath: "src/a.ts",
      serviceSource: "x > y\nz",
      bugs: [bug, { ...bug, line: 2, endLine: 2, original: "z", replacement: "true", coveredBy: [], previous }],
      existingTestFile: { path: "src/a.test.ts", content: "it('exists')" },
      imports: [],
      allowedImports: ["lodash"],
      testCommand: "npm test",
      workbenchPath: "src/a.saboteur.test.ts",
      workbenchContent: "",
    };
    const first = buildFileWriterPack({ ...base, angle: "no_existing_tests" });
    expect(first).toContain("// BUG 1 START\nx > y\n// BUG 1 END\n// BUG 2 START\nz\n// BUG 2 END");
    expect(first).toContain("a.test.ts > covers it");
    expect(first).toContain("No existing test runs this code.");
    expect(first.indexOf("Judge reason: passes_with_bug")).toBeGreaterThan(first.indexOf("### Bug 2"));
    expect(first).toContain("boom");
    expect(first).not.toContain("it('exists')");
    expect(buildFileWriterPack({ ...base, angle: "with_existing_tests" })).toContain("it('exists')");
  });
});

describe("tirion args", () => {
  const files = { schema: "s.json", result: "r.json" };
  it("denies edit tools for read-only roles only", () => {
    const writer = buildTirionArgs(req(), files, {});
    const analyst = buildTirionArgs(req({ role: "bug_analyst", writablePaths: [] }), files, { model: "muse-ember-1.1" });
    expect(writer).not.toContain("--deny-tool");
    expect(analyst).toContain("--deny-tool");
    expect(analyst).toContain("apply_patch");
    expect(analyst.join(" ")).toContain("--build-base-model muse-ember-1.1");
    expect(writer).toContain("--ephemeral");
  });
});

describe("tirion container", () => {
  it("shares only the checkout, the exchange folder and Tirion's data, and passes variables by name", () => {
    const args = tirionContainerArgs("t1", { cwd: "/w/run1", exchangeDir: "/w/.tirion-sessions/a" }, ["tirion", "--cd", "/w/run1"], {
      image: "saboteur-worker",
      memory: "4g",
      cpus: "2",
      dataDir: "/data/tirion",
      envNames: ["VERTEX_PROJECT"],
    });
    const valuesOf = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
    expect(valuesOf("-v")).toEqual(["/w/run1:/w/run1", "/w/.tirion-sessions/a:/w/.tirion-sessions/a", "/data/tirion:/home/node/.tirion"]);
    expect(valuesOf("-e")).toEqual(["NODE_ENV=test", "CI=true", "VERTEX_PROJECT"]);
    expect(args.join(" ")).not.toMatch(/docker\.sock|--env-file|--privileged/);
    expect(args).toEqual(expect.arrayContaining(["--rm", "-i", "--cap-drop", "ALL"]));
    expect(args.slice(-4)).toEqual(["saboteur-worker", "tirion", "--cd", "/w/run1"]);
  });
});

describe("tirion outcome", () => {
  const exit = (code: number, stderr = "") => ({ code, stdout: "", stderr, timedOut: false });
  const answer = { result: "UNCATCHABLE", explanation: "e" } satisfies Record<string, JsonValue>;
  const gaveUp = exit(1, "Completion recovery stopped: the check still fails");
  const errorOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    return null;
  };

  it("does not take a failing check of the work for a broken connection", () => {
    const error = errorOf(() => readOutcome("test_writer", gaveUp, { usage: { session: { estimated_usd_micros: 500_000 } } }));
    expect(error).toBeInstanceOf(AiCheckFailed);
    expect(error).toMatchObject({ usage: { cost: 0.5 } });
    expect(errorOf(() => readOutcome("test_writer", exit(1, "boom"), null))).toBeInstanceOf(AiInfraError);
  });

  it("uses the answer when there is one, although the check failed", () => {
    expect(readOutcome("test_writer", gaveUp, { structured_output: answer })).toEqual(answer);
  });
});

describe("tirion usage", () => {
  it("reads tokens and dollars from the result file's session usage", () => {
    const usage = { session: { input_tokens: 9203, output_tokens: 99, cached_input_tokens: null, estimated_usd_micros: 14546 } };
    expect(readUsage({ usage })).toEqual({ tokens: 9302, cost: 0.014546 });
  });
  it("leaves unknown usage out instead of recording zero", () => {
    expect(readUsage({ usage: {} })).toEqual({ tokens: undefined, cost: undefined });
  });
});

describe("offline fixtures and replay", () => {
  const output = { result: "TEST", testName: "t1", explanation: "e" } satisfies Record<string, JsonValue>;

  it("appends the fixture test to the workbench", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sab-ai-"));
    const ai = new FixtureAi([{ role: "test_writer", match: "pack", output, appendToWritable: "it('t1', () => {});\n" }]);
    await ai.run(req({ cwd }));
    await ai.run(req({ cwd }));
    const text = await readFile(join(cwd, "src/a.saboteur.test.ts"), "utf8");
    expect(text.match(/it\('t1'/g)).toHaveLength(2);
  });

  it("fails clearly when no fixture matches", async () => {
    await expect(new FixtureAi([]).run(req())).rejects.toThrow("no fixture");
  });

  it("answers a repeated request from the store, rewriting the files", async () => {
    const map = new Map<string, JsonValue>();
    const store: ResponseStore = {
      get: async (h) => map.get(h) ?? null,
      put: async (h, _r, v) => void map.set(h, v),
    };
    const cwd1 = await mkdtemp(join(tmpdir(), "sab-ai-"));
    const cwd2 = await mkdtemp(join(tmpdir(), "sab-ai-"));
    let modelCalls = 0;
    const inner: AiClient = {
      run: async (r) => {
        modelCalls++;
        return new FixtureAi([{ role: "test_writer", output, appendToWritable: "it('t1', () => {});\n" }]).run(r);
      },
    };
    const cached = new CachingAi(inner, store);
    await cached.run(req({ cwd: cwd1 }));
    const replay = await cached.run(req({ cwd: cwd2 }));
    expect(modelCalls).toBe(1);
    expect([cached.hits, cached.misses]).toEqual([1, 1]);
    expect(replay.output).toEqual(output);
    expect(await readFile(join(cwd2, "src/a.saboteur.test.ts"), "utf8")).toContain("it('t1'");
    expect(requestHash(req())).toBe(requestHash(req()));
    expect(requestHash(req())).not.toBe(requestHash(req({ pack: "other" })));
  });
});
