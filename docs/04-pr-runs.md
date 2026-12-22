# 4. Pull request runs

Open PRs are worked on every night before main. See [ADR-0008](adr/0008-nightly-incremental-runs.md) and [ADR-0009](adr/0009-push-tests-into-prs.md).

## 4.1 Which PRs

- All open PRs in the monitored repository whose head branch is in the same repository. PRs from other forks can't be pushed to and are skipped with a note.
- A PR with no new commits since its last Saboteur run is skipped.
- A PR with no code changes in the categories' patterns (for example, docs only) is listed as "no code changes".
- Order: oldest PR first. (Assumption.)

## 4.2 What happens for one PR

1. Check out the PR head in a fresh run container.
2. Baseline: run the existing tests. If they fail, skip the PR and say so in its comment and the report.
3. Plant bugs **only in the lines the PR changed**.
4. Rounds and jobs exactly as on main ([03-engine.md](03-engine.md)).
5. SonarQube per service, counting only issues on Saboteur's lines.
6. Merge into the PR's real test files, final SonarQube check, **one commit pushed to the PR branch**, authored as Saboteur.
7. PR reviewer (4.3).
8. Create or edit the **one summary comment** (4.4).

## 4.3 PR reviewer

A Tirion session in the PR reviewer role, started by Omega, that looks for logic mistakes in the PR as a whole.

- **Reads:** the PR's diff, title and description; surrounding code as needed (read-only); that night's missed bugs in the changed lines, which often point at logic nobody checked.
- **When it suspects a problem:** Tirion writes a test showing it, and the Judge confirms the test **fails on the current code**. Only then is it a proven problem, and it goes to the Bug Analyst for the reasoning.
- **Stays quiet** about unproven suspicions, style, naming and formatting. PRs often carry business decisions the agent can't see.

## 4.4 The summary comment

One comment per PR, created on the first run and **edited** on later runs, never duplicated. It contains:

- What Saboteur added: how many tests, for which bugs, in which commit.
- Proven real bugs: one line each, the Bug Analyst's reasoning in a collapsible section, and the proving test.
- Anything skipped, such as failing baseline tests.
- A link to the full report on the dashboard.

## 4.5 When the PR changes again

If the author pushes new commits after Saboteur ran, the next night:

- runs on the new changed lines;
- re-runs Saboteur's earlier tests in that PR. Any that now fail are rechecked through the Judge: fixed by Tirion if the test is out of date, or reported as a possible real bug if the code looks wrong.
