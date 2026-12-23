# 8. GitHub integration

See [ADR-0002](adr/0002-github-oauth-sign-in.md).

## Sign-in and permissions

- Plain GitHub OAuth through Auth.js. Saboteur acts as the signed-in user.
- Scope: `public_repo`, which covers reading public repositories and pushing, opening PRs and commenting on them. `read:user` for the profile.
- The token is stored encrypted in `users.access_token`. Only the worker decrypts it, outside the run containers.
- A token of a new OAuth App ends after eight hours. The refresh token is stored with it, and the worker renews the pair shortly before it ends, or when GitHub answers 401.

## Reading

- List the user's public repositories for the picker.
- Clone main and PR heads over HTTPS, read-only, inside the run container. Public repositories need no token for this.
- List open PRs and their changed lines through the API.

## Writing

| What | How |
|---|---|
| Main's new tests | Push a branch `saboteur/<yyyy-mm-dd>` and open a PR to the default branch, **ready for review**, with the compact report as its description |
| PR tests | Push one commit to the PR's head branch (same repository only) |
| PR summary comment | One issue comment per PR, created once and edited each night |
| Unmerged tests | On request from the dashboard, a branch and a PR containing them |

## Commit identity

- **Author:** `Saboteur <SAYYAM_NOREPLY_EMAIL>`, Sayyam's GitHub noreply address, so no personal email appears in a public repository.
- Pushed with Sayyam's token, so GitHub shows the push as his account.
- Message: `test: strengthen <n> services (<m> new tests) [saboteur]` for main; `test: add <m> tests for this PR [saboteur]` for PRs. The body lists each test and the bug it catches.

## Demo setup

- The demo repository is Sayyam's own fork of an open-source TypeScript project.
- A fork doesn't bring the original project's open PRs with it. Sayyam syncs selected upstream PRs into the fork with his own script, **outside the app**. Saboteur then sees them as normal open PRs.

## Rate limits

An authenticated user gets 5,000 REST requests an hour, far more than one repository needs. The worker still backs off on `403` or `429` responses and honours `Retry-After`.
