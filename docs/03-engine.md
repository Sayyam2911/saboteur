# 3. The engine

The engine is the part of the worker that turns "missed bugs" into "accepted tests". It works the same on main and on PRs. Only the set of lines it plants bugs in differs.

## 3.1 Scanning

See [ADR-0012](adr/0012-mutant-selection-and-planting.md).

1. **Baseline:** install dependencies and run the existing tests. If any fail, stop the target and say so in the report. New tests can't be judged against a broken starting point.
2. **Which lines:** main on its first run: every line. Main later: lines added or changed since `last_scanned_main_sha`. A PR: lines the PR changed against its base.
3. **Categories, in order:** services, then controllers, then helpers. Each is a file pattern in settings. Defaults: `src/**/*.service.ts`, `src/**/*.controller.ts`, `src/**/{helpers,utils}/**/*.ts`.
4. **Which files:** those with logic in them (calls, calculations, branches inside functions). Files of data or types are left out. Within a category, the file with the most logic goes first. See [ADR-0013](adr/0013-every-file-first.md).
5. **Every file first, then deeper:** every file gets one pass before any file gets a second. A file gets one pass per 40 pieces of logic, at most 8. A PR gets one pass over its changed lines.
6. **Inventing bugs:** a read-only Tirion session (bug planter) reads the file and proposes up to 5 realistic mistakes, the most harmful first. Each comes with the exact code change, what goes wrong for the user in plain words, and an example. It is told which bugs were planted before. Three files are done at once. See [ADR-0014](adr/0014-ai-plants-realistic-bugs.md).
7. **Checking the proposals**, in plain code. Refused: a flipped operator or true/false, a change of layout or comments only, code that is not in the file, more than 20 lines, a place that already has a bug, a line the PR did not change, and code that no longer parses or type-checks. The log says why.
8. **Asking the project's own tests:** each bug is planted and the tests that load the file are run: first those that import it directly, then the rest. Any failure means "caught". Those tests must pass without the bug first, or the file is left out. A file no test loads needs no run.
9. **What becomes a job:** at most **3 missed bugs per file and pass**, and at most **5 per PR**. The catch rate counts every planted bug, also those that did not become a job.
10. A file whose bugs cannot be made or checked is left out. Three batches in a row without any result stop the target.

**With `BUG_PLANTER=stryker`** steps 4 to 8 use StrykerJS instead: bugs only at conditions, comparisons, `&&`, `||` and `??`, 8 places per file and pass, up to 6 files per StrykerJS run, with `coverageAnalysis: "perTest"`, `--ignoreStatic` and `--testFiles`. Logging, metrics and timing code gets no bugs. Of the bugs one decision allows, the clearest becomes the job.

If time runs out, the report covers the files that were scanned.

## 3.2 Sessions and lanes

- **A job** = one missed bug → one new test.
- **A session** = all open jobs of one file, given to Tirion together. The Judge decides on each test by itself (3.4), so a weak test costs only its own bug.
- Bugs still open after the first session get **one more**, with the reasons. Then they are parked.
- **Lanes:** main works several files at once (`PARALLEL_FILES`, default 3). Each lane has its own checkout and container, so no session or check ever sees another lane's planted bugs. Bugs are invented ahead in the target's own checkout, which stays clean; a lane then shows them to the project's tests (steps 7 and 8) and a lane writes the new tests.
- PRs come before main and run side by side, one slot each. Main starts when all of them are finished, reviews and comments included, and then has every slot to itself. PRs and lanes never use more than `PARALLEL_FILES` slots.
- **Before each session:** plant each of its bugs (3.4, "Planting one mutant") and run the current workbench file. If an earlier new test already catches one, its job is `already_covered` and Tirion does not see it.
- `MAX_RUN_COST_USD` sends the run to wrap-up when its recorded AI cost reaches that amount.

## 3.3 What Tirion gets

See [ADR-0010](adr/0010-tirion-sees-source-behaviour-only-tests.md).

**Starting pack:**
- the service file, with each planted bug's place marked by numbered `// BUG 1 START` and `// BUG 1 END` comments (the file itself is not changed; this is only how it is shown)
- each planted bug as **original vs mutated** code side by side, with its file and line, and what goes wrong in words with an example
- the existing tests that run this code without noticing
- the files the service directly imports
- the allowed imports: the project's dependencies, Node built-ins and relative paths
- the test command
- the workbench file as it is now (earlier accepted tests)
- on a retry: the full record of the previous try (its test, the Judge's **reason code** and matching instruction, the real error output, trimmed of repeated or very long log text)

**Access:** read any file in the checkout. Write **only** the service's workbench file, `<name>.saboteur.spec.ts` or `.saboteur.test.ts`, following the project's own test naming and folder so its test runner picks the file up. Run the test command itself, to fix simple mistakes before handing over.

**Instructions it always gets:**
- Write one test per bug that passes on the real code and fails with that bug planted, at the top level of the file so each can be judged alone.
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

Every try is a **fresh session**. Nothing depends on an earlier conversation, which is what makes resuming safe.

## 3.4 The Judge

Plain code, not AI. It runs the quickest checks first. A test that fails one is taken out of the file and the rest go on; checks 1, 3 and 4 are about the whole file and reject all its new tests. See [ADR-0005](adr/0005-judge-is-plain-code.md).

| # | Check | How | Reason code if it fails |
|---|---|---|---|
| 1 | Only the workbench file changed, and earlier tests in it are intact | `git diff` against the last accepted state | `touched_other_files` |
| 2 | The file parses and type-checks | TypeScript compiler on the workbench file only, no emit | `syntax` |
| 3 | Every import is allowed | Static scan: project dependency, Node built-in or relative path | `forbidden_import` |
| 4 | The test doesn't read source code as text | Static scan of the new test: no `fs` reads of `src/`, no `Function.prototype.toString` or `.toString()` on functions, no regex over source text, no `require.resolve` tricks on source | `reads_source` |
| 5 | Not a near-copy of another test | Compare the new test's body, with whitespace, names and string values normalised, against the project's existing tests for that file | `duplicate` |
| 6 | Passes on the real code, 3 times in a row, and earlier workbench tests still pass | Run the workbench file 3 times | `fails_on_original` (first run fails) or `flaky` (a later run fails) |
| 7 | **The new test itself** fails with the planted bug | Plant the mutant and run only the new test (`-t "<test name>"`). A test that catches no bug is removed | `passes_with_bug` |

Each reason code has a fixed retry instruction, for example `forbidden_import` → "Only these imports are allowed: …", `passes_with_bug` → "Your test passed with the bug planted, so it doesn't check the changed behaviour. The bug changes `<original>` to `<replacement>`; assert on a result that differs between the two." The code is saved on the try and shown in the report as the reason a job was parked.

SonarQube is not a per-test check (3.7).

**Planting one mutant.** StrykerJS has no way to re-run a single mutant cheaply; every call pays for its own start-up and dry run. So the engine plants a mutant itself: it applies the bug's saved location and replacement as a text patch to the file in the checkout, runs only the workbench file (or only the new test), then restores the file. The "already covered" check (3.2) and Judge check 7 both work this way. If the patched file doesn't parse, the job is marked as an infrastructure failure, not a try.

**Outcomes:**

| What happened | Result |
|---|---|
| All checks pass | Test **accepted**: kept in the workbench and saved to the database straight away |
| A check fails | Next try, with the reason code and failure record. After **2 sessions**: job **parked** with the last reason |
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
- If the project uses Prettier, the file is laid out with it before the check, because many projects fail their build on layout alone. A layout that would change one of the author's tests is undone.
- **Merge check** (plain code): the file's tests pass, each moved test still catches its bug, and the author's existing tests were only added to, never changed or removed. Files are merged side by side in the lanes; then the whole suite runs once with everything in it, and a merged file that breaks it is taken out.
- Merge check fails: Tirion gets the reason and tries again, up to 3 tries. Tests still failing are **not pushed**. They stay in the database and show on the dashboard as "accepted but couldn't be merged", with a "Create PR" button.
- Workbench files are deleted and never pushed.
- **One commit per branch:** one for main's new branch, one per PR.

## 3.7 SonarQube

See [ADR-0007](adr/0007-sonarqube-per-service-and-final.md).

1. **During the run:** when 6 files have finished new tests, SonarQube analyses their workbench files together. The rest are checked at wrap-up.
2. Issues are matched to tests by line. Only the flagged tests go back to Tirion, with SonarQube's reasons.
3. Fixed tests go through Judge checks 1–7 again, then SonarQube again. Up to 3 tries.
4. A test still failing after 3 tries is dropped, with the reason in the report. The rest are kept.
5. **Final check:** after the merge, one more analysis of the merged test files before the commit. Tests it still flags are left out of the commit and shown as unmerged. The project's quality gate is read too, and main's PR says whether it passes.
6. **On PRs:** SonarQube judges all new code in a PR, including the author's. Only issues on lines Saboteur wrote count.

## 3.8 After the run

- Main: `last_scanned_main_sha` advances only when the main target completes, so an interrupted run skips nothing.
- Parked jobs, possibly uncatchable bugs and unmerged tests stay on the dashboard. They are not retried automatically.
