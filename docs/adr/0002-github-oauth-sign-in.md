# ADR-0002: Plain GitHub OAuth, acting as the user

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

Reading public repositories needs no access, but opening PRs, pushing into PR branches and commenting all need a GitHub identity with write access. The demo runs on Sayyam's own fork, and only one user is in scope.

## Decision

Use plain GitHub OAuth (`public_repo` scope). Saboteur acts as the signed-in user. Commits are authored as "Saboteur" with the user's noreply email and pushed with the user's token.

## Options considered

### Option A: Plain OAuth (chosen)
**Pros:** simplest to set up; works on any public repository the user can write to. **Cons:** broad scope over all the user's public repositories; actions appear as the user.

### Option B: GitHub App
**Pros:** access limited to chosen repositories; comments appear as "Saboteur [bot]". **Cons:** more setup: app registration, installation flow, installation tokens.

### Option C: URL only, with a separate bot account
**Pros:** no user sign-in. **Cons:** can't push into other people's PRs; unrequested PRs on strangers' repositories look like spam.

## Trade-off analysis

For one user on their own fork, Option A gives full automation with the least setup. Commit authorship as "Saboteur" keeps agent work distinguishable without a GitHub App.

## Consequences

- Easier: setup and demo.
- Harder: limiting access per repository.
- Revisit: switch to a GitHub App if Saboteur is offered to other users.
