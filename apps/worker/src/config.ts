import { hostname } from "node:os";
import { join } from "node:path";

export interface WorkerConfig {
  databaseUrl: string;
  /** App key the stored GitHub tokens are encrypted with. */
  encryptionKey: string;
  /** Overrides the stored token (development). */
  githubToken: string | null;
  /** The OAuth App, to renew a sign-in that ends after eight hours. */
  githubClientId: string | null;
  githubClientSecret: string | null;
  githubApiUrl: string | null;
  /** Overrides the noreply address derived from the signed-in user. */
  authorEmail: string | null;
  workerId: string;
  workDir: string;
  runsDir: string;
  runEnv: "local" | "docker";
  runnerImage: string;
  runMemory: string;
  runCpus: string;
  runNetwork: string | null;
  aiMode: "tirion" | "offline";
  /** Folder of fixture `*.json` files for offline mode. */
  fixturesDir: string | null;
  /** Answer repeated Tirion requests from `ai_responses` (docs/02 "Development and demo aids"). */
  aiReplay: boolean;
  tirionBin: string;
  /** Tirion's model id (docs/09 open question 1). */
  tirionModel: string;
  tirionProfile: string | null;
  tirionEffort: string | null;
  /** Effort for inventing bugs, which is most of a night's AI time. Unset: like the other roles. */
  planterEffort: string | null;
  /** With RUN_ENV=docker each Tirion session runs in a container from this image (docs/02). */
  tirionImage: string;
  /** Tirion's data folder on the host (settings and sign-in). */
  tirionDataDir: string;
  /** Names of the only environment variables a Tirion session container receives. */
  tirionEnv: string[];
  /** Files worked at the same time, each in a checkout and container of its own. */
  parallelFiles: number;
  /** Stop starting new work once a run's recorded AI cost reaches this many dollars. Unset: no limit. */
  maxRunCost: number | null;
  bugPlanter: "ai" | "stryker";
  aiTimeoutSec: number;
  testTimeoutMs: number;
  sonarHost: string;
  sonarToken: string | null;
  sonarOrganization: string | null;
  reportBaseUrl: string | null;
  heartbeatMs: number;
  pollMs: number;
}

type Env = Record<string, string | undefined>;

function int(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${key} must be a positive number, got "${raw}"`);
  return n;
}

function oneOf<T extends string>(env: Env, key: string, allowed: readonly T[], fallback: T): T {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  if (!(allowed as readonly string[]).includes(raw)) throw new Error(`${key} must be one of ${allowed.join(", ")}, got "${raw}"`);
  return raw as T;
}

/** Optional setting; stray spaces from a pasted .env line are dropped, blank means unset. */
const opt = (env: Env, key: string): string | null => env[key]?.trim() || null;

/** An optional http(s) address, without a trailing slash; a typo fails at start, not at 3 AM. */
function httpUrl(env: Env, key: string): string | null {
  const raw = opt(env, key);
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${key} must be an http(s) address, got "${raw}"`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`${key} must be an http(s) address, got "${raw}"`);
  let end = raw.length;
  while (end > 0 && raw[end - 1] === "/") end--;
  return raw.slice(0, end);
}

/** Everything comes from environment variables, never from images (docs/02 "Deployment"). */
export function loadConfig(env: Env = process.env, cwd = process.cwd()): WorkerConfig {
  const databaseUrl = opt(env, "DATABASE_URL");
  if (!databaseUrl) throw new Error("DATABASE_URL is not set");
  const aiMode = oneOf(env, "AI_MODE", ["tirion", "offline"] as const, "tirion");
  const fixturesDir = opt(env, "OFFLINE_FIXTURES_DIR");
  if (aiMode === "offline" && !fixturesDir) throw new Error("AI_MODE=offline needs OFFLINE_FIXTURES_DIR");
  const githubToken = opt(env, "GITHUB_TOKEN");
  const encryptionKey = env.ENCRYPTION_KEY ?? "";
  if (!githubToken && !encryptionKey) throw new Error("ENCRYPTION_KEY is not set (needed to decrypt the stored GitHub token)");
  return {
    databaseUrl,
    encryptionKey,
    githubToken,
    githubClientId: opt(env, "AUTH_GITHUB_ID"),
    githubClientSecret: opt(env, "AUTH_GITHUB_SECRET"),
    githubApiUrl: httpUrl(env, "GITHUB_API_URL"),
    authorEmail: opt(env, "GITHUB_NOREPLY_EMAIL"),
    workerId: env.WORKER_ID || `worker-${hostname()}-${process.pid}`,
    workDir: env.WORK_DIR || join(cwd, ".work"),
    runsDir: env.RUNS_DIR || join(cwd, "runs"),
    runEnv: oneOf(env, "RUN_ENV", ["local", "docker"] as const, "local"),
    runnerImage: env.RUNNER_IMAGE || "saboteur-runner",
    runMemory: env.RUN_MEMORY || "4g",
    runCpus: env.RUN_CPUS || "2",
    runNetwork: opt(env, "RUN_NETWORK"),
    aiMode,
    fixturesDir,
    aiReplay: env.AI_REPLAY === "true",
    tirionBin: env.TIRION_BIN || "tirion",
    tirionModel: env.TIRION_MODEL || "google/gemini-3.8-flash",
    tirionProfile: opt(env, "TIRION_PROVIDER_PROFILE"),
    tirionEffort: opt(env, "TIRION_REASONING_EFFORT"),
    planterEffort: opt(env, "TIRION_PLANTER_EFFORT"),
    tirionImage: env.TIRION_IMAGE || "saboteur-worker",
    tirionDataDir: env.TIRION_DATA_DIR || "/var/lib/saboteur/tirion",
    tirionEnv: (env.TIRION_ENV || "VERTEX_PROJECT,VERTEX_LOCATION").split(",").map((n) => n.trim()).filter(Boolean),
    parallelFiles: Math.floor(int(env, "PARALLEL_FILES", 3)) || 1,
    maxRunCost: opt(env, "MAX_RUN_COST_USD") ? int(env, "MAX_RUN_COST_USD", 0) : null,
    bugPlanter: oneOf(env, "BUG_PLANTER", ["ai", "stryker"] as const, "ai"),
    aiTimeoutSec: int(env, "AI_TIMEOUT_SEC", 1800),
    testTimeoutMs: int(env, "TEST_TIMEOUT_MS", 10 * 60_000),
    sonarHost: httpUrl(env, "SONAR_HOST_URL") ?? "https://sonarcloud.io",
    sonarToken: opt(env, "SONAR_TOKEN"),
    sonarOrganization: opt(env, "SONAR_ORGANIZATION"),
    reportBaseUrl: httpUrl(env, "REPORT_BASE_URL"),
    heartbeatMs: int(env, "HEARTBEAT_MS", 5_000),
    pollMs: int(env, "POLL_MS", 3_000),
  };
}
