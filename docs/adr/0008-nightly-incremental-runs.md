# ADR-0008: Nightly runs, incremental on main, changed lines only on PRs

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

Mutation testing a whole codebase is slow. Repeating it every night on unchanged code wastes hours. PR authors push often, and running on every push would exhaust resources.

## Decision

- **Schedule:** one run per night at a set time (default 1:00 AM IST), main first, then open PRs. No runs per push. One run at a time; a late run makes the next wait.
- **Main:** the first run scans everything. Later runs plant bugs only in lines added or changed since `last_scanned_main_sha`, which advances only when a main target completes. No new commits: main is skipped.
- **PRs:** plant bugs only in the lines the PR changed. Skip PRs with no new commits since the last run. If new commits arrived, rerun and recheck Saboteur's earlier tests in that PR.
- **Time limit:** 10 hours by default (a setting), with a clean wrap-up; the rest continues the next night.
- **Not covered:** tests deleted or weakened on main without code changes. Accepted as a known gap.

## Options considered

- **Full scan every night:** simple but slow and repetitive.
- **On every PR push:** fast feedback but resource-hungry.
- **Nightly + incremental (chosen):** bounded cost; the first night does the heavy lifting.

## Consequences

- Easier: short later nights; predictable load.
- Harder: coverage lost by test deletions on main goes unnoticed.
- Revisit: a periodic full rescan (for example, weekly) if that gap matters.
