import { spawn, type ChildProcess } from "node:child_process";

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface ExecResult {
  /** Null when the process was killed (timeout). */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Runs a shell command in a checkout. Production runs it inside the sealed run container
 * (`DockerExecutor`); tests and development use `LocalExecutor`.
 */
export interface Executor {
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
}

const MAX_CAPTURE = 4 * 1024 * 1024;

function capture(chunks: string[], size: { n: number }, data: Buffer): void {
  if (size.n >= MAX_CAPTURE) return;
  const text = data.toString("utf8");
  size.n += text.length;
  chunks.push(text);
}

const GROUP_KILL = process.platform !== "win32";

function killTree(child: ChildProcess): void {
  if (GROUP_KILL && child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // The group is already gone; fall through to the single process.
    }
  }
  child.kill("SIGKILL");
}

/** Spawn a process and collect its output. Shared by the local and docker executors. */
export function runProcess(
  file: string,
  args: string[],
  options: ExecOptions & { shell?: boolean; input?: string } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      shell: options.shell ?? false,
      windowsHide: true,
      // Its own process group on POSIX, so a timeout can kill the shell AND what it started
      // (vitest, StrykerJS workers); otherwise they keep the pipes open and the run hangs.
      detached: GROUP_KILL,
    });
    // A process that exits without reading its input must not crash the worker with EPIPE.
    child.stdin.on("error", () => {});
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
    const out: string[] = [];
    const err: string[] = [];
    const outSize = { n: 0 };
    const errSize = { n: 0 };
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, options.timeoutMs)
      : null;
    child.stdout.on("data", (d: Buffer) => capture(out, outSize, d));
    child.stderr.on("data", (d: Buffer) => capture(err, errSize, d));
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: timedOut ? null : code, stdout: out.join(""), stderr: err.join(""), timedOut });
    });
  });
}

/** The platform shell (`sh` on Linux, `cmd` on a developer's Windows machine). */
export class LocalExecutor implements Executor {
  exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    return runProcess(command, [], { ...options, shell: true });
  }
}

/** Map a host path under `hostRoot` to the same place under `containerRoot` (POSIX separators). */
export function mapToContainer(hostRoot: string, containerRoot: string, path: string): string {
  const norm = (p: string) => {
    let s = p.replaceAll("\\", "/");
    while (s.endsWith("/")) s = s.slice(0, -1);
    return s;
  };
  const host = norm(hostRoot);
  const p = norm(path);
  if (p === host) return containerRoot;
  if (p.startsWith(`${host}/`)) return `${containerRoot}${p.slice(host.length)}`;
  return containerRoot;
}

/**
 * `docker exec` into a long-lived run container that has the checkout bind-mounted. The engine
 * passes host paths as `cwd`; they are mapped into the container. Commands are wrapped in
 * `timeout` because killing the `docker exec` client does not stop the process inside.
 */
export class DockerExecutor implements Executor {
  private readonly container: string;
  private readonly hostRoot: string;
  private readonly containerRoot: string;
  constructor(container: string, hostRoot: string, containerRoot = "/work") {
    this.container = container;
    this.hostRoot = hostRoot;
    this.containerRoot = containerRoot;
  }

  exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const cwd = options.cwd ? mapToContainer(this.hostRoot, this.containerRoot, options.cwd) : this.containerRoot;
    const args = ["exec", "-w", cwd];
    for (const [k, v] of Object.entries(options.env ?? {})) args.push("-e", `${k}=${v}`);
    const inner = options.timeoutMs ? `timeout -s KILL ${Math.ceil(options.timeoutMs / 1000)} sh -c ${shQuote(command)}` : command;
    args.push(this.container, "sh", "-c", inner);
    return runProcess("docker", args, { timeoutMs: options.timeoutMs ? options.timeoutMs + 15_000 : undefined });
  }
}

/**
 * Quote one argument. Double quotes work in both `sh` (the run container) and `cmd` (a
 * developer's Windows machine); inside them `\`, `"`, `$` and a backtick are escaped for `sh`.
 */
export function shQuote(value: string): string {
  return `"${value.replace(/[\\"$`]/g, "\\$&")}"`;
}

/** Keep the head and tail of long output, which is where test failures and stack traces are. */
export function trimOutput(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  return `${text.slice(0, half)}\n…[${text.length - maxChars} characters cut]…\n${text.slice(-half)}`;
}
