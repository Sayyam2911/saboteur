# Saboteur

**Every night, we plant bugs.**

[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=Sayyam2911_saboteur&metric=alert_status)](https://sonarcloud.io/project/overview?id=Sayyam2911_saboteur)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Saboteur is a web app that finds the gaps in a project's tests and closes them while you sleep.

Coverage tells you a line ran. It doesn't tell you anyone checked the result. So Saboteur plants realistic bugs in a copy of your code, finds the ones your tests don't notice, and has an AI agent write a test that catches each one. In the morning you get a pull request and a report.

![Saboteur's landing page: a city at night where orange towers are files with bugs that slip through](docs/images/landing.png)

Built for the WeMakeDevs [Night Shift](https://www.wemakedevs.org/hackathons/nightshift) hackathon with [Tirion](https://github.com/tirioncode/tirion), [Omega](https://github.com/future-agi/omega) and SonarQube Cloud.

- **Demo video:** [Saboteur on YouTube](https://youtu.be/RryJyhhbswQ)
- **SonarQube Cloud project:** [Sayyam2911_saboteur](https://sonarcloud.io/project/overview?id=Sayyam2911_saboteur)
- **Unattended run log:** [6 hours 44 minutes on 23 December 2026](runs/4047d149-111a-4c87-a464-48d38a0385e5/run.log)

## What you wake up to

- **One pull request on main** with the new tests, ready for review.
- **Stronger tests in your open pull requests**, pushed as one commit, with one summary comment.
- **Possible real bugs**, each with a failing test and an explanation. Saboteur never fixes them for you.
- **A morning report** that shows your codebase as a city. Orange towers are files where bugs still slip through, and they turn blue as tests catch them.

![The morning report of 23 December: 78% of planted bugs caught, up from 17%](docs/images/report-top.png)

This is the real report of the unattended run. [Scroll through all of it](docs/morning-report.md), including what went wrong.

## What the agents do

Tirion does all the AI work. Each role below is a separate Tirion session with its own instructions, and only the test writer and the merger can write files.

| Agent | Job |
|---|---|
| **Bug planter** | Reads a file and proposes up to five realistic mistakes, such as a forgotten step or a wrong field, and says what each would do to a user |
| **Test writer** | Writes one test for each bug the existing tests miss |
| **Bug analyst** | Steps in when a sensible test fails on the real code, and explains why the code may be wrong |
| **PR reviewer** | Reads an open pull request and reports only problems it can prove with a failing test |
| **Merger** | Moves accepted tests into the project's real test files |
| **Reporter** | Writes the short captions in the morning report |

No agent decides whether its own work is good enough. That is the **Judge's** job, and the Judge is plain code. It keeps a test only if the test:

1. changes nothing but its own file,
2. parses and type-checks,
3. imports only what the project allows,
4. runs the code instead of reading it as text,
5. isn't a near-copy of an existing test,
6. passes three times in a row on the real code, and
7. fails when the bug is planted.

SonarQube Cloud then checks the new tests, and flagged ones go back to Tirion to be fixed or are dropped.

## How a night goes

1. **Plan.** Saboteur lists the open pull requests that changed since its last run, then main.
2. **Pull requests first.** It plants bugs only in the lines each pull request changed.
3. **Then main.** Every file with logic in it gets one pass before any file gets a second. The first night covers the whole branch, and later nights cover only what changed.
4. **Plant and check.** Each bug is planted in a copy of the code and the project's own tests run. If they fail, the bug was caught. If they pass, it's a gap.
5. **Write and judge.** Tirion writes tests for the gaps, up to three per file and pass. A rejected test gets one more try, with the Judge's reasons.
6. **Wrap up.** Accepted tests are merged and checked by SonarQube, then pushed. The report is saved.

## Pull the plug

Kill the worker in the middle of a job, and it carries on from the last saved step.

[Omega](https://github.com/future-agi/omega) runs each phase of the night as a durable task. Its journal is stored in PostgreSQL on Neon, outside the machine that does the work, and every accepted test is saved there as soon as the Judge keeps it. After a restart, finished work is skipped, the interrupted try starts again without counting as a try, and any file with a bug planted in it is restored first.

We tried it in a test run on 23 December. The worker was killed at 11:54 and started again a minute later. Saboteur carried on by itself, put the interrupted jobs back in the queue, and later opened its pull request. We ended that run early by hand, after 42 minutes.

## Results

Saboteur's demo target is a fork of [ChartDB](https://github.com/Sayyam2911/chartdb), an open-source database diagram editor written in TypeScript.

| | One-hour test | Unattended run |
|---|---|---|
| Length | 56 minutes | 6 hours 44 minutes |
| Files covered on main | 22 | 99 of 100 |
| New tests on main | 56 | 418 |
| New tests in open pull requests | 0 | 24, in 7 of 9 pull requests |
| Planted bugs caught in main's files | 25% before, 75% after | 15% before, 78% after |
| Planted bugs caught in pull requests | not measured here | 38% before, 88% after |
| Possible real bugs | 3 | 8 |
| Restarts | 0 | 0 |
| Commands from a person | 1 | 0 |

The percentages count only the bugs Saboteur planted in the files it finished. They are not a score for the whole project. Nobody has confirmed the possible real bugs yet.

Main's new tests from the unattended run are in [this pull request](https://github.com/Sayyam2911/chartdb/pull/23). The run pushed the branch itself, but GitHub refused the pull request because its description was too long, so it was opened by hand afterwards. SonarQube checked the new tests during the run, but the final check on main was skipped because the request was too long. Both causes have since been fixed.

## House rules

- **It never changes your app code.** It only adds tests and comments.
- **It never rewrites your tests.** New tests go next to yours.
- **It keeps your GitHub token away from the code it runs.** Each project runs in a sealed container without secrets.
- **It doesn't hide leftovers.** Anything it couldn't finish waits on the dashboard for you.

## Stack

| Piece | Role |
|---|---|
| [Tirion](https://github.com/tirioncode/tirion) | All AI work, running Gemini 3.8 Flash |
| [Omega](https://github.com/future-agi/omega) | Runs the night's phases and resumes them after a crash |
| SonarQube Cloud | Checks the new tests, and Saboteur's own code |
| Next.js, Auth.js | Website, dashboard and GitHub sign-in |
| Node.js worker | Scheduling, the Judge, git and GitHub |
| PostgreSQL on Neon | App data, the job journal and Omega's saved progress |
| Docker Compose on Google Compute Engine | Runs the website, the worker and the sealed containers |
| StrykerJS | Optional: plants small mechanical bugs instead of AI-written ones (`BUG_PLANTER=stryker`) |

```
apps/web         landing page, dashboard, live run, morning report, settings
apps/worker      scheduler, Omega run controller, Tirion roles, Judge, git and GitHub
packages/db      schema, migrations, queries
packages/shared  types used by both apps
docker/          images for the website, the worker and the sealed containers
docs/            design documents and decision records
runs/            logs of real runs
```

## Run it

Saboteur works on public GitHub repositories written in TypeScript and tested with Jest or Vitest.

**You need**

- Node.js 22.18 or newer, and Docker
- a PostgreSQL database, such as a free one on [Neon](https://neon.tech) (use the direct connection string, not the pooled one)
- a [GitHub OAuth app](https://github.com/settings/developers) with the callback URL `http://localhost:3000/api/auth/callback/github`
- the [Tirion CLI](https://github.com/tirioncode/tirion), connected to an AI provider
- a SonarQube Cloud token

**On your machine**

```sh
git clone https://github.com/Sayyam2911/saboteur.git
cd saboteur
npm install
cp .env.example .env     # fill in the values; each one is explained in the file
npm run db:migrate
npm run web              # http://localhost:3000
npm run worker           # in a second terminal
```

Sign in with GitHub, choose a repository, check the file patterns and test command in **Settings**, and press **Run now**. If you leave the worker on, it starts by itself every night at the time you set.

By default the worker runs the project's tests directly on your machine. Set `RUN_ENV=docker` to use the sealed containers, after building their image with `docker build -t saboteur-runner docker/runner`.

**On a server**

```sh
cp .env.example .env     # fill in the values
sudo install -d -o 1000 -g 1000 /var/lib/saboteur/work /var/lib/saboteur/runs /var/lib/saboteur/tirion
export DOCKER_GID=$(getent group docker | cut -d: -f3)
docker build -t saboteur-runner docker/runner
docker compose build
npm install && npm run db:migrate
docker compose run --rm worker tirion auth login --setup    # once, to connect Tirion's AI provider
docker compose up -d
```

**Try the restart yourself**

```sh
docker compose kill worker     # in the middle of a job
docker compose up -d worker
```

The live page shows the worker going down and coming back. `run.log` gets a line that starts with "Picked up again from the last saved step".

**Tests:** `npm test` and `npm run typecheck`.

## AI tools used

**Tirion** is the agent inside Saboteur, and it built the backend, including what the dashboard runs on.

- **All the AI work in every run.** In the unattended run of 6 hours 44 minutes, Tirion ran 408 sessions. It invented the planted bugs, wrote the tests, analysed possible real bugs, reviewed the pull requests, helped merge the new tests into the project's test files and wrote the report's captions. Omega ran the steps, and plain code judged the tests.
- **The backend, and what the frontend runs on.** Working from the design documents, Tirion built the engine, the Judge, the merge step, the SonarQube checks, the pull request runs, the Omega run controller, the worker, the report builder behind the morning report and the handlers behind the dashboard's buttons.

**Claude Code:** I got some promotional extra credits for projects inside Claude, which can only be used inside Claude, so I used Claude for some documentation work and for some backend and frontend development on top of Tirion.

**Demo video:** made with Claude Code, with a voiceover by Kokoro, an open text-to-speech model.

## Documentation

Start with [docs/README.md](docs/README.md). The decisions behind the design are in [docs/adr](docs/adr/README.md).

## License

[MIT](LICENSE)
