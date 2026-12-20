# ADR-0003: Next.js plus a separate worker, talking through the database

**Status:** Accepted
**Date:** 2026-12-20
**Deciders:** Sayyam

## Context

The website must stay responsive while a run uses heavy CPU and memory for up to 10 hours, and a run must survive crashes. Omega, StrykerJS and the target projects are all TypeScript on Node.

## Decision

One TypeScript monorepo with two apps:
- `apps/web`: Next.js for pages **and** backend (API routes, server actions, Auth.js).
- `apps/worker`: a separate Node process running the scheduler, Omega and the engine.

They never call each other. The worker writes progress to PostgreSQL; the web reads it. The web writes commands to a `commands` table; the worker picks them up with `LISTEN/NOTIFY` plus polling. The worker writes a heartbeat. Shared code is in `packages/db` and `packages/shared`.

## Options considered

### Option A: Next.js + worker (chosen)
**Pros:** one framework for the website; one language throughout; the worker can crash or restart without touching the site. **Cons:** live updates go through the database rather than a direct channel.

### Option B: React (Vite) + Express/Fastify API + worker
**Pros:** clear front/back split. **Cons:** three pieces to build and wire instead of two.

### Option C: Run jobs inside Next.js
**Pros:** one process. **Cons:** a long run would slow or crash the site; serverless-style request limits don't fit 10-hour work.

## Consequences

- Easier: deploying the website without interrupting a night; resuming the worker.
- Harder: live view latency is a few seconds unless streaming is added.
- Revisit: a proper queue if more workers are added.
