import { join } from "node:path";
import * as Q from "@saboteur/db";
import { byCodeUnit, type JsonValue } from "@saboteur/shared";
import { CachingAi, type ResponseStore } from "./ai/cache.ts";
import type { AiClient } from "./ai/client.ts";
import { FixtureAi } from "./ai/fake.ts";
import { TirionCli } from "./ai/tirion-cli.ts";
import type { WorkerConfig } from "./config.ts";
import { DockerEnvironment, LocalEnvironment, type RunEnvironment } from "./env/environment.ts";
import { LocalExecutor } from "./exec/executor.ts";
import { githubAuthEnv } from "./git/git.ts";
import { GitHubRest } from "./github/client.ts";
import { StoredSignIn, fixedToken } from "./github/sign-in.ts";
import { PostgresDurableTaskJournalStore } from "./omega/journal-store.ts";
import type { RunDeps, RunSignals } from "./run/controller.ts";
import { NoSonar, SonarCloudClient, type SonarClient } from "./sonar/client.ts";

type Repo = NonNullable<Awaited<ReturnType<typeof Q.getRepository>>>;

export function dbResponseStore(db: Q.Db): ResponseStore {
  return {
    get: async (hash) => (await Q.getAiResponse(db, hash))?.response ?? null,
    put: (hash, role, response: JsonValue) => Q.putAiResponse(db, hash, role, response),
  };
}

/** Tirion for real nights; canned fixtures offline; optionally record and replay (docs/02). */
export async function buildAi(db: Q.Db, config: WorkerConfig): Promise<AiClient> {
  let ai: AiClient;
  if (config.aiMode === "offline") {
    const { readdir } = await import("node:fs/promises");
    const names = (await readdir(config.fixturesDir as string)).filter((n) => n.endsWith(".json")).sort(byCodeUnit);
    ai = await FixtureAi.fromDir(config.fixturesDir as string, names);
  } else {
    ai = new TirionCli({
      executable: config.tirionBin,
      model: config.tirionModel,
      providerProfile: config.tirionProfile ?? undefined,
      reasoningEffort: config.tirionEffort ?? undefined,
      effortOf: config.planterEffort ? { bug_planter: config.planterEffort } : undefined,
      ...(config.runEnv === "docker" && {
        container: {
          image: config.tirionImage,
          memory: config.runMemory,
          cpus: config.runCpus,
          dataDir: config.tirionDataDir,
          envNames: config.tirionEnv,
        },
        exchangeRoot: join(config.workDir, ".tirion-sessions"),
      }),
    });
  }
  return config.aiReplay ? new CachingAi(ai, dbResponseStore(db)) : ai;
}

export function buildEnvironment(config: WorkerConfig): RunEnvironment {
  return config.runEnv === "docker"
    ? new DockerEnvironment(config.workDir, {
        image: config.runnerImage,
        memory: config.runMemory,
        cpus: config.runCpus,
        network: config.runNetwork ?? undefined,
      })
    : new LocalEnvironment(config.workDir);
}

export function buildSonar(config: WorkerConfig, repo: Repo): SonarClient {
  const projectKey = (repo.settings as { sonarProjectKey?: string | null }).sonarProjectKey;
  if (!config.sonarToken || !config.sonarOrganization || !projectKey) return new NoSonar();
  // The scanner runs on the worker's machine, so the token never enters a run container.
  return new SonarCloudClient({
    host: config.sonarHost,
    token: config.sonarToken,
    organization: config.sonarOrganization,
    projectKey,
    executor: new LocalExecutor(),
  });
}

/** Everything one run needs for the monitored repository, built from config and the database. */
export async function buildRunDeps(db: Q.Db, config: WorkerConfig, repo: Repo, signals: RunSignals, ai?: AiClient): Promise<RunDeps> {
  const user = await Q.getUser(db, repo.userId);
  if (!user) throw new Error(`the user of repository ${repo.owner}/${repo.name} no longer exists`);
  const signIn = config.githubToken
    ? fixedToken(config.githubToken)
    : new StoredSignIn({ db, userId: user.id, encryptionKey: config.encryptionKey, clientId: config.githubClientId, clientSecret: config.githubClientSecret });
  return {
    db,
    ai: ai ?? (await buildAi(db, config)),
    sonar: buildSonar(config, repo),
    gh: new GitHubRest({ owner: repo.owner, repo: repo.name, signIn, baseUrl: config.githubApiUrl ?? undefined }),
    env: buildEnvironment(config),
    journal: new PostgresDurableTaskJournalStore(db),
    repo,
    repoUrl: `https://github.com/${repo.owner}/${repo.name}.git`,
    gitEnv: async () => githubAuthEnv(await signIn.token()),
    authorEmail: config.authorEmail ?? `${user.githubId}+${user.login}@users.noreply.github.com`,
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    logsRoot: config.runsDir,
    reportBaseUrl: config.reportBaseUrl,
    aiTimeoutSec: config.aiTimeoutSec,
    testTimeoutMs: config.testTimeoutMs,
    // The scan shares the machine with the lanes that work files.
    scanConcurrency: Math.max(1, Math.floor(Number(config.runCpus) / (config.parallelFiles > 1 ? 2 : 1)) || 1),
    bugPlanter: config.bugPlanter,
    parallelFiles: config.parallelFiles,
    maxRunCost: config.maxRunCost,
    signals,
  };
}
