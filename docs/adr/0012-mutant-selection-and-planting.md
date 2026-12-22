# ADR-0012: Filter and rank mutants, and plant single mutants without StrykerJS

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

StrykerJS reports every missed mutant, including many no developer would write a test for (log messages, timeouts). Google's mutation testing found that showing too many low-value mutants kills adoption, and that comparison, logic and removed-block mutants are the most useful, arithmetic and increment ones the least. Mutants with no coverage need a whole new test, which is a different and slower job than sharpening an existing one.

The engine also needs to check one mutant at a time (the "already covered" check and the Judge's kill check). StrykerJS has no cheap way to do that; every call pays for its own start-up and dry run.

## Decision

- **Scan** in small batches with per-test coverage, using only the tests that import the scanned files (changed 2026-12-23; first planned as one scan per category, which took too long on ChartDB).
- **Drop noise:** mutants in logging, metrics, timeouts and message strings, counted in the report as skipped.
- **One mutant per line** becomes a job straight away; the rest wait behind it.
- **Two queues:** survived mutants first; no-coverage mutants after, grouped per function into one job.
- **Rank** comparisons, logic, conditions, removed blocks and return values first; arithmetic, increments and string literals last.
- **Plant a single mutant** by applying StrykerJS's saved location and replacement as a text patch, running only the workbench file or the new test, then restoring the file.
- **Remember** "possibly uncatchable" and "mark as fine" verdicts by a fingerprint of the mutant and its surrounding code.

## Options considered

| Option | Verdict |
|---|---|
| Every missed mutant becomes a job, re-run StrykerJS per check (previous design) | Simple, but slow per job and spends tries on mutants nobody cares about |
| Skip no-coverage mutants entirely | Cheaper, but leaves untested code untouched |
| Filter, rank, two queues, text-patch planting (chosen) | Fewer, more useful jobs and fast checks |

## Consequences

- Easier: shorter jobs, more of the night spent on useful bugs, a report that says what was skipped.
- Harder: the noise rules and the text patch are Saboteur's own code to maintain; the headline percentage must say it excludes noise.
- Revisit: the noise rule list after the first runs on the demo project.
