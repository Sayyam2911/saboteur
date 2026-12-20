import { access, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DockerExecutor, LocalExecutor, runProcess, shQuote, type Executor } from "../exec/executor.ts";
import { Git } from "../git/git.ts";

export interface CheckoutSpec {
  /** Stable name for this target's checkout, so a resumed run finds it again. */
  key: string;
  /** Clone URL. Public repositories need no token (docs/08-github.md). */
  repoUrl: string;
  /** Commit to check out (the target's head). */
  sha: string;
}

export interface Checkout {
  /** Checkout root on the worker's machine. */
  root: string;
  /** Runs commands for the engine: inside the run container, or locally. */
  executor: Executor;
  /** Git on the worker's own machine, for fetch and push (the token never enters a container). */
  hostGit: Git;
  /** True when the checkout was created now; false when a resumed run found it still there. */
  fresh: boolean;
  close(): Promise<void>;
}

export interface RunEnvironment {
  open(spec: CheckoutSpec): Promise<Checkout>;
  /** Delete a target's checkout and container once its work is finished. Safe if it is already gone. */
  release(key: string): Promise<void>;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function cloneAt(spec: CheckoutSpec, dir: string): Promise<void> {
  const host = new LocalExecutor();
  await mkdir(dir, { recursive: true });
  const clone = await host.exec(`git clone -q ${shQuote(spec.repoUrl)} ${shQuote(dir)}`, { timeoutMs: 30 * 60_000 });
  if (clone.code !== 0) throw new Error(`git clone failed: ${clone.stderr.trim().slice(-300)}`);
  const checkout = await host.exec(`git checkout -q --detach ${shQuote(spec.sha)}`, { cwd: dir, timeoutMs: 5 * 60_000 });
  if (checkout.code !== 0) throw new Error(`git checkout ${spec.sha} failed: ${checkout.stderr.trim().slice(-300)}`);
}

/** Checkouts on the worker's own machine, with no container. For development and tests. */
export class LocalEnvironment implements RunEnvironment {
  private readonly workRoot: string;
  constructor(workRoot: string) {
    this.workRoot = workRoot;
  }

  async open(spec: CheckoutSpec): Promise<Checkout> {
    const root = join(this.workRoot, spec.key);
    const fresh = !(await exists(join(root, ".git")));
    if (fresh) {
      await rm(root, { recursive: true, force: true });
      await cloneAt(spec, root);
    }
    const executor = new LocalExecutor();
    return { root, executor, hostGit: new Git(executor, root), fresh, close: () => rm(root, { recursive: true, force: true }) };
  }

  async release(key: string): Promise<void> {
    await rm(join(this.workRoot, key), { recursive: true, force: true });
  }
}

export interface DockerOptions {
  image: string;
  memory: string;
  cpus: string;
  /** Docker network that only reaches the npm registry and GitHub (docs/02 "Run container sandbox"). */
  network?: string;
}

export function containerName(key: string): string {
  return `saboteur-${key.replace(/[^a-zA-Z0-9_.-]/g, "-")}`;
}

/**
 * Arguments for `docker run` of a sealed run container: no secrets in its environment, no
 * database access, memory and CPU limits, the checkout bind-mounted, nothing else from the host.
 */
export function dockerRunArgs(name: string, hostDir: string, o: DockerOptions): string[] {
  const args = [
    "run", "-d",
    "--name", name,
    "--memory", o.memory,
    "--cpus", o.cpus,
    "--pids-limit", "2048",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "-v", `${hostDir}:/work`,
    "-w", "/work",
  ];
  if (o.network) args.push("--network", o.network);
  args.push(o.image, "sleep", "infinity");
  return args;
}

/** One sealed container per target (docs/02-architecture.md). Deleted at the end of the target. */
export class DockerEnvironment implements RunEnvironment {
  private readonly workRoot: string;
  private readonly options: DockerOptions;
  constructor(workRoot: string, options: DockerOptions) {
    this.workRoot = workRoot;
    this.options = options;
  }

  private async docker(args: string[]) {
    return runProcess("docker", args, { timeoutMs: 5 * 60_000 });
  }

  async open(spec: CheckoutSpec): Promise<Checkout> {
    const root = join(this.workRoot, spec.key);
    const name = containerName(spec.key);
    const hostExecutor = new LocalExecutor();
    let fresh = false;
    if (!(await exists(join(root, ".git")))) {
      fresh = true;
      await rm(root, { recursive: true, force: true });
      await cloneAt(spec, root);
    }
    // The container may be running, stopped, or gone (a VM reset): bring it back either way.
    const state = await this.docker(["inspect", "-f", "{{.State.Running}}", name]);
    if (state.code !== 0) {
      const run = await this.docker(dockerRunArgs(name, root, this.options));
      if (run.code !== 0) throw new Error(`docker run failed: ${run.stderr.trim().slice(-300)}`);
    } else if (state.stdout.trim() !== "true") {
      const start = await this.docker(["start", name]);
      if (start.code !== 0) throw new Error(`docker start failed: ${start.stderr.trim().slice(-300)}`);
    }
    return {
      root,
      executor: new DockerExecutor(name, root),
      hostGit: new Git(hostExecutor, root),
      fresh,
      close: () => this.release(spec.key),
    };
  }

  async release(key: string): Promise<void> {
    await this.docker(["rm", "-f", containerName(key)]);
    await rm(join(this.workRoot, key), { recursive: true, force: true });
  }
}
