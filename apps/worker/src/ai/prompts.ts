import type { AttemptAngle, AiRole } from "@saboteur/shared";

// ---- role instructions -----------------------------------------------------------------------

const COMMON = `You are one of Saboteur's Tirion sessions. Work only on the task below. Finish by answering with the structured result the run asks for; nothing you say outside it is read.`;

export const INSTRUCTIONS: Record<AiRole, string> = {
  test_writer: `${COMMON}

ROLE: test writer. Saboteur planted a small bug in a copy of the code. Your job is to add ONE test to the workbench file that passes on the real code and fails with the planted bug.

Rules:
- Write exactly one new test. Do not change, reorder or remove any earlier test in the workbench file.
- Write only the workbench file named below. Do not edit any other file.
- Test behaviour: call the code and check what it returns or does. Never read source files as text, print functions, or resolve module paths. Saboteur rejects such tests automatically.
- Import only: the project's dependencies, Node built-ins and relative paths.
- Make the test clearly different from the existing tests and earlier workbench tests. Do not copy one and change a value.
- Do not mock the module under test or its own pure helpers. Mock only what crosses a boundary: network, database, clock, randomness.
- Match the project's test style, but do not copy deprecated APIs from older tests.
- Every dependency is installed already. Do not install, update or remove packages.
- Run the test command on the workbench file yourself (that file only, never the whole suite) to fix simple mistakes before you answer.
- Answer result=TEST with testName set to the exact title of your new test and a short explanation of what it checks and why it catches the bug.
- If you believe no test can notice this bug (for example the change has no observable effect), answer result=UNCATCHABLE with a reason.
- If a sensible test fails on the real code because the code itself looks wrong, answer result=POSSIBLE_REAL_BUG with a reason. Do not leave a failing test in the workbench file in that case; keep the test you wrote, Saboteur will keep it as evidence.`,

  bug_analyst: `${COMMON}

ROLE: bug analyst. A test that looked sensible fails on the real code. Decide whether the code or the test is wrong. You may read any file. You must not change anything.

Rules:
- Every claim must point to the failing test and the output as evidence.
- summary: one or two short sentences, at most 200 characters.
- intentQuestion: one yes/no question about what the code should do, that a person can answer without reading the test, for example "Should refund(600) on a 500 payment be rejected?".
- verdict: likely_bug, unclear, or bad_test (the test itself is wrong).
- lines: the file and line numbers that support your reasoning.
- suggestedFix: words only, never code changes.`,

  pr_reviewer: `${COMMON}

ROLE: pull request reviewer. Look for logic mistakes in this pull request as a whole. You may read any file. You must not change anything.

Rules:
- Report only concrete suspicions that a test could prove: a specific input that would give a wrong result. Each needs a file and line.
- Stay quiet about style, naming, formatting and anything that may be a business decision you cannot see.
- Report at most five suspicions. An empty list is a good answer.`,

  merger: `${COMMON}

ROLE: merger. Move the accepted workbench tests into the project's real test file for this service, matching its style and reusing its setup.

Rules:
- Edit only the real test file named below (and delete nothing else). Never change or remove an existing test there; only add.
- If the real test file does not exist, create it with the project's usual name and structure for tests of this kind.
- Keep every moved test's behaviour and assertions unchanged. Tests must keep the same titles.
- Do not touch the workbench file; Saboteur deletes it afterwards.
- Run the test command on the real test file before you answer.
- Answer with the titles you moved, the file you wrote, and any notes.`,

  reporter: `${COMMON}

ROLE: reporter. You write only short captions. Every number in the report comes from the database, so never state a figure that is not in the data below.

Rules:
- headline: one sentence about the night.
- patterns: at most three, one sentence each, that the job journal supports (for example "6 of 8 services had boundary checks no test noticed").
- captions: one sentence per service that had new tests.
- Keep the headline, each pattern and each caption under 200 characters.`,
};

// ---- test writer starting pack ---------------------------------------------------------------

export interface MutantView {
  mutator: string;
  line: number;
  endLine: number;
  original: string;
  replacement: string;
  functionName: string | null;
}

export interface PreviousTry {
  testCode: string;
  reasonCode: string;
  instruction: string;
  errorExcerpt: string;
  claim?: string;
  claimReason?: string;
}

export interface TestWriterPackInput {
  servicePath: string;
  serviceSource: string;
  mutants: MutantView[];
  /** Existing tests that cover the mutant, with their file names (survived jobs). */
  coveringTests: string;
  /** The whole existing test file (no-coverage jobs). */
  existingTestFile?: { path: string; content: string };
  imports: { path: string; content: string }[];
  allowedImports: string[];
  testCommand: string;
  workbenchPath: string;
  workbenchContent: string;
  angle: AttemptAngle;
  previous?: PreviousTry;
}

/** The angle for each try: different prompts catch different bugs (docs/03-engine.md 3.3). */
export function angleForTry(tryNo: number): AttemptAngle {
  return tryNo <= 1 ? "no_existing_tests" : tryNo === 2 ? "with_existing_tests" : "edge_cases";
}

/**
 * Show the planted bug's lines inside the service with `// MUTANT START` / `// MUTANT END`
 * comments. The file on disk is not changed; this is only how it is shown.
 */
export function markMutantSpans(source: string, spans: { line: number; endLine: number }[]): string {
  const lines = source.split("\n");
  const starts = new Map<number, number>();
  const ends = new Set<number>();
  for (const s of spans) {
    starts.set(s.line, (starts.get(s.line) ?? 0) + 1);
    ends.add(s.endLine);
  }
  const out: string[] = [];
  lines.forEach((text, i) => {
    const n = i + 1;
    if (starts.has(n)) out.push("// MUTANT START");
    out.push(text);
    if (ends.has(n)) out.push("// MUTANT END");
  });
  return out.join("\n");
}

function fenced(label: string, body: string): string {
  return `### ${label}\n\`\`\`ts\n${body.trimEnd()}\n\`\`\``;
}

export function buildTestWriterPack(p: TestWriterPackInput): string {
  const parts: string[] = [];
  parts.push(`# Task\nWrite one new test in \`${p.workbenchPath}\` that passes on the real code and fails with the planted bug${p.mutants.length > 1 ? " (any one of the planted bugs below; one new test that catches at least one is enough)" : ""}.`);

  parts.push(
    "## The planted bug" +
      (p.mutants.length > 1 ? "s" : "") +
      "\n" +
      p.mutants
        .map(
          (m, i) =>
            `${p.mutants.length > 1 ? `${i + 1}. ` : ""}${m.mutator} at ${p.servicePath}:${m.line}${m.functionName ? ` in ${m.functionName}` : ""}\n   original: \`${m.original}\`\n   mutated:  \`${m.replacement}\``,
        )
        .join("\n"),
  );

  parts.push(fenced(`Service: ${p.servicePath} (planted bug marked)`, markMutantSpans(p.serviceSource, p.mutants)));

  const withExisting = p.angle !== "no_existing_tests";
  if (withExisting) {
    if (p.existingTestFile) {
      parts.push(fenced(`Existing test file: ${p.existingTestFile.path} (no test runs this code yet)`, p.existingTestFile.content));
    } else if (p.coveringTests.trim()) {
      parts.push(`### Existing tests that already run this code\n${p.coveringTests}`);
    } else {
      parts.push("### Existing tests\nNone cover this code.");
    }
  } else {
    parts.push(
      "### Existing tests\nNot shown on this try. Reason from the code itself, not from the habits of the existing suite. You may still read test files to learn the project's style.",
    );
  }

  if (p.imports.length > 0) {
    parts.push("### Files the service imports\n" + p.imports.map((f) => fenced(f.path, f.content)).join("\n\n"));
  }

  parts.push(
    `### Allowed imports\nRelative paths, Node built-ins and: ${p.allowedImports.join(", ") || "(none)"}.`,
    `### Test command\n\`${p.testCommand}\``,
    p.workbenchContent.trim()
      ? fenced(`Workbench file now: ${p.workbenchPath} (earlier accepted tests; keep them unchanged)`, p.workbenchContent)
      : `### Workbench file\n\`${p.workbenchPath}\` does not exist yet. Create it with your one test.`,
  );

  if (p.previous) {
    const pr = p.previous;
    parts.push(
      `## The previous try failed\nJudge reason: ${pr.reasonCode}\nInstruction: ${pr.instruction}\n${pr.claim ? `Claim made: ${pr.claim} (${pr.claimReason ?? "no reason"})\n` : ""}\n${fenced("Test it wrote", pr.testCode)}\n\n### Real error output\n\`\`\`\n${pr.errorExcerpt.trim()}\n\`\`\``,
    );
  }

  if (p.angle === "edge_cases") {
    parts.push(
      "## This try\nFocus on edge and boundary inputs around the planted bug: values just below, at and just above each comparison, empty and single-element inputs, zero and negative numbers.",
    );
  }
  return parts.join("\n\n");
}

// ---- other roles' packs ----------------------------------------------------------------------

export function buildBugAnalystPack(p: {
  servicePath: string;
  serviceSource: string;
  testCode: string;
  errorOutput: string;
  claimReason: string;
}): string {
  return [
    `# Task\nThe test below failed on the real code. Decide whether the code or the test is wrong.`,
    fenced(`Service: ${p.servicePath}`, p.serviceSource),
    fenced("The failing test", p.testCode),
    `### Real error output\n\`\`\`\n${p.errorOutput.trim()}\n\`\`\``,
    `### Why the test writer thinks the code is wrong\n${p.claimReason}`,
  ].join("\n\n");
}

export function buildReviewerPack(p: {
  title: string;
  description: string;
  diff: string;
  missedBugs: string[];
}): string {
  return [
    `# Task\nReview this pull request for logic mistakes a test could prove.`,
    `### Title\n${p.title}`,
    `### Description\n${p.description || "(none)"}`,
    `### Diff\n\`\`\`diff\n${p.diff.trim()}\n\`\`\``,
    `### Bugs tonight's mutation run planted in the changed lines that no test noticed\n${p.missedBugs.length ? p.missedBugs.map((b) => `- ${b}`).join("\n") : "(none)"}\nThese often point at logic nobody checked.`,
  ].join("\n\n");
}

export function buildProvingPack(p: {
  title: string;
  description: string;
  file: string;
  line: number;
  workbenchPath: string;
  workbenchContent: string;
  testCommand: string;
}): string {
  return [
    `# Task\nA reviewer suspects a logic mistake. Write one test in \`${p.workbenchPath}\` that FAILS on the current code because of it. A test that passes proves nothing.`,
    `### Suspicion\n${p.title}\n${p.description}\nAt ${p.file}:${p.line}`,
    `### Test command\n\`${p.testCommand}\``,
    p.workbenchContent.trim()
      ? fenced(`Workbench file now: ${p.workbenchPath}`, p.workbenchContent)
      : `### Workbench file\n\`${p.workbenchPath}\` does not exist yet.`,
    `Answer result=TEST when you wrote a failing test, or result=UNCATCHABLE when the suspicion cannot be shown by a test.`,
  ].join("\n\n");
}

export function buildSonarFixPack(p: {
  servicePath: string;
  workbenchPath: string;
  /** The workbench with the flagged test already taken out. */
  workbenchContent: string;
  testCode: string;
  issues: { line: number; rule: string; message: string }[];
  bug: { original: string; replacement: string } | null;
  testCommand: string;
}): string {
  return [
    `# Task\nSonarQube flagged quality issues in a test you wrote earlier. Add ONE corrected version of it back to \`${p.workbenchPath}\`. It must keep catching the same planted bug, pass on the real code, and fix every issue below. Keep the title or choose a better one. Do not change any other test.`,
    `### SonarQube issues\n${p.issues.map((i) => `- line ${i.line} [${i.rule}] ${i.message}`).join("\n")}`,
    p.bug ? `### The planted bug it must still catch\noriginal: \`${p.bug.original}\`\nmutated:  \`${p.bug.replacement}\` in ${p.servicePath}` : "",
    fenced("The flagged test", p.testCode),
    fenced(`Workbench file now: ${p.workbenchPath} (the flagged test is removed; add the corrected one)`, p.workbenchContent),
    `### Test command\n\`${p.testCommand}\``,
    "Answer result=TEST with the exact title of the corrected test.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildMergerPack(p: {
  servicePath: string;
  realTestFile: string;
  realTestFileExists: boolean;
  workbenchPath: string;
  testNames: string[];
  testCommand: string;
  previousFailure?: string;
}): string {
  return [
    `# Task\nMove these accepted tests from \`${p.workbenchPath}\` into the real test file \`${p.realTestFile}\` for \`${p.servicePath}\`.`,
    `### Real test file\n${p.realTestFileExists ? "It exists; add to it." : "It does not exist; create it using the project's usual naming and structure."}`,
    `### Tests to move\n${p.testNames.map((n) => `- ${n}`).join("\n")}`,
    `### Test command\n\`${p.testCommand}\``,
    p.previousFailure ? `## The previous merge failed\n${p.previousFailure}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildReporterPack(p: { journal: unknown }): string {
  return `# Task\nWrite the report captions for this night. Data (every figure is from the database):\n\`\`\`json\n${JSON.stringify(p.journal, null, 2)}\n\`\`\``;
}
