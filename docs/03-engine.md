# 3. The engine

The engine is the part of the worker that turns "missed bugs" into "accepted tests". It works the same on main and on PRs. Only the set of lines it plants bugs in differs.

## 3.1 Scanning

See [ADR-0012](adr/0012-mutant-selection-and-planting.md).

1. **Baseline:** install dependencies and run the existing tests. If any fail, stop the target and say so in the report. New tests can't be judged against a broken starting point.
2. **Which lines:** main on its first run: every line. Main later: lines added or changed since `last_scanned_main_sha`. A PR: lines the PR changed against its base.
3. **Categories, in order:** services, then controllers, then helpers. Each is a file pattern in settings. Defaults: `src/**/*.service.ts`, `src/**/*.controller.ts`, `src/**/{helpers,utils}/**/*.ts`.
4. **Scan, in small batches:** each file is cut into pieces of about 120 lines, between statements or class members (StrykerJS only keeps mutants that lie fully inside a line range). One StrykerJS run covers a batch of about 150 lines: the first piece of every file, then the second, and so on. When the jobs of a batch are done, the next batch is scanned, so the AI starts after minutes and nothing is scanned that the night has no time for.
   - `--testFiles`: only the tests that import the scanned files directly. On ChartDB this cut the first test pass from 87 to 3 seconds for one file. Files that no test imports are scanned last, with every test that loads them.
   - `coverageAnalysis: "perTest"` records which existing tests cover each mutant (used in 3.3).
   - `--ignoreStatic` skips mutants in code that runs only once at import: each would need the whole test run.
   - Saboteur's own new tests are kept out of the scan, so the "before" rate is the project's own.
   - The first scan failing stops the target. Later, a batch that fails is left out and the night goes on; three in a row stop the target.
5. **Noise filter (arid code):** mutants that no sensible test should check are never planted or are dropped before they become jobs:
   - inside logging, metrics and tracing calls (`console.*`, `logger.*` and patterns in settings);
   - timeout, retry and delay values;
   - string literals that only feed a log or error message.
   This uses StrykerJS's `mutator.excludedMutations`, `// Stryker disable` comments the user may already have, and a small rule list applied to the scan results. Dropped mutants are counted in the report as "skipped as noise", not hidden.
6. **One mutant per line:** if several missed mutants share a line, only the highest-priority one becomes a job straight away. The others wait behind it and are usually cleared by the "already covered" check (3.2).
7. **What becomes a job, in two queues:**
   - **Survived** (tests ran the code but didn't notice): the main queue.
   - **No coverage** (no test ran the code): a second queue, worked only after the category's survived jobs are done. No-coverage mutants in the same function are grouped into **one job**, because one new test that calls the function usually catches several of them. The job is accepted when its test catches at least one of the group; the rest go back through the "already covered" check.
8. **Priority inside a service** (most useful first, from Google's findings on which mutants developers act on):
   1. comparisons, boolean logic and conditions (`EqualityOperator`, `LogicalOperator`, `ConditionalExpression`), removed blocks (`BlockStatement`) and return values;
   2. everything else;
   3. last: arithmetic (`ArithmeticOperator`), increments (`UpdateOperator`), remaining string literals (`StringLiteral`), and list and object literals (`ArrayDeclaration`, `ObjectLiteral`), whose planted bugs often change nothing a test can see.

The next category starts when the previous one is fully scanned and has no jobs left. If time runs out first, the report covers the pieces that were scanned.

## 3.2 Rounds and jobs

- **A job** = one missed bug (or one group of no-coverage bugs in a function) → one new test.
- **A round** = one job for every service in the category that still has jobs, highest priority bug first.
- Rounds repeat until no jobs are left. There are no fixed numbers: a service with 8 missed bugs takes part in 8 rounds, one with 3 in 3.
- **Before each job:** plant that one mutant (3.4, "Planting one mutant") and run the current workbench file. If an earlier new test already catches it, mark the job `already_covered` and skip it without calling Tirion.
- Jobs run one at a time.

Example: refunds 8 missed, orders 14, users 3 → 14 rounds, up to 25 jobs.

## 3.3 What Tirion gets

See [ADR-0010](adr/0010-tirion-sees-source-behaviour-only-tests.md).

**Starting pack:**
- the service file, with the planted bug's span marked by `// MUTANT START` and `// MUTANT END` comments (the file itself is not changed; this is only how it is shown)
- the planted bug as **original vs mutated** code side by side (StrykerJS's `original` and `replacement`), plus file, line and mutator name
- the existing tests that cover this mutant (from StrykerJS's per-test coverage), each with the name of its file; for a no-coverage job, the whole existing test file instead
- the files the service directly imports
- the allowed imports: the project's dependencies, Node built-ins and relative paths
- the test command
- the workbench file as it is now (earlier accepted tests)
- on a retry: the full record of the previous try (its test, the Judge's **reason code** and matching instruction, the real error output, trimmed of repeated or very long log text)

**Access:** read any file in the checkout. Write **only** the service's workbench file, `<name>.saboteur.spec.ts` or `.saboteur.test.ts`, following the project's own test naming and folder so its test runner picks the file up. Run the test command itself, to fix simple mistakes before handing over.

**Instructions it always gets:**
- Write one test that passes on the real code and fails with the planted bug.
- Test behaviour: call the code and check what it returns or does. Never read source files as text.
- Make the test clearly different from the existing tests and earlier workbench tests; don't copy one and change a value.
- Don't mock the module under test or its own pure helpers. Mock only what crosses a boundary (network, database, clock, randomness).
- Match the project's test style, but don't copy deprecated APIs from older tests.
- Don't change or remove earlier tests in the workbench file.
- If you believe no test can notice this bug, say `UNCATCHABLE` with a reason.
- If a sensible test fails on the real code because the code looks wrong, say `POSSIBLE_REAL_BUG` with a reason.

**A different angle on each try.** Each try is told what to try differently, because different prompts catch different bugs (LLMutantKiller found that runs with and without existing tests each caught bugs the other missed):

| Try | Angle |
|---|---|
| 1 | Starting pack **without** the existing tests, so Tirion reasons from the code rather than copying the suite's habits |
| 2 | Full starting pack, **with** the existing tests, plus the record of try 1 |
| 3 | Full starting pack plus the record of try 2, with the instruction to focus on edge and boundary inputs around the planted bug |

Every try is a **fresh session**. Nothing depends on an earlier conversation, which is what makes resuming safe.

## 3.4 The Judge

Plain code, not AI. It runs the quickest checks first and stops at the first failure. See [ADR-0005](adr/0005-judge-is-plain-code.md).

| # | Check | How | Reason code if it fails |
|---|---|---|---|
| 1 | Only the workbench file changed, and earlier tests in it are intact | `git diff` against the last accepted state | `touched_other_files` |
| 2 | The file parses and type-checks | TypeScript compiler on the workbench file only, no emit | `syntax` |
| 3 | Every import is allowed | Static scan: project dependency, Node built-in or relative path | `forbidden_import` |
| 4 | The test doesn't read source code as text | Static scan of the new test: no `fs` reads of `src/`, no `Function.prototype.toString` or `.toString()` on functions, no regex over source text, no `require.resolve` tricks on source | `reads_source` |
| 5 | Not a near-copy of another test | Compare the new test's body, with whitespace, names and string values normalised, against earlier workbench tests and the existing tests in its file | `duplicate` |
| 6 | Passes on the real code, 3 times in a row, and earlier workbench tests still pass | Run the workbench file 3 times | `fails_on_original` (first run fails) or `flaky` (a later run fails) |
| 7 | **The new test itself** fails with the planted bug | Plant the mutant and run only the new test (`-t "<test name>"`) | `passes_with_bug` |

Each reason code has a fixed retry instruction, for example `forbidden_import` → "Only these imports are allowed: …", `passes_with_bug` → "Your test passed with the bug planted, so it doesn't check the changed behaviour. The bug changes `<original>` to `<replacement>`; assert on a result that differs between the two." The code is saved on the try and shown in the report as the reason a job was parked.

SonarQube is not a per-test check. It runs once per service (3.7).

**Planting one mutant.** StrykerJS has no way to re-run a single mutant cheaply; every call pays for its own start-up and dry run. So the engine plants a mutant itself: it applies StrykerJS's saved location and replacement as a text patch to the file in the checkout, runs only the workbench file (or only the new test), then restores the file. The "already covered" check (3.2) and Judge check 7 both work this way. If the patched file doesn't parse (it should, since StrykerJS produced it), the job is marked as an infrastructure failure, not a try.

**Outcomes:**

| What happened | Result |
|---|---|
| All checks pass | Test **accepted**: kept in the workbench and saved to the database straight away |
| A check fails | Next try, with the reason code and failure record. After **3 tries**: job **parked** with the last reason |
| Tirion says `UNCATCHABLE` | A second fresh try must agree. If it does: **possibly uncatchable**, shown for the user to check |
| Tirion says `POSSIBLE_REAL_BUG` | Goes to the **Bug Analyst** (3.5) |
| Something outside failed (network, AI service, SonarQube, GitHub) | Doesn't count as a try. Wait and retry that step. |
| Run interrupted mid-try | Doesn't count as a try. The try starts again on resume. |

**Remembered verdicts.** A bug marked "possibly uncatchable" or dismissed with "Mark as fine" is remembered by file, mutator, original and replacement text, and the code around it. If the same mutant on unchanged code turns up again (for example when a PR is pushed to again), it is skipped and not turned into a job.

## 3.5 Bug Analyst

A Tirion session in the Bug Analyst role, started by Omega, that runs only when a job is flagged `POSSIBLE_REAL_BUG`.

- **Gets:** the service code, Tirion's test, the real error output. Can read any file. Can't change anything.
- **Writes:** one yes/no question about intent that a person can answer without reading the test (for example "Should `refund(600)` on a 500 payment be rejected?"), what the code does now and what the test expects, why it thinks the code is wrong with specific lines, a confidence (likely bug, unclear, probably a bad test), and a suggested fix in words only.
- **Guards:** every claim must point to the failing test as evidence. If it decides the test was wrong, the job goes back into the queue as an ordinary failed try.
- **Output:** a "possible real bug" entry at the top of the report, and in the PR's summary comment for PR runs. The proving test is kept in the database, not merged, since it fails on the current code.

## 3.6 The workbench and the merge

See [ADR-0006](adr/0006-workbench-file-and-end-of-run-merge.md).

- Accepted tests accumulate in the workbench file. They are **also saved to the database on acceptance**. The database is the source of truth: after a crash, the workbench is rebuilt from it.
- **At the end of the target's work**, Tirion merges each service's accepted tests into its real test file (for example `refunds.service.spec.ts`), matching its style and reusing its setup. If the service has no test file, the workbench file is renamed to the project's usual name.
- **Merge check** (plain code): the whole test suite passes, each moved test still catches its bug, and the author's existing tests were only added to, never changed or removed.
- Merge check fails: Tirion gets the reason and tries again, up to 3 tries. Tests still failing are **not pushed**. They stay in the database and show on the dashboard as "accepted but couldn't be merged", with a "Create PR" button.
- Workbench files are deleted and never pushed.
- **One commit per branch:** one for main's new branch, one per PR.

## 3.7 SonarQube

See [ADR-0007](adr/0007-sonarqube-per-service-and-final.md).

1. **Per service:** when a service has no jobs left, SonarQube analyses its workbench file once.
2. Issues are matched to tests by line. Only the flagged tests go back to Tirion, with SonarQube's reasons.
3. Fixed tests go through Judge checks 1–7 again, then SonarQube again. Up to 3 tries.
4. A test still failing after 3 tries is dropped, with the reason in the report. The rest are kept.
5. **Final check:** after the merge, one more analysis on the finished branch before the commit, using the same fix loop. Tests that still fail are left out of the commit and shown as unmerged.
6. **On PRs:** SonarQube judges all new code in a PR, including the author's. Only issues on lines Saboteur wrote count.

## 3.8 After the run

- Main: `last_scanned_main_sha` advances only when the main target completes, so an interrupted run skips nothing.
- Parked jobs, possibly uncatchable bugs and unmerged tests stay on the dashboard. They are not retried automatically.
