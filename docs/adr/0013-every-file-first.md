# ADR-0013: Every file first, important bugs only

**Status:** Accepted
**Date:** 2026-12-23
**Decided by:** Sayyam

## Context

The first real run planted every possible bug in half of one ChartDB file (288 lines) and found 72 missed ones. The AI worked 10 of them in 30 minutes, one session each. At that pace a whole night covers about 1% of the project and never reaches its pull requests.

## Decision

- Plant bugs only where the code decides something, at most 8 places per file and pass.
- Give the AI at most 3 missed bugs per file and pass, and 5 per pull request.
- Visit every file once before going deeper into any.
- One Tirion session per file, for all its bugs; at most two.
- Work several files at once, each in its own checkout and container.
- Pull requests before main.

This replaces the scan order, the job queues and the three tries of [ADR-0012](0012-mutant-selection-and-planting.md). Its noise filter, text-patch planting and remembered verdicts stay.

## Options considered

| Option | Verdict |
|---|---|
| Finish each file before the next | Thorough in a few places, silent about the rest |
| A smaller project | Hides the problem instead of solving it |
| Every file first, few bugs each (chosen) | The whole project gets its biggest gaps closed in one night |

## Consequences

- Easier: a night says something about every file that has logic, and about every pull request.
- Harder: the catch rate is a sample of each file's decisions, not of every possible bug, and the report must not claim more.
- More containers at once: the machine needs memory for the lanes.
