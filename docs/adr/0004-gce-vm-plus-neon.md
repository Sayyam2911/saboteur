# ADR-0004: One Compute Engine VM plus PostgreSQL on Neon

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

Runs must happen on a machine that stays on all night and can start sandboxed containers. Sayyam has used Google Cloud before. The laptop has about 8 GB of memory, which is tight. The database must survive a killed machine, which is the core of the kill test. Omega's durable run store can use PostgreSQL.

## Decision

- One Google Cloud **Compute Engine VM** running Docker Compose: `web`, `worker`, and one sealed run container per target.
- **PostgreSQL on Neon** for app data, the job journal and Omega's durable store.

## Options considered

### Option A: Everything on one VM, including PostgreSQL
**Pros:** one machine; no external service. **Cons:** the database shares resources with runs; a VM failure takes the database down too; backups are on us.

### Option B: One VM plus Neon (chosen)
**Pros:** the database survives anything that happens to the VM; managed backups; free at this size; only a connection string to wire. **Cons:** one external dependency; slight network latency per query.

### Option C: Full split: Cloud Run website, Cloud SQL or Neon, VM runner
**Pros:** closest to a production product. **Cons:** image registry, deploy pipeline and website-to-runner wiring; more to break without improving the demo.

### Option D: Sayyam's laptop
**Pros:** free. **Cons:** must stay on all night; about 8 GB of memory; site not reachable by others.

## Consequences

- Easier: the kill test, backups, local development with the same Compose file.
- Harder: Neon outages stop the worker (it pauses and retries).
- Revisit: Option C if traffic grows.
