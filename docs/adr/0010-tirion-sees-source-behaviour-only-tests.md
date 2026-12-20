# ADR-0010: Tirion sees the source; the Judge enforces behaviour-only tests

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

A test for a missed bug often needs types, helpers, models or setup that the service imports. With too little context, Tirion can't write a working test. But a test could "catch" a planted bug by reading the source file and looking for `amount > limit`, which says nothing about behaviour. Prior research on mutation-testing agents shows the agent the source and bans source inspection inside the test.

## Decision

- Tirion gets a starting pack (service with the bug's span marked, original vs mutated code, the existing tests that cover the bug, direct imports, allowed imports, the test command, the workbench, and the last try's full record on retries) and **read access to the whole checkout**.
- It may **write only** the service's workbench file.
- The Judge rejects tests that read source as text (check 4 in 03-engine.md).
- Every try is a fresh session with the full record of the previous try, so nothing depends on restoring an old conversation.

## Options considered

- **Service file only, no source reading:** safest, but too little context for many tests.
- **Full read access, behaviour enforced by the Judge (chosen):** enough context; safety comes from write limits and the Judge.
- **Short written summary of the service instead of source:** a middle option; more work and loses detail.

## Consequences

- Easier: higher success rate per job.
- Harder: more AI usage per try (no spending caps, by decision).
- Check 2 must be kept up to date as new tricks appear.
