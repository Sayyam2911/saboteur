# Saboteur

Saboteur is a web app that finds the gaps in a project's tests and closes them overnight.

Every night it plants small bugs in a repository's code (mutation testing with StrykerJS), finds the ones the existing tests miss, and has an AI agent (Tirion) write a test for each. Plain code (the Judge) accepts a test only if it passes on the real code and fails when the bug is planted. In the morning you get one pull request with the new tests, stronger tests pushed into your open PRs, notes on any real bugs it found, and a visual report on the dashboard.

Built for the WeMakeDevs **Night Shift** hackathon.

> Status: design complete, build not started. See [docs](docs/README.md).

## Stack

| Piece | Role |
|---|---|
| [Omega](https://github.com/future-agi/omega) | Orchestration: runs the night's steps and resumes after a crash |
| Tirion | The only AI agent: writes tests, analyses possible bugs, reviews PRs, writes report captions |
| StrykerJS | Mutation testing: plants the bugs |
| SonarQube Cloud | Quality gate for the new tests |
| Next.js | Website and backend (dashboard, GitHub sign-in) |
| Node worker | Runs the nightly work |
| PostgreSQL on Neon | All app data, the job journal, and Omega's saved progress |
| Google Cloud Compute Engine | One VM running the website, worker and sandboxed run containers |

## Documentation

Start with [docs/README.md](docs/README.md).
