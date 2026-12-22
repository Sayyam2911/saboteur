import { connect, runMigrations } from "@saboteur/db";
import { migrationsFolder } from "@saboteur/db/migrations";
import { loadConfig } from "./config.ts";
import { removeStaleTirionContainers } from "./ai/tirion-container.ts";
import { listenForCommands } from "./listen.ts";
import { buildAi, buildRunDeps } from "./wiring.ts";
import { Worker } from "./worker.ts";

const log = (message: string, data?: Record<string, unknown>) =>
  console.log(`${new Date().toISOString()} ${message}${data ? ` ${JSON.stringify(data)}` : ""}`);

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig();
} catch (err) {
  // A settings mistake gets one clear line, not a stack trace.
  console.error(`Saboteur worker can't start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const handle = connect(config.databaseUrl);
await runMigrations(handle.db, migrationsFolder);
if (config.runEnv === "docker" && config.aiMode === "tirion") {
  const removed = await removeStaleTirionContainers();
  if (removed > 0) log("removed Tirion sessions left by a stopped worker", { removed });
}
const ai = await buildAi(handle.db, config);

const worker = new Worker({
  db: handle.db,
  workerId: config.workerId,
  pollMs: config.pollMs,
  heartbeatMs: config.heartbeatMs,
  now: () => new Date(),
  loadDeps: (repo, signals) => buildRunDeps(handle.db, config, repo, signals, ai),
  subscribe: (onNotify) => listenForCommands(config.databaseUrl, onNotify, log),
  log,
});

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) {
    // Asked twice (a second Ctrl+C): stop now; the run still resumes on the next start.
    log(`${signal} again: exiting at once`);
    process.exit(1);
  }
  stopping = true;
  log(`${signal}: stopping; an unfinished run resumes when the worker starts again`);
  await worker.stop(signal);
  await handle.close().catch(() => {});
  // Under Docker stdout is a pipe, written asynchronously: flush it so the last lines reach
  // `docker compose logs` before the process ends.
  process.stdout.write("", () => process.exit(0));
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await worker.start();
log("worker started", { workerId: config.workerId, runEnv: config.runEnv, aiMode: config.aiMode });
