# ADR-0014: The AI plants realistic bugs

**Status:** Accepted
**Date:** 2026-12-23
**Decided by:** Sayyam

## Context

[ADR-0013](0013-every-file-first.md) planted bugs only at conditions and comparisons, with StrykerJS. Those bugs all look alike, and few of them look like a mistake a developer would make. A test that catches `>` becoming `>=` says little about whether a project's important behaviour is tested.

## Decision

- A Tirion session per file (role **bug planter**, read-only) reads the code and proposes up to 5 bugs: a wrong calculation, a missing step, a wrong order, a wrong field, a forgotten case, a hidden error, lost data. The most harmful comes first.
- For each it says in plain words what goes wrong for the user, with an example input.
- Plain code decides whether a proposal counts. It refuses flipped operators, conditions fixed to true or false, layout changes, large rewrites, code that no longer compiles, and a second bug in the same place.
- Plain code plants each bug and runs the project's own tests. Only missed bugs become jobs. The limits of ADR-0013 stay: 3 per file and pass, 5 per pull request.
- A different session writes the tests. The Judge accepts a test only if it passes on the real code and fails with the bug.
- StrykerJS stays available with `BUG_PLANTER=stryker`.

## Options considered

| Option | Verdict |
|---|---|
| StrykerJS with more kinds of change | More bugs, still mechanical |
| Only conditions and comparisons (ADR-0013) | Cheap and fast, but the bugs all look the same |
| AI proposes, plain code checks (chosen) | Realistic bugs that can be explained, and no trust in the AI's word |

## Consequences

- Easier: reports and pull requests say what each test protects against, in words.
- Harder: one more AI session per file and pass.
- The catch rate is now the share of the AI's bugs that the tests catch. It cannot be compared with a StrykerJS score, and two nights plant different bugs.
