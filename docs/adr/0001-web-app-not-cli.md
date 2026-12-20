# ADR-0001: Saboteur is a web app, not a terminal tool

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

Saboteur was first designed as an overnight terminal agent that leaves a PR and a report. Sayyam wants it to be a product people can use: add a repository, have it work every night on main and on open PRs, and see the results on a dashboard. The report should be the highlight, and a terminal can't present it well.

## Decision

Build Saboteur as a web app: GitHub sign-in, one monitored repository, nightly runs on main and open PRs, and a visual dashboard with the morning report. Scope is one user and one public repository.

## Options considered

### Option A: Terminal tool
| Dimension | Assessment |
|---|---|
| Complexity | Low |
| Cost | Free, runs on a laptop |
| Demo value | Low: text report, no live view |

**Pros:** least to build. **Cons:** the laptop must stay on; the report is text; no PR workflow beyond one PR.

### Option B: Web app (chosen)
| Dimension | Assessment |
|---|---|
| Complexity | Medium to high |
| Cost | A small VM and free Neon tier |
| Demo value | High: live view, visual report, PR comments |

**Pros:** always on; visual report; works on open PRs. **Cons:** more to build: sign-in, website, hosting, sandboxing.

## Consequences

- Easier: showing the work, a live demo, multi-night history.
- Harder: hosting, security of running others' code, more components.
- Revisit: multiple users and repositories (see 02-architecture.md).
