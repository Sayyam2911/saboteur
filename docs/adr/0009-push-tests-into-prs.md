# ADR-0009: Push tests straight into PRs; comment only on proven bugs

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

The aim is full automation. Tests don't change application code, so adding them to a PR is low risk. PR authors don't want noise, and PRs often carry business decisions an AI can't see.

## Decision

- Saboteur **pushes one commit of tests straight into each open PR** branch (same repository only).
- It keeps **one summary comment per PR**, edited each night.
- Real bugs are **only noted**, never fixed.
- The PR reviewer (a Tirion session) reports **only proven problems**: Tirion writes a test that fails on the current code, the Judge confirms it, and the Bug Analyst explains it. No unproven suspicions, no style comments.

## Options considered

| Option | Automation | Noise |
|---|---|---|
| A: Open a small PR into the PR's branch | Author must merge | Low |
| B: Post tests in a comment | Author must copy | Medium |
| C: Push straight into the PR (chosen) | Full | Low |

| Comment style | Verdict |
|---|---|
| Inline line comments | Rejected: noisy |
| One summary comment, edited nightly (chosen) | Readable, no duplicates |

| What earns a comment | Verdict |
|---|---|
| Proven and suspected | Rejected: jargon and false alarms |
| Proven only (chosen) | Every claim comes with a runnable test |

## Consequences

- Easier: authors get stronger tests without doing anything.
- Harder: pushing to branches others are working on can cause conflicts; Saboteur pulls before pushing and reports a conflict as unmerged.
- PRs from other forks can't be pushed to and are skipped.
