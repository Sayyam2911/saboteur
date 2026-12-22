# 1. Overview and requirements

## The problem

Code coverage says how much code the tests *run*, not how much they *check*. A test can call `refund(600)` and never look at the result, and coverage still counts that line as covered. Mutation testing exposes this: change `amount > paid` to `amount >= paid`, run the tests, and if they all still pass, the tests missed a bug.

Finding these gaps is mechanical. Closing them takes a person writing a test for each one, which nobody has time for. Saboteur does that part overnight.

## What Saboteur does

1. You sign in with GitHub and pick one public repository.
2. Every night, Saboteur:
   - plants bugs in the main branch (the whole branch on the first night, only new or changed lines after that), writes a test for each bug the existing tests miss, and opens **one PR** with those tests, ready for review;
   - does the same for every **open PR**, limited to the lines that PR changed, and pushes the tests **straight into the PR** with one summary comment;
   - runs a **PR reviewer** on each open PR and reports only problems it can prove with a failing test;
   - flags **possible real bugs** in your code, with reasoning from a Bug Analyst, and never changes your code.
3. In the morning, the dashboard shows a visual report of the night.

## Goals

- Raise the share of planted bugs the tests catch, with tests a human would accept.
- Run unattended for hours and survive crashes without losing or repeating work.
- Never change application code. Saboteur only adds tests and comments.
- Make the morning report the star: visual, short, every detail one click away.

## Non-goals

- Private repositories.
- More than one user or more than one repository.
- Fixing bugs. Saboteur reports them.
- Re-checking old code when someone deletes or weakens tests on main.
- Retrying leftover work (parked jobs, unmerged tests) on later nights automatically. It stays on the dashboard until you act.
- Spending caps on AI usage.

## Requirements

### Functional

| ID | Requirement |
|---|---|
| F1 | Sign in with GitHub (OAuth) and list the user's public repositories |
| F2 | Monitor one chosen repository, with editable settings |
| F3 | Nightly run at a set time: main first, then open PRs |
| F4 | First run scans all of main; later runs only lines added or changed since the last completed run |
| F5 | PR runs only mutate the lines the PR changed; PRs with no new commits since the last run are skipped |
| F6 | One test per missed bug, checked by the Judge, up to 3 tries |
| F7 | Accepted tests are merged into the real test files at the end of the run in one commit per branch |
| F8 | Main gets a new PR, ready for review; open PRs get a pushed commit and one summary comment, edited each night |
| F9 | Possible real bugs are explained by the Bug Analyst and shown in the report and PR comment |
| F10 | The PR reviewer comments only on problems proven by a failing test |
| F11 | A visual morning report on the dashboard, and a short version in the main PR description |
| F12 | Dashboard actions: run now, stop run, drop a test, create a PR from unmerged tests, mark a bug as fine |

### Non-functional

| ID | Requirement |
|---|---|
| N1 | Resume after a crash or kill without losing accepted work or repeating finished jobs |
| N2 | Hard time limit per run, a setting defaulting to 10 hours; wrap up cleanly when it is reached |
| N3 | Run other people's code only inside a sealed container, with no access to secrets |
| N4 | The website stays responsive while a run is using the machine |
| N5 | A readable run log in `runs/` for the hackathon's unattended-run evidence |

## Constraints

- **Hackathon rules:** Saboteur itself must be built with Tirion, and its agents must run on Omega. The repository is public. A log of a 6-hour unattended run is required, and a demo of 3 minutes or less that includes pulling the plug.
- **Deadline:** 23 December 2026, 11:59 PM IST.
- **Team:** one person.
- **Target projects:** TypeScript, Git, Jest or Vitest.
- **AI:** Tirion does all AI work (tests, bug analysis, PR review, report captions), using the Gemini 3.8 Flash model. Omega orchestrates.

## Glossary

| Term | Meaning |
|---|---|
| Mutant / planted bug | A realistic mistake made on purpose in a copy of the code, such as forgetting to add the shipping cost |
| Caught / killed | At least one test fails when the bug is planted. Good. |
| Missed / survived | Every test still passes with the bug planted. A gap. |
| Service | One source file holding one area's logic, such as `refunds.service.ts`. Also used for the other categories, controllers and helpers. |
| Category | A group of files matched by a pattern: services, then controllers, then helpers |
| Job | Writing one test that catches one missed bug |
| Round | One job for every service that still has missed bugs |
| Try | One attempt by Tirion at a job. Three per job. |
| Parked | A job set aside after three failed tries, with the reason saved |
| Workbench file | `<service>.saboteur.spec.ts` or `.saboteur.test.ts`, where tests are written and checked. Never pushed. |
| Target | What a run works on: main, or one open PR |
| Run | One night's work on the repository |
| Job journal | The detailed record of every job, try and result, in the database |
