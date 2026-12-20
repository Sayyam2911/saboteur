# ADR-0005: The Judge is plain code; three tries, then park

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

An AI agent writes the tests. Something must decide whether each test is kept, and that something must not be persuadable. Some bugs can't be caught by any test, and sometimes a sensible test fails because the real code is wrong.

## Decision

The Judge is deterministic code. Per test, cheapest first: only the workbench file changed; the file parses and type-checks; only allowed imports; no reading source as text; not a near-copy of another test; passes 3 times on the real code (and earlier workbench tests still pass); the new test on its own fails with the planted bug. Each failed check returns a fixed reason code with a matching retry instruction. Three counted tries per job, each with the full record of the last and a different angle (03-engine.md 3.3). Then the job is parked with the last reason code.

*Updated 2026-12-20 after comparing with prior research (LLMutantKiller, TestGen-LLM): added the parse, import and duplicate checks, per-test kill credit, and reason codes.*

Special cases: "uncatchable" needs a second agreeing fresh try; "possible real bug" goes to the Bug Analyst; outside failures and interrupted tries don't count.

## Options considered

### Option A: Plain-code Judge (chosen)
**Pros:** can't be talked into a bad test; repeatable; cheap. **Cons:** can only check what code can check.

### Option B: AI reviewer as judge
**Pros:** could judge test quality more broadly. **Cons:** can be persuaded; non-deterministic; costs more.

## Consequences

- Easier: trusting accepted tests; explaining rejections.
- Harder: catching low-quality but valid tests, which SonarQube (ADR-0007) covers.
- Revisit: the number of tries once job timing and success rates are measured.
