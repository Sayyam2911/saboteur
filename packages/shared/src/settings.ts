import type { Category } from "./status.ts";

export interface CategoryPattern {
  readonly category: Category;
  /** Glob, matched against repo-relative POSIX paths. */
  readonly pattern: string;
}

/** Per-repository settings stored in `repositories.settings` (docs/07 section 7.3). */
export interface RepoSettings {
  /** Categories in the order they are scanned. */
  categories: CategoryPattern[];
  /** Overrides `scripts.test` from package.json. */
  testCommand: string | null;
  /** Nightly start, 24h local time in `timezone`. */
  nightlyStart: string;
  timezone: string;
  /** Hard limit per run, in hours. */
  timeLimitHours: number;
  /** Minutes before the deadline when no new jobs start and wrap-up begins. */
  wrapUpMinutes: number;
  sonarProjectKey: string | null;
  /** Extra logger / metrics receiver names that count as noise (ADR-0012). */
  noiseCallees: string[];
  /** Extra regexes (as strings) matched against the mutated line to count it as noise. */
  noisePatterns: string[];
}

export const DEFAULT_SETTINGS: RepoSettings = {
  categories: [
    { category: "service", pattern: "src/**/*.service.ts" },
    { category: "controller", pattern: "src/**/*.controller.ts" },
    { category: "helper", pattern: "src/**/{helpers,utils}/**/*.ts" },
  ],
  testCommand: null,
  nightlyStart: "01:00",
  timezone: "Asia/Kolkata",
  timeLimitHours: 10,
  wrapUpMinutes: 30,
  sonarProjectKey: null,
  noiseCallees: [],
  noisePatterns: [],
};

export function resolveSettings(partial: Partial<RepoSettings> | null | undefined): RepoSettings {
  return { ...DEFAULT_SETTINGS, ...(partial ?? {}) };
}

/** Tries allowed per merge / SonarQube fix loop (docs/03-engine.md). */
export const MAX_TRIES = 3;
/** Sessions one file gets for its bugs. Two, so a night reaches every file (docs/03-engine.md 3.2). */
export const MAX_SESSIONS = 2;
/** Missed bugs of one file that go to the AI in one pass over the code. */
export const BUGS_PER_FILE = 3;
/** Missed bugs of one pull request that go to the AI. */
export const BUGS_PER_PR = 5;
/** Judge check 6 runs the workbench this many times in a row. */
export const JUDGE_STABILITY_RUNS = 3;
/** The Saboteur commit identity (docs/08-github.md). */
export const COMMIT_AUTHOR_NAME = "Saboteur";
