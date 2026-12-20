# 7. Report and dashboard

**The report is the star of the show.** It is a visual summary, not a wall of text: one screen telling the night's story, with every detail one click away.

Mockup with sample data: https://claude.ai/artifact/YMBS8BLrhvvmdZTaTriMD7 (a starting point; visual polish and more card-like structure come when the site is designed).

## 7.1 The morning report

Top to bottom:

| Section | What it shows |
|---|---|
| **Header** | Repository, night, run status (complete or partial) and duration; a "Needs attention · N" badge |
| **Headline** | One big before/after figure: "Your tests now catch 87% of bugs, up from 62%", as a ring. Three tiles: tests added (main · PRs), real bugs found, PRs strengthened |
| **Possible real bugs** | One card per proven bug, led by one yes/no question about intent, for example "Should `refund(600)` on a 500 payment be rejected?". Below it: file and line, confidence, source (main or PR). "Why?" opens the Bug Analyst's reasoning, the suggested fix and the proving test. Answering "Yes, that's intended" is the same as "Mark as fine" |
| **Service map** | A tile per service, sized by amount of code and coloured by catch rate. Before/after toggle. Clicking a tile lists its new tests and the bug each catches. Link to the main PR |
| **Open PRs** | A chip per PR with badges such as "+4 tests", "1 real bug", "No code changes", linking to the PR |
| **Patterns** | At most three cards, one sentence each, such as "6 of 8 services had boundary checks no test noticed" |
| **The night** | A timeline bar from start to finish: scan, main, PRs, wrap-up, with a marker where the worker was killed and resumed |
| **Needs attention** (opens from the badge) | Parked jobs with their reason code, possibly uncatchable bugs, tests accepted but not merged, each with its action button |
| **Skipped** (collapsed) | Counts of mutants skipped as noise (logging, timeouts, messages), as a second mutant on the same line, or because of a remembered verdict, so the headline percentage is honest about what was left out |

**Colour:** orange for poorly tested, blue for well tested, so it reads for colour-blind viewers. Every colour also has a number or label beside it.

**Who writes what:** every number and chart comes straight from the database. The **Reporter**, a Tirion session in the reporter role, only writes the short captions and picks the three patterns from the job journal, with a hard limit of one sentence each.

**Main PR description:** a compact version of the headline and tiles, plus a link to the full report.

## 7.2 Dashboard pages

| Page | Content |
|---|---|
| Sign in | "Sign in with GitHub" |
| Choose repository | The user's public repositories; pick one to monitor |
| Home | Latest report, or the live view if a run is going |
| Live run | Current target, service and job; the planted bug as a diff; Tirion's try; Judge checks ticking off; the event stream; worker heartbeat |
| Past runs | List of runs; each opens its report |
| Settings | See 7.3 |

## 7.3 Settings

One page for the one repository. Saboteur fills what it can detect.

| Setting | Default |
|---|---|
| Category patterns, in order | services `src/**/*.service.ts`, controllers `src/**/*.controller.ts`, helpers `src/**/{helpers,utils}/**/*.ts` |
| Test command | From `package.json` `scripts.test` |
| Nightly start time | 1:00 AM IST |
| Time limit | 10 hours |
| SonarQube project | Connected once by the user |

## 7.4 Actions

Each action writes a row to `commands`; the worker carries it out.

| Action | Where | What the worker does |
|---|---|---|
| Run now | Home | Starts a run if none is going |
| Stop run | Live run | Goes to wrap-up straight away |
| Drop this test | Service tile, PR | Asks Tirion to remove one test from the real test file, commits and pushes |
| Create PR | Needs attention | Opens a PR with tests that were accepted but couldn't be merged, for manual fixing |
| Mark as fine | Real bug card, possibly uncatchable item | Dismisses it from future reports |
| Retry push | Needs attention | Retries a push that failed |
