# 2. System architecture

## Components

```
                    ┌──────────────────────────── Compute Engine VM (Docker Compose) ────────────────────────────┐
                    │                                                                                            │
 Browser ──HTTPS──▶ │  web (Next.js)                         worker (Node)                                       │
                    │  - pages + dashboard                   - scheduler (nightly start)                         │
                    │  - API routes / server actions         - command poller                                    │
                    │  - GitHub OAuth (Auth.js)              - Omega: durable run controller                     │
                    │        │                               - Tirion sessions, one per role                     │
                    │        │                               - Judge (plain code)                                │
                    │        │                               - git + GitHub API (push, PRs, comments)            │
                    │        │                                    │                                              │
                    │        │                                    ├──▶ run container (sealed, one per run)       │
                    │        │                                    │     repo checkout, npm install, StrykerJS,   │
                    │        │                                    │     test runs, Tirion's file edits           │
                    └────────┼────────────────────────────────────┼──────────────────────────────────────────────┘
                             │                                    │
                             ▼                                    ▼
                     ┌───────────────────── Neon PostgreSQL ─────────────────────┐
                     │ app tables · job journal · commands · heartbeats ·        │
                     │ Omega durable run store                                   │
                     └────────────────────────────────────────────────────────────┘

 External: GitHub API · SonarQube Cloud · AI model API (Gemini 3.8 Flash, used only through Tirion)
```

| Component | Responsibility | Does not |
|---|---|---|
| **web** (`apps/web`) | Sign-in, repository picker, settings, dashboard, report, writing commands | Run jobs, call AI models, push to GitHub |
| **worker** (`apps/worker`) | Everything a run does: schedule, scan, rounds, agents, Judge, merge, SonarQube, push, comment, report | Serve pages |
| **run container** | Holds the checked-out repository and runs its install, tests and StrykerJS | Hold secrets, reach the database, push to GitHub |
| **Neon PostgreSQL** | Single source of truth for app data and Omega's saved progress | |
| **Omega** | Orchestrates the night's steps, saves progress, resumes after a crash | Call AI models itself |
| **Tirion** | **All AI work**, as separate sessions per role (see below) | Push, comment, or decide whether a test is kept |

## AI roles: all Tirion

Tirion is the only AI agent. Omega starts a fresh Tirion session for each piece of AI work, with role-specific instructions and permissions. See [ADR-0011](adr/0011-tirion-does-all-ai-work.md).

| Role | When | Can write |
|---|---|---|
| Test writer | Every try of every job | The service's workbench file |
| Bug Analyst | A job flagged `POSSIBLE_REAL_BUG` | Nothing (returns its write-up) |
| PR reviewer | Each open PR, after its tests | Nothing (asks for a proving test from a test-writer session) |
| Merger | End of each target | The real test files |
| Reporter | End of the run | Nothing (returns captions and patterns) |

Shared code lives in `packages/db` (tables and queries) and `packages/shared` (types such as `Job` and `Run`).

## Development and demo aids

- **Offline mode:** a setting that swaps Tirion for a fake that returns canned tests and verdicts from fixture files. The whole night (Omega steps, Judge, merge, push to a test branch, dashboard) can be built and tested before Tirion and its model are proven, and without AI usage.
- **Record and replay:** every Tirion response is saved under a hash of its role, instructions and starting pack (`ai_responses` table). With replay on, a matching request is answered from the table instead of calling the model. Demo rehearsals and repeated test runs then cost nothing and behave the same each time. Replay is off for real nightly runs.

## Repository layout

```
saboteur/
  apps/
    web/        Next.js: pages, sign-in, dashboard, API routes
    worker/     Node: scheduler, Omega, Tirion roles, StrykerJS driver, Judge, git, GitHub
  packages/
    db/         schema, migrations, queries (used by both apps)
    shared/     shared types and constants
  docker/
    runner/     image for run containers (Node, git, StrykerJS)
  docker-compose.yml
  runs/         readable run logs, one folder per run
  docs/
```

## How web and worker talk

They never call each other. **They talk through the database.** See [ADR-0003](adr/0003-nextjs-plus-worker-via-database.md).

- **Worker to web:** the worker writes everything it does to the job journal (`events`, `jobs`, `attempts`, `tests` and so on). The dashboard reads those tables. During a run, the page refreshes every few seconds, or the server streams new events.
- **Web to worker:** buttons write a row to `commands`. The worker picks it up with PostgreSQL `LISTEN/NOTIFY`, and also polls every few seconds as a fallback.
- **Liveness:** the worker writes a heartbeat every 5 seconds. If it stops for 30 seconds, the dashboard shows the worker as down.

## A night, start to finish

```
01:00  scheduler starts a run (or "Run now")
  │
  ├─ 1. Prepare main: fetch, compute changed lines since last_scanned_main_sha (all lines on first run)
  ├─ 2. Baseline: install and run the existing tests. If they fail, stop and report.
  ├─ 3. Scan: one StrykerJS run per category; drop noise; save missed bugs
  ├─ 4. Rounds on main: one job per service per round (see 03-engine.md)
  │      └─ after each service's last job: SonarQube check on its workbench file
  ├─ 5. Wrap up main: merge workbench → real test files, final SonarQube check,
  │      one commit, push branch, open PR (ready for review)
  ├─ 6. For each open PR with new commits: steps 2–5 on its changed lines,
  │      push one commit into the PR, PR reviewer (Tirion), edit the summary comment
  ├─ 7. Reporter (Tirion) writes captions; report saved
  └─ 8. last_scanned_main_sha advances; run marked complete
```

If the time limit is reached during any step, the run goes to **wrap-up** (see [06-durability.md](06-durability.md)).

## Deployment

One Google Cloud Compute Engine VM runs Docker Compose with `web` and `worker`, and starts run containers as needed. The database is on Neon. See [ADR-0004](adr/0004-gce-vm-plus-neon.md).

- `docker-compose.yml`: `web` and `worker` with `restart: always`. The worker gets access to the Docker socket to start run containers.
- Secrets (`DATABASE_URL`, GitHub OAuth client secret, AI model key, SonarQube token, encryption key for stored GitHub tokens) are in environment variables on the VM, never in images or run containers.
- The same Compose file runs locally for development, pointing at a Neon branch or a local PostgreSQL.

## Run container sandbox

- One container per target (main or a PR), from the `docker/runner` image.
- Memory and CPU limits. Assumption: 4 GB and 2 CPUs, tuned after measuring.
- No secrets in its environment. No database access.
- Network allowed only to the npm registry and GitHub (read-only clone). Assumption: done with a Docker network and an egress proxy. To be confirmed during build.
- The Judge acts on the checkout through the worker: the worker runs commands inside the container and reads or writes files there. The GitHub token never enters it.
- Each Tirion session runs in a container of its own, from the worker's image, because Tirion runs the project's tests itself. It gets the checkout, Tirion's data folder and the few variables its AI provider needs (`TIRION_ENV`); no database address, GitHub token, encryption key or Docker socket.
- Deleted at the end of the target's work.

## Scale and reliability

- One user, one repository, one run at a time. A run that is still going when the next is due makes the next one wait.
- The worker is the only heavy process. If it crashes, Compose restarts it and Omega resumes the run.
- The database is off the VM, so even a hard VM reset loses nothing that was saved.
- Monitoring: the heartbeat, the `events` table and the `runs/` log. No external alerting for the hackathon.

## What to revisit if it grows

- More repositories or users: a queue with several workers, per-repository limits, and GitHub App installation instead of user OAuth.
- Faster nights: several run containers in parallel on a bigger VM.
- Private repositories: GitHub App permissions and stricter sandboxing.
