# ADR-0011: Tirion does all AI work; Omega orchestrates

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

Saboteur needs AI for several jobs: writing tests, explaining possible real bugs, reviewing PRs, merging tests into real test files, and writing report captions. Each could be a separate agent built on Omega with its own model calls, or every one could go through Tirion.

## Decision

**Tirion is the only AI agent.** Every piece of AI work is a fresh Tirion session (using the Muse Ember 1.1 model) with role-specific instructions and file permissions: test writer, Bug Analyst, PR reviewer, merger and reporter. **Omega orchestrates**: it decides what runs next, starts the Tirion sessions, saves progress and resumes after a crash. Omega does not call AI models itself.

## Options considered

### Option A: Separate Omega agents for analysis, review and reporting
**Pros:** each agent could use its own model and tools. **Cons:** two AI stacks to configure, prompt and debug.

### Option B: Tirion for everything (chosen)
**Pros:** one agent, one model setup, one way of passing context and permissions; matches the hackathon's emphasis on Tirion. **Cons:** read-only roles (analyst, reviewer, reporter) must be enforced by the permissions Omega gives each session, not by a different agent.

## Consequences

- Easier: one integration to build and test; consistent behaviour across roles.
- Harder: the role instructions and per-role file permissions must be precise.
- Open: the exact way an Omega step starts and reads a Tirion session (open question 2).

Update (2026-12-23): the model is now Gemini 3.8 Flash on Google's Agent Platform, set with `TIRION_MODEL`. The rest of this decision stands.
