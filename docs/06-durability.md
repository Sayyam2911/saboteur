# 6. Durability

Saboteur runs for hours with nobody watching. It must survive crashes and kills without losing accepted work or repeating finished work.

## 6.1 What is saved, and when

After **every step**, two records are written:

1. **Omega's durable run store** (in Neon): where the run is, so Omega can resume it.
2. **The job journal** (Saboteur's tables): what happened, for the dashboard and report.

Steps include: scan result per service, round plan, job start, each try and its Judge result, test accepted, Bug Analyst write-up, SonarQube result, merge, push, comment.

The same events are appended to a readable log in `runs/<run-id>/run.log`, which is the evidence for the hackathon's unattended-run requirement.

## 6.2 Resuming

When the worker starts, Omega claims any unfinished run and resumes it:

1. Finished jobs are skipped.
2. The interrupted try starts again from its saved record. It doesn't count against the 3-try limit.
3. Each workbench file is **rebuilt from the database** (`tests` with state `workbench`), so any half-written file is replaced.
4. If the run container is gone, a new one is created, the checkout is restored to the target's head, and dependencies are installed again.
5. A scan cut short is not started from scratch: StrykerJS's incremental file (kept with the run's saved state, not only in the container) lets it reuse the mutants it had already finished.
6. Every file the engine planted a mutant in is restored from git before work continues, so a kill during a mutant check can't leave a planted bug behind.
7. A `worker.resumed` event is written. The report's timeline shows it.

Because every try is a fresh AI session (see 03-engine.md, 3.3), nothing depends on restoring an old conversation.

## 6.3 Time limit

- A setting, defaulting to **10 hours** from the run's start (`deadline_at`).
- Shortly before it (assumption: 30 minutes), no new jobs start, and the run goes to **wrap-up**:
  1. Finish or abandon the current try (an abandoned try isn't counted).
  2. SonarQube check for any service not yet checked.
  3. Merge, final SonarQube check, one commit, push, PR or PR comment.
  4. Report marked **partial**.
- Work not reached is picked up first the next night.
- If a run is still going when the next nightly start is due, the new run waits.
- If all work finishes early, the run stops and writes the report. No padding.

## 6.4 The kill test

For the demo, the **worker container** is killed in the middle of a job (`docker kill`). Compose restarts it, Omega resumes, and the dashboard and log show the same job carrying on with nothing lost or repeated.

Because the database is on Neon, a hard reset of the whole VM would also be survivable, but the demo uses the worker kill.

## 6.5 Failure handling

| Failure | Handling |
|---|---|
| Worker crash or kill | Compose restarts it; resume as above |
| AI model API error or timeout | Retry with backoff; not counted as a try |
| SonarQube unavailable | Retry later in the run; if still down at wrap-up, push without it and say so in the report |
| GitHub API error on push or comment | Retry with backoff; if it still fails, keep the commit locally in the database record and offer "Retry push" on the dashboard |
| Baseline tests fail | Skip that target; report it |
| Run container out of memory | Restart the container, count nothing, note it in the log; if it repeats for one job, park that job |
| Neon unreachable | Worker pauses and retries; nothing proceeds without saving |
