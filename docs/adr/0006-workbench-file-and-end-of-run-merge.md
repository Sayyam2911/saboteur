# ADR-0006: Workbench file per service, merged once at the end in one commit

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

Writing new tests into existing test files makes it hard to prove no old test was weakened. Writing them into separate files leaves many extra files in the repository that someone must clean up. Many small commits make a noisy history.

## Decision

- Tirion writes into a **workbench file** per service (`<name>.saboteur.spec.ts` or `.saboteur.test.ts`, matching the project's own test naming), where the Judge can check it easily. It is never pushed.
- Each accepted test is also saved to the **database**, which is the source of truth.
- At the end of the target's work, Tirion **merges** the tests into the real test files. A merge check confirms the suite passes, each test still catches its bug, and existing tests were only added to.
- **One commit per branch.**
- If the merge check fails 3 times, those tests are not pushed; the dashboard offers "Create PR" for them.

## Options considered

### Option A: Separate Saboteur test files, pushed
**Pros:** simplest to check. **Cons:** clutters the repository.

### Option B: Edit existing test files directly
**Pros:** natural result. **Cons:** hard to prove nothing was weakened during the night.

### Option C: Workbench, then merge (chosen)
**Pros:** easy checking during the night and a natural result at the end. **Cons:** an extra merge step with its own failure mode.

### Commit timing
Per test, per service or once at the end: **once at the end**, to keep history clean.

## Consequences

- Easier: a clean PR and repository.
- Harder: nothing is pushed until the end, so the database must hold all progress (it does).
- Dropping one test later is a file edit; the dashboard's "Drop this test" asks Tirion to do it.
