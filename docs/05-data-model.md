# 5. Data model

PostgreSQL on Neon. The worker writes; the website mostly reads. Omega keeps its own durable run tables in the same database. Their names belong to Omega and are not listed here.

Columns are a starting point; types follow PostgreSQL. Every table also has `id` (uuid primary key) and `created_at` unless noted.

## Entities

```
users ─< repositories ─< runs ─< targets ─< services ─< mutants
                          │        │           │
                          │        │           └─< jobs ─< attempts
                          │        │                 └── tests
                          │        └─< pr_comments
                          ├─< events
                          └─< analyses
repositories ─< commands
repositories ─< mutant_verdicts
ai_responses
worker_heartbeats
```

## Tables

### users
| Column | Type | Notes |
|---|---|---|
| github_id | bigint unique | |
| login | text | |
| access_token | text | Encrypted at rest with an app key |

### repositories
| Column | Type | Notes |
|---|---|---|
| user_id | uuid → users | |
| owner, name | text | Public repositories only |
| default_branch | text | |
| last_scanned_main_sha | text null | Advances only when a main target completes |
| settings | jsonb | See 07-report-and-dashboard.md, Settings |
| active | boolean | One active repository |

### runs
| Column | Type | Notes |
|---|---|---|
| repository_id | uuid | |
| trigger | text | `nightly` or `manual` |
| status | text | `queued`, `preparing`, `working`, `wrapping_up`, `complete`, `partial`, `failed`, `stopped` |
| started_at, ended_at, deadline_at | timestamptz | `deadline_at` = start + time limit |
| omega_run_id | text | Link to Omega's durable run |
| report | jsonb | Final report data and Reporter captions |
| log_path | text | Folder in `runs/` |

### targets
One row for main and one per PR, per run.
| Column | Type | Notes |
|---|---|---|
| run_id | uuid | |
| kind | text | `main` or `pr` |
| pr_number | int null | |
| base_sha, head_sha | text | Lines between them are the ones mutated |
| branch | text | Saboteur's new branch for main; the PR branch for PRs |
| status | text | `pending`, `baseline_failed`, `scanning`, `working`, `merging`, `pushed`, `skipped`, `done` |
| commit_sha, pr_url | text null | Result |
| skip_reason | text null | |

### services
| Column | Type | Notes |
|---|---|---|
| target_id | uuid | |
| path | text | |
| category | text | `service`, `controller`, `helper` |
| mutants_total, caught_before, caught_after | int | For catch rates |
| sonar_status | text | `pending`, `passed`, `fixed`, `partial` |
| sonar_tries | int | |

### mutants
| Column | Type | Notes |
|---|---|---|
| service_id | uuid | |
| stryker_id | text | |
| line, column | int | |
| mutator | text | e.g. `EqualityOperator` |
| original, replacement | text | |
| status_before | text | `killed`, `survived`, `no_coverage` |
| priority | int | Most useful mutators first (03-engine.md 3.1) |
| covered_by | jsonb | Existing tests that run it without noticing |
| description | text, nullable | What goes wrong with the bug, in words (bugs invented by the AI) |
| example | text, nullable | An input that shows it |
| skip_reason | text null | `noise`, `same_line`, `remembered_verdict`, or null |

### jobs
| Column | Type | Notes |
|---|---|---|
| target_id, service_id | uuid | |
| mutant_ids | uuid[] | One mutant, or a group of no-coverage mutants in one function |
| queue | text | `survived` or `no_coverage` |
| round | int | |
| status | text | `pending`, `in_progress`, `accepted`, `already_covered`, `parked`, `possibly_uncatchable`, `possible_real_bug` |
| tries_used | int | Counted tries only |
| outcome_reason | text null | |

### attempts
One row per try: the heart of the job journal.
| Column | Type | Notes |
|---|---|---|
| job_id | uuid | |
| try_no | int | |
| counted | boolean | False for interrupted tries and outside failures |
| started_at, ended_at | timestamptz | |
| test_code | text | |
| explanation | text | Tirion's note on what the test checks and why it catches the bug |
| judge_results | jsonb | `[{check, passed, detail}]` |
| error_excerpt | text | Trimmed real error output |
| model_tokens, model_cost | int, numeric | Tracked for the report; no caps |
| claim | text null | `UNCATCHABLE` or `POSSIBLE_REAL_BUG` |
| angle | text | `no_existing_tests`, `with_existing_tests`, `edge_cases` (03-engine.md 3.3) |
| reason_code | text null | The first failed Judge check, e.g. `syntax`, `forbidden_import`, `reads_source`, `duplicate`, `fails_on_original`, `flaky`, `passes_with_bug` |

### tests
| Column | Type | Notes |
|---|---|---|
| job_id, service_id, target_id | uuid | |
| name | text | |
| code | text | Source of truth for rebuilding the workbench |
| state | text | `workbench`, `sonar_failed`, `merged`, `unmerged`, `dropped`, `proving` |
| sonar_issues | jsonb | |
| merged_into | text null | Real test file path |

### analyses
| Column | Type | Notes |
|---|---|---|
| run_id, job_id | uuid | |
| source | text | `engine` or `pr_reviewer` |
| verdict | text | `likely_bug`, `unclear`, `bad_test` |
| summary | text | One line, for the card |
| intent_question | text | Yes/no question shown first on the card |
| reasoning | text | |
| lines | jsonb | `[{file, line}]` |
| suggested_fix | text | Words only |
| proving_test_id | uuid → tests | |
| dismissed | boolean | "Mark as fine" |

### pr_comments
| Column | Type | Notes |
|---|---|---|
| repository_id, pr_number | | Unique together |
| github_comment_id | bigint | Edited each night |
| body, updated_at | | |

### events
Everything that happens, in order. Feeds the live view, the timeline and the `runs/` log.
| Column | Type | Notes |
|---|---|---|
| run_id | uuid | |
| at | timestamptz | |
| type | text | e.g. `run.started`, `job.started`, `try.judged`, `test.accepted`, `worker.resumed`, `push.done` |
| payload | jsonb | |

### commands
| Column | Type | Notes |
|---|---|---|
| repository_id | uuid | |
| type | text | `run_now`, `stop_run`, `drop_test`, `create_pr_from_unmerged`, `mark_bug_fine` |
| payload | jsonb | |
| status | text | `pending`, `picked`, `done`, `failed` |
| picked_at, done_at | timestamptz | |
| error | text null | |

### mutant_verdicts
Remembered decisions, so the same mutant on unchanged code is not worked on again.
| Column | Type | Notes |
|---|---|---|
| repository_id | uuid | |
| fingerprint | text | Hash of file path, mutator, original, replacement and the surrounding lines |
| verdict | text | `possibly_uncatchable` or `marked_fine` |
| job_id | uuid | Where it was decided |

Unique on `repository_id, fingerprint`.

### ai_responses
Record-and-replay cache for Tirion (02-architecture.md, Development and demo aids).
| Column | Type | Notes |
|---|---|---|
| request_hash | text primary key | Hash of role, instructions and starting pack |
| role | text | |
| response | jsonb | Tirion's output and the workbench file it wrote |

### worker_heartbeats
| Column | Type | Notes |
|---|---|---|
| worker_id | text primary key | |
| at | timestamptz | |
| run_id | uuid null | |
