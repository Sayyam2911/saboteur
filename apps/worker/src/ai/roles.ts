import type { AiRole, AnalysisVerdict } from "@saboteur/shared";
import type { ProposedBug } from "../mutants/realistic.ts";
import type { Schema } from "./schema.ts";

// ---- structured results, one per Tirion role (docs/02-architecture.md "AI roles") -------------

export interface BugPlanterResult {
  bugs: ProposedBug[];
}

export interface TestWriterResult {
  /** `TEST` means the workbench file now holds one new test. */
  result: "TEST" | "UNCATCHABLE" | "POSSIBLE_REAL_BUG";
  testName?: string;
  explanation: string;
  /** Required for UNCATCHABLE and POSSIBLE_REAL_BUG. */
  reason?: string;
}

/** One entry per planted bug of the file, by its number in the starting pack. */
export interface FileWriterResult {
  bugs: (TestWriterResult & { bug: number })[];
}

export interface BugAnalystResult {
  verdict: AnalysisVerdict;
  summary: string;
  /** One yes/no question about intent a person can answer without reading the test. */
  intentQuestion: string;
  reasoning: string;
  lines: { file: string; line: number }[];
  suggestedFix: string;
}

export interface PrReviewerResult {
  suspicions: { title: string; description: string; file: string; line: number }[];
}

export interface MergerResult {
  /** Test names that were moved into the real test file. */
  merged: string[];
  /** Real test file that received them. */
  targetFile: string;
  notes: string;
}

export interface ReporterResult {
  headline: string;
  /** At most three one-sentence patterns from the job journal. */
  patterns: string[];
  /** One caption per service path. */
  captions: { path: string; caption: string }[];
}

// ---- JSON schemas given to `tirion --output-schema` -------------------------------------------

const str: Schema = { type: "string" };

/** The mistakes developers make, as the report names them. */
export const BUG_KINDS = [
  "Wrong calculation",
  "Missing step",
  "Wrong order",
  "Wrong value used",
  "Missed case",
  "Hidden error",
  "Lost data",
  "Wrong check",
];

export const SCHEMAS: Record<AiRole, Schema> = {
  bug_planter: {
    type: "object",
    required: ["bugs"],
    additionalProperties: false,
    properties: {
      bugs: {
        type: "array",
        items: {
          type: "object",
          required: ["line", "original", "replacement", "kind", "effect", "example"],
          properties: {
            line: { type: "integer" },
            original: str,
            replacement: str,
            kind: { type: "string", enum: BUG_KINDS },
            effect: str,
            example: str,
          },
        },
      },
    },
  },
  test_writer: {
    type: "object",
    required: ["result", "explanation"],
    additionalProperties: false,
    properties: {
      result: { type: "string", enum: ["TEST", "UNCATCHABLE", "POSSIBLE_REAL_BUG"] },
      testName: str,
      explanation: str,
      reason: str,
    },
  },
  file_writer: {
    type: "object",
    required: ["bugs"],
    additionalProperties: false,
    properties: {
      bugs: {
        type: "array",
        items: {
          type: "object",
          required: ["bug", "result", "explanation"],
          properties: {
            bug: { type: "integer" },
            result: { type: "string", enum: ["TEST", "UNCATCHABLE", "POSSIBLE_REAL_BUG"] },
            testName: str,
            explanation: str,
            reason: str,
          },
        },
      },
    },
  },
  bug_analyst: {
    type: "object",
    required: ["verdict", "summary", "intentQuestion", "reasoning", "lines", "suggestedFix"],
    additionalProperties: false,
    properties: {
      verdict: { type: "string", enum: ["likely_bug", "unclear", "bad_test"] },
      summary: { type: "string", maxLength: 240 },
      intentQuestion: str,
      reasoning: str,
      lines: {
        type: "array",
        items: {
          type: "object",
          required: ["file", "line"],
          properties: { file: str, line: { type: "integer" } },
        },
      },
      suggestedFix: str,
    },
  },
  pr_reviewer: {
    type: "object",
    required: ["suspicions"],
    additionalProperties: false,
    properties: {
      suspicions: {
        type: "array",
        maxItems: 5,
        items: {
          type: "object",
          required: ["title", "description", "file", "line"],
          properties: { title: str, description: str, file: str, line: { type: "integer" } },
        },
      },
    },
  },
  merger: {
    type: "object",
    required: ["merged", "targetFile", "notes"],
    additionalProperties: false,
    properties: { merged: { type: "array", items: str }, targetFile: str, notes: str },
  },
  reporter: {
    type: "object",
    required: ["headline", "patterns", "captions"],
    additionalProperties: false,
    properties: {
      headline: { type: "string", maxLength: 240 },
      patterns: { type: "array", maxItems: 3, items: { type: "string", maxLength: 240 } },
      captions: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "caption"],
          properties: { path: str, caption: { type: "string", maxLength: 240 } },
        },
      },
    },
  },
};

/** Roles whose sessions may edit files. Everything else is read-only (ADR-0011). */
export const WRITING_ROLES: ReadonlySet<AiRole> = new Set(["test_writer", "file_writer", "merger"]);
