import type { AttemptAngle, AiRole } from "@saboteur/shared";

// ---- role instructions -----------------------------------------------------------------------

const COMMON = `You are one of Saboteur's Tirion sessions. Work only on the task below. Finish by answering with the structured result the run asks for; nothing you say outside it is read.`;

export const INSTRUCTIONS: Record<AiRole, string> = {
  bug_planter: `${COMMON}

ROLE: bug planter. Saboteur checks how good a project's tests are: it plants a bug in a copy of the code and looks whether any test notices. Your job is to invent the bugs for one source file. You must not change anything; Saboteur plants the bugs itself.

First understand what the file is for and what its callers rely on. Then invent mistakes a good developer could really make here and miss in review, each of which would hurt a user of this software. Think of:
- a calculation that leaves out or mixes up one of its inputs
- a step that is skipped, or done in the wrong order
- the wrong field, variable, key or default used
- a case that is forgotten: empty, missing, duplicate, the last item, a name in another schema or with other letter case
- an error that is swallowed, or a failure reported as success
- data that is lost, duplicated, or changed for someone else who shares it

Rules:
- Work from the code below; it is nearly always enough. Open at most two other files, and only to settle one specific question. Run no commands and no tests, and do not look at the existing tests. Answer as soon as you have the bugs.
- Each bug must do a different kind of harm. Two bugs in the same rule, or with the same effect on the user, count as one.
- Every bug must change a result, an output or a side effect that a test can see by calling the file's exported code. No change to log text, error wording, comments, types, names or speed.
- Do NOT just flip or shift an operator (> to >=, && to ||, === to !==), negate a condition, or fix it to true or false. Saboteur refuses those.
- Every bug must be subtle: the code still parses, still type-checks and still works for the most common input.
- Each bug is one small change in one place, usually 1 to 6 lines, and stands on its own. Put the bugs in different functions where you can, the most harmful first.
- original: the exact code to replace, copied character for character from the file (without the line numbers), whole lines, and enough of them to occur only once. replacement: the full new text for exactly those lines. line: where original starts.
- effect: finish the sentence "With this bug, ..." in plain words for the software's user, at most 140 characters, no code. For example "two tables with the same name in different schemas are treated as one".
- example: one concrete input, the right result, and the result with the bug, at most 300 characters.
- If the file has fewer places where a bug would matter, give fewer. An empty list is a good answer for a file without real logic.`,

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

  file_writer: `${COMMON}

ROLE: test writer. Saboteur planted a few small bugs, one at a time, in copies of one source file. No existing test noticed them. Your job is to add ONE test per bug to the workbench file. Each test passes on the real code and fails when its bug is planted.

Rules:
- One new test per bug, each with its own clear title that says what the code should do. Never mention Saboteur, planted bugs or mutants in a test.
- Write every test as a plain top-level it("...", ...) call, not inside describe(), so each one can be judged alone. Each must pass when it runs on its own.
- Do not change, reorder or remove any earlier test in the workbench file.
- Write only the workbench file named below. Do not edit any other file.
- Test behaviour through the file's exported functions: call the code and check what it returns or does. Never read source files as text, print functions, or resolve module paths. Saboteur rejects such tests automatically.
- Pick inputs that reach the changed decision and make its result differ. Assert on that exact result, not on something loose.
- Import only: the project's dependencies, Node built-ins and relative paths.
- Do not mock the module under test or its own pure helpers. Mock only what crosses a boundary: network, database, clock, randomness.
- Match the project's test style, but do not copy an existing test and change a value.
- The tests are type-checked like the rest of the project: give every object all the fields its type requires (a small helper that fills in defaults is fine). SonarQube also checks their quality: no unused imports or variables, no \`any\`, no empty functions, no commented-out code.
- Every dependency is installed already. Do not install, update or remove packages.
- Run the test command on the workbench file yourself (that file only, never the whole suite) to fix simple mistakes before you answer.
- Be quick: read only the files you need, and do not spend long on one bug while others wait.

Answer with one entry per bug, using its number:
- result=TEST with testName set to the exact title of its test, and a short explanation of why the test notices the bug. One test may be named for two bugs if it catches both.
- result=UNCATCHABLE with a reason if no test can notice this bug, for example because the change has no observable effect.
- result=POSSIBLE_REAL_BUG with a reason and testName if a sensible test fails on the real code because the code itself looks wrong. Leave that failing test in the workbench file; Saboteur keeps it as evidence.`,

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

// ---- bugs and earlier tries ---------------------------------------------------------------

export interface MutantView {
  mutator: string;
  line: number;
  endLine: number;
  original: string;
  replacement: string;
  functionName: string | null;
  /** In words, for bugs the AI invented. */
  description?: string | null;
  example?: string | null;
}

export interface PreviousTry {
  testCode: string;
  reasonCode: string;
  instruction: string;
  errorExcerpt: string;
  claim?: string;
  claimReason?: string;
}

/** The angle for each try: different prompts catch different bugs (docs/03-engine.md 3.3). */
export function angleForTry(tryNo: number): AttemptAngle {
  return tryNo <= 1 ? "no_existing_tests" : tryNo === 2 ? "with_existing_tests" : "edge_cases";
}

function fenced(label: string, body: string): string {
  return `### ${label}\n\`\`\`ts\n${body.trimEnd()}\n\`\`\``;
}

// ---- bug planter starting pack ---------------------------------------------------------------

export function buildBugPlanterPack(p: {
  path: string;
  source: string;
  count: number;
  /** A PR's changed lines; null means the whole file. */
  changed: readonly { start: number; end: number }[] | null;
  earlier: readonly { line: number; what: string }[];
  imports: readonly { path: string; content: string }[];
}): string {
  const numbered = p.source
    .trimEnd()
    .split("\n")
    .map((l, i) => `${i + 1}| ${l}`)
    .join("\n");
  return [
    `# Task\nInvent up to ${p.count} realistic bugs for \`${p.path}\`.`,
    p.changed
      ? `### Changed lines\nThis file is part of a pull request. Every bug must touch at least one of its changed lines: ${p.changed.map((r) => (r.start === r.end ? r.start : `${r.start}-${r.end}`)).join(", ")}.`
      : "",
    p.earlier.length > 0 ? `### Already planted\nInvent different ones, in other places:\n${p.earlier.map((e) => `- line ${e.line}: ${e.what}`).join("\n")}` : "",
    fenced(`${p.path} (with line numbers)`, numbered),
    p.imports.length > 0 ? `### Files it imports\n${p.imports.map((f) => fenced(f.path, f.content)).join("\n\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ---- file writer starting pack ----------------------------------------------------------------

export interface FileWriterPackInput {
  servicePath: string;
  serviceSource: string;
  bugs: (MutantView & {
    /** Names of the tests that already run this code without noticing the bug. */
    coveredBy: string[];
    previous?: PreviousTry;
  })[];
  existingTestFile?: { path: string; content: string };
  imports: { path: string; content: string }[];
  allowedImports: string[];
  testCommand: string;
  typeCheckCommand?: string;
  workbenchPath: string;
  workbenchContent: string;
  angle: AttemptAngle;
}

/** Mark each bug's lines in the shown source with its number. The file on disk is not changed. */
function markBugs(source: string, bugs: readonly { line: number; endLine: number }[]): string {
  return source
    .split("\n")
    .flatMap((text, i) => {
      const at = (key: "line" | "endLine") => bugs.flatMap((b, n) => (b[key] === i + 1 ? [n + 1] : []));
      return [...at("line").map((n) => `// BUG ${n} START`), text, ...at("endLine").map((n) => `// BUG ${n} END`)];
    })
    .join("\n");
}

/** Original and mutated code, inline when short. */
function codeChange(b: { original: string; replacement: string }): string {
  if (!`${b.original}${b.replacement}`.includes("\n") && b.replacement) return `original: \`${b.original}\`\nmutated:  \`${b.replacement}\``;
  return `${fenced("original", b.original)}\n${b.replacement.trim() ? fenced("mutated", b.replacement) : "mutated: the code above is removed"}`;
}

/** Everything one session needs to write the tests for all of a file's missed bugs. */
export function buildFileWriterPack(p: FileWriterPackInput): string {
  const bug = (b: FileWriterPackInput["bugs"][number], i: number) => {
    const lines = [
      `### Bug ${i + 1}: ${p.servicePath}:${b.line}${b.functionName ? ` in ${b.functionName}` : ""}`,
      ...(b.description ? [`With this bug, ${b.description}.`] : []),
      ...(b.example ? [`Example (check it against the code before you rely on it): ${b.example}`] : []),
      codeChange(b),
      b.coveredBy.length > 0
        ? `Existing tests that run this code and do not notice: ${b.coveredBy.slice(0, 5).join("; ")}${b.coveredBy.length > 5 ? ` and ${b.coveredBy.length - 5} more` : ""}`
        : "No existing test runs this code.",
    ];
    if (b.previous) {
      const { reasonCode, instruction, testCode, errorExcerpt } = b.previous;
      lines.push(`Your last try failed (Judge reason: ${reasonCode}). ${instruction}`);
      if (testCode) lines.push(fenced("The test it wrote", testCode));
      if (errorExcerpt.trim()) lines.push(`Output:\n\`\`\`\n${errorExcerpt.trim()}\n\`\`\``);
    }
    return lines.join("\n");
  };
  const parts = [
    `# Task\nAdd one test per bug below to \`${p.workbenchPath}\`. Each passes on the real code and fails when its bug is planted.`,
    `## The planted bugs\n${p.bugs.map((b, i) => bug(b, i)).join("\n\n")}`,
    fenced(`Source: ${p.servicePath} (the bugs' places are marked)`, markBugs(p.serviceSource, p.bugs)),
  ];
  if (p.angle !== "no_existing_tests" && p.existingTestFile) {
    parts.push(fenced(`Existing test file: ${p.existingTestFile.path}`, p.existingTestFile.content));
  } else if (p.existingTestFile) {
    parts.push(`### Existing tests\nIn ${p.existingTestFile.path}. Read its first lines for the project's style, but reason from the code itself, not from the habits of the existing suite.`);
  }
  if (p.imports.length > 0) parts.push("### Files the source imports\n" + p.imports.map((f) => fenced(f.path, f.content)).join("\n\n"));
  parts.push(
    `### Allowed imports\nRelative paths, Node built-ins and: ${p.allowedImports.join(", ") || "(none)"}.`,
    `### Test command\n\`${p.testCommand}\``,
    ...(p.typeCheckCommand ? [`### Type check\nRun it once when your tests pass, and fix any error in the workbench file:\n\`${p.typeCheckCommand}\``] : []),
    p.workbenchContent.trim()
      ? fenced(`Workbench file now: ${p.workbenchPath} (earlier accepted tests; keep them unchanged)`, p.workbenchContent)
      : `### Workbench file\n\`${p.workbenchPath}\` does not exist yet. Create it.`,
  );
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
  bug: { original: string; replacement: string; description?: string | null } | null;
  testCommand: string;
}): string {
  return [
    `# Task\nSonarQube flagged quality issues in a test you wrote earlier. Add ONE corrected version of it back to \`${p.workbenchPath}\`. It must keep catching the same planted bug, pass on the real code, and fix every issue below. Keep the title or choose a better one. Do not change any other test.`,
    `### SonarQube issues\n${p.issues.map((i) => `- line ${i.line} [${i.rule}] ${i.message}`).join("\n")}`,
    p.bug ? `### The planted bug it must still catch, in ${p.servicePath}\n${p.bug.description ? `With this bug, ${p.bug.description}.\n` : ""}${codeChange(p.bug)}` : "",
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
