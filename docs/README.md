# Saboteur design documents

Read in this order:

| # | Document | What it covers |
|---|---|---|
| 1 | [Overview and requirements](01-overview.md) | The problem, goals, non-goals, requirements, constraints, glossary |
| 2 | [System architecture](02-architecture.md) | Components, how they talk, deployment, a night from start to finish |
| 3 | [The engine](03-engine.md) | Scanning, rounds, jobs, Tirion, the Judge, merging, SonarQube |
| 4 | [Pull request runs](04-pr-runs.md) | Testing open PRs, the PR reviewer agent, PR comments |
| 5 | [Data model](05-data-model.md) | PostgreSQL tables, including the job journal |
| 6 | [Durability](06-durability.md) | Saved progress, resuming, the time limit, the kill test |
| 7 | [Report and dashboard](07-report-and-dashboard.md) | The morning report, dashboard pages, settings, commands |
| 8 | [GitHub integration](08-github.md) | Sign-in, permissions, commits, PRs and comments |
| 9 | [Open questions](09-open-questions.md) | What we still need to find out or decide |

Decision records live in [adr/](adr/README.md).

Report mockup with sample data: https://claude.ai/artifact/YMBS8BLrhvvmdZTaTriMD7

## How these were made

Every decision here was agreed between Sayyam and Claude in a design discussion in December 2026. Where a document says "assumption", the point was not discussed and should be confirmed before building.
