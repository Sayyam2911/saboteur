# 3. The engine

The engine is the part of the worker that turns "missed bugs" into "accepted tests". It works the same on main and on PRs. Only the set of lines it plants bugs in differs.

## 3.1 Scanning

1. **Baseline:** install dependencies and run the existing tests. If any fail, stop the target and say so in the report. New tests can't be judged against a broken starting point.
2. **Which lines:** main on its first run: every line. Main later: lines added or changed since `last_scanned_main_sha`. A PR: lines the PR changed against its base.
3. **Categories, in order:** services, then controllers, then helpers. Each is a file pattern in settings. Defaults: `src/**/*.service.ts`, `src/**/*.controller.ts`, `src/**/{helpers,utils}/**/*.ts`.
4. **Scan:** StrykerJS runs per file, limited to the chosen lines. Results are saved per mutant.
5. **What becomes a job:** both kinds of miss StrykerJS reports: *survived* (tests ran the code but didn't notice) and *no coverage* (no test ran the code).
6. **Priority inside a service:** logic mutants first (conditions, comparisons, arithmetic, boolean logic, return values), then the rest. String literal changes, such as log messages, go last.

A category is fully scanned before its rounds start. The next category is scanned when the previous one has no jobs left.

## 3.2 Rounds and jobs

- **A job** = one missed bug → one new test.
- **A round** = one job for every service in the category that still has jobs, highest priority bug first.
- Rounds repeat until no jobs are left. There are no fixed numbers: a service with 8 missed bugs takes part in 8 rounds, one with 3 in 3.
- **Before each job:** re-run that one mutant against the current workbench tests. If an earlier new test already catches it, mark the job `already_covered` and skip it without calling Tirion.
- Jobs run one at a time.

Example: refunds 8 missed, orders 14, users 3 → 14 rounds, up to 25 jobs.

## 3.3 What Tirion gets

See [ADR-0010](adr/0010-tirion-sees-source-behaviour-only-tests.md).

**Starting pack:**
- the service file
- its existing test file(s)
- the files the service directly imports
- the planted bug: file, line, the line before and after
- the test command
- the workbench file as it is now (earlier accepted tests)
- on a retry: the full record of the previous try (its test, which Judge check failed, the real error output, trimmed of repeated or very long log text)

**Access:** read any file in the checkout. Write **only** the service's workbench file, `<name>.saboteur.test.ts`, next to the existing tests. Run the test command itself, to fix simple mistakes before handing over.

**Instructions it always gets:**
- Write one test that passes on the real code and fails with the planted bug.
- Test behaviour: call the code and check what it returns or does. Never read source files as text.
- Don't change or remove earlier tests in the workbench file.
- If you believe no test can notice this bug, say `UNCATCHABLE` with a reason.
- If a sensible test fails on the real code because the code looks wrong, say `POSSIBLE_REAL_BUG` with a reason.

Every try is a **fresh session**. Nothing depends on an earlier conversation, which is what makes resuming safe.

## 3.4 The Judge

Plain code, not AI. It runs the quickest checks first and stops at the first failure. See [ADR-0005](adr/0005-judge-is-plain-code.md).

| # | Check | How |
|---|---|---|
| 1 | Only the workbench file changed, and earlier tests in it are intact | `git diff` against the last accepted state |
| 2 | The test doesn't read source code as text | Static scan of the new test: no `fs` reads of `src/`, no `Function.prototype.toString`, no `require.resolve` tricks on source |
| 3 | Passes on the real code, 3 times in a row | Run the workbench file 3 times |
| 4 | Fails with the planted bug | Re-plant that one mutant and run the workbench file |

SonarQube is not a per-test check. It runs once per service (3.7).

**Outcomes:**

| What happened | Result |
|---|---|
| All checks pass | Test **accepted**: kept in the workbench and saved to the database straight away |
| A check fails | Next try, with the failure record. After **3 tries**: job **parked** with the reason |
| Tirion says `UNCATCHABLE` | A second fresh try must agree. If it does: **possibly uncatchable**, shown for the user to check |
| Tirion says `POSSIBLE_REAL_BUG` | Goes to the **Bug Analyst** (3.5) |
| Something outside failed (network, AI service, SonarQube, GitHub) | Doesn't count as a try. Wait and retry that step. |
| Run interrupted mid-try | Doesn't count as a try. The try starts again on resume. |

## 3.5 Bug Analyst

A Tirion session in the Bug Analyst role, started by Omega, that runs only when a job is flagged `POSSIBLE_REAL_BUG`.

- **Gets:** the service code, Tirion's test, the real error output. Can read any file. Can't change anything.
- **Writes:** what the code does now and what the test expects, why it thinks the code is wrong with specific lines, a confidence (likely bug, unclear, probably a bad test), and a suggested fix in words only.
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
3. Fixed tests go through Judge checks 1–4 again, then SonarQube again. Up to 3 tries.
4. A test still failing after 3 tries is dropped, with the reason in the report. The rest are kept.
5. **Final check:** after the merge, one more analysis on the finished branch before the commit, using the same fix loop. Tests that still fail are left out of the commit and shown as unmerged.
6. **On PRs:** SonarQube judges all new code in a PR, including the author's. Only issues on lines Saboteur wrote count.

## 3.8 After the run

- Main: `last_scanned_main_sha` advances only when the main target completes, so an interrupted run skips nothing.
- Parked jobs, possibly uncatchable bugs and unmerged tests stay on the dashboard. They are not retried automatically.
