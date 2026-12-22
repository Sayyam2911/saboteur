import { randomUUID } from "node:crypto";
import { runProcess } from "../exec/executor.ts";

/** Marks every Tirion session container, so ones left behind by a killed worker can be found. */
const LABEL = "saboteur.role=tirion";

export interface TirionContainerOptions {
  /** Image with the Tirion CLI: the worker's own image. */
  image: string;
  memory: string;
  cpus: string;
  /** Folder on the host with Tirion's settings and sign-in, mounted as `~/.tirion`. */
  dataDir: string;
  /** Names of the environment variables Tirion's AI provider needs. Nothing else is passed on. */
  envNames: string[];
}

export function tirionContainerName(): string {
  return `saboteur-tirion-${randomUUID()}`;
}

/**
 * Arguments for `docker run` of one Tirion session. Tirion runs the watched project's tests, so it
 * gets a container of its own: no worker secrets, no Docker socket, only the checkout, the
 * session's exchange folder and Tirion's data folder. Paths are the same inside and on the host.
 */
export function tirionContainerArgs(
  name: string,
  mounts: { cwd: string; exchangeDir: string },
  command: string[],
  o: TirionContainerOptions,
): string[] {
  const args = [
    "run", "--rm", "-i", "--init",
    "--name", name,
    "--label", LABEL,
    "--memory", o.memory,
    "--cpus", o.cpus,
    "--pids-limit", "2048",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "-v", `${mounts.cwd}:${mounts.cwd}`,
    "-v", `${mounts.exchangeDir}:${mounts.exchangeDir}`,
    "-v", `${o.dataDir}:/home/node/.tirion`,
    "-w", mounts.cwd,
    // The image sets NODE_ENV=production, which would change how the project's tests behave.
    "-e", "NODE_ENV=test",
    "-e", "CI=true",
  ];
  // Name only: docker reads the value from the worker's environment, so it is on no command line.
  for (const n of o.envNames) args.push("-e", n);
  args.push(o.image, ...command);
  return args;
}

export async function removeTirionContainer(name: string): Promise<void> {
  await runProcess("docker", ["rm", "-f", name], { timeoutMs: 60_000 }).catch(() => {});
}

/** A killed worker leaves its session running, still writing in the checkout. Called at start. */
export async function removeStaleTirionContainers(): Promise<number> {
  const list = await runProcess("docker", ["ps", "-aq", "--filter", `label=${LABEL}`], { timeoutMs: 60_000 });
  if (list.code !== 0) throw new Error(`docker ps failed: ${list.stderr.trim().slice(-300)}`);
  const ids = list.stdout.split("\n").filter(Boolean);
  if (ids.length > 0) {
    const rm = await runProcess("docker", ["rm", "-f", ...ids], { timeoutMs: 60_000 });
    if (rm.code !== 0) throw new Error(`docker rm failed: ${rm.stderr.trim().slice(-300)}`);
  }
  return ids.length;
}
