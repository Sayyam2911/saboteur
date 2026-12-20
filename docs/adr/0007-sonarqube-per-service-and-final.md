# ADR-0007: SonarQube once per service plus a final check

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

SonarQube Cloud is the quality gate. By the time a test reaches it, the Judge has proven it runs and catches its bug, so SonarQube catches quality issues: no real assertion, messy or duplicated code, hard-coded secrets. An analysis may take minutes, and the free plan's limits are unknown.

## Decision

- Run SonarQube **once per service**, on its workbench file, after the service's last job.
- Match issues to tests by line; Tirion fixes only flagged tests, which go through the Judge again; up to 3 tries; then drop the test with the reason.
- Run one **final check** on the finished branch after the merge, before the commit, with the same fix loop.
- On PRs, count only issues on Saboteur's own lines.

## Options considered

| Option | Runs per night | Finding the culprit | Verdict |
|---|---|---|---|
| Per test | One per test | Trivial | Too slow if an analysis takes minutes |
| Per round | One per round | Easy | Extra runs with little benefit |
| Per service + final (chosen) | One per service + 1 | Easy, by line | Fewest runs that still pinpoint tests |
| Once at the end only | 1 | Hard | Untangles the whole night at once |

## Consequences

- Easier: few analyses; fixes target specific tests.
- Harder: a service's quality problems surface only after its last job.
- Revisit: per test, if an analysis proves fast.
