# Architecture decision records

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-web-app-not-cli.md) | Saboteur is a web app, not a terminal tool | Accepted |
| [0002](0002-github-oauth-sign-in.md) | Plain GitHub OAuth, acting as the user | Accepted |
| [0003](0003-nextjs-plus-worker-via-database.md) | Next.js plus a separate worker, talking through the database | Accepted |
| [0004](0004-gce-vm-plus-neon.md) | One Compute Engine VM plus PostgreSQL on Neon | Accepted |
| [0005](0005-judge-is-plain-code.md) | The Judge is plain code; three tries, then park | Accepted |
| [0006](0006-workbench-file-and-end-of-run-merge.md) | Workbench file per service, merged once at the end in one commit | Accepted |
| [0007](0007-sonarqube-per-service-and-final.md) | SonarQube once per service plus a final check | Accepted |
| [0008](0008-nightly-incremental-runs.md) | Nightly runs, incremental on main, changed lines only on PRs | Accepted |
| [0009](0009-push-tests-into-prs.md) | Push tests straight into PRs; comment only on proven bugs | Accepted |
| [0010](0010-tirion-sees-source-behaviour-only-tests.md) | Tirion sees the source; the Judge enforces behaviour-only tests | Accepted |
| [0011](0011-tirion-does-all-ai-work.md) | Tirion does all AI work; Omega orchestrates | Accepted |
| [0012](0012-mutant-selection-and-planting.md) | Filter and rank mutants; plant single mutants without StrykerJS | Accepted |
| [0013](0013-every-file-first.md) | Every file first, important bugs only | Accepted |
| [0014](0014-ai-plants-realistic-bugs.md) | The AI plants realistic bugs; plain code checks them | Accepted |

All accepted by Sayyam, December 2026.
