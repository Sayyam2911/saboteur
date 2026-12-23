import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Executor } from "../exec/executor.ts";
import { shQuote } from "../exec/executor.ts";

export interface SonarIssue {
  /** 1-based line the issue is on; 0 when SonarQube gives none. */
  line: number;
  rule: string;
  severity: string;
  message: string;
}

/** SonarQube Cloud is down, slow or refused the request. Retried later in the run (docs/06 6.5). */
export class SonarUnavailable extends Error {}

export interface SonarClient {
  /** Analyse some files of a checkout and return the open issues per file (repo-relative paths). */
  analyse(root: string, files: string[]): Promise<Map<string, SonarIssue[]>>;
  /** The project's quality gate after the last analysis: `OK`, `ERROR`, or `NONE` when it has none yet. */
  gate(): Promise<string>;
}

/** Used when SonarQube is not configured: the run goes on and the report says so. */
export class NoSonar implements SonarClient {
  async analyse(): Promise<Map<string, SonarIssue[]>> {
    throw new SonarUnavailable("SonarQube is not configured");
  }
  async gate(): Promise<string> {
    throw new SonarUnavailable("SonarQube is not configured");
  }
}

export interface SonarCloudOptions {
  host: string;
  token: string;
  organization: string;
  projectKey: string;
  /** Runs on the worker's own machine: the token never enters a run container. */
  executor: Executor;
  scanner?: string;
  fetchFn?: typeof fetch;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** `ceTaskUrl=...` from `.scannerwork/report-task.txt`. */
export function parseReportTask(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

export function parseIssues(json: unknown, projectKey: string): Map<string, SonarIssue[]> {
  const out = new Map<string, SonarIssue[]>();
  const issues = (json as { issues?: Record<string, unknown>[] }).issues ?? [];
  for (const i of issues) {
    const component = String(i.component ?? "");
    const file = component.startsWith(`${projectKey}:`) ? component.slice(projectKey.length + 1) : component;
    const issue: SonarIssue = {
      line: typeof i.line === "number" ? i.line : 0,
      rule: String(i.rule ?? ""),
      severity: String(i.severity ?? ""),
      message: String(i.message ?? ""),
    };
    const list = out.get(file);
    if (list) list.push(issue);
    else out.set(file, [issue]);
  }
  return out;
}

/** A night on main can touch a hundred files; SonarQube answers 414 when one address names them all. */
const MAX_KEYS_LENGTH = 2_000;

/** The encoded component keys, joined into as few lists as fit in an address. */
export function keyBatches(keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const encoded = encodeURIComponent(key);
    const last = out.at(-1);
    if (last !== undefined && last.length + encoded.length + 3 <= MAX_KEYS_LENGTH) out[out.length - 1] = `${last}%2C${encoded}`;
    else out.push(encoded);
  }
  return out;
}

export class SonarCloudClient implements SonarClient {
  private readonly o: SonarCloudOptions;
  /** Each analysis replaces the project's last one, so they take turns, results included. */
  private turn: Promise<unknown> = Promise.resolve();
  constructor(options: SonarCloudOptions) {
    this.o = options;
  }

  private async api(path: string): Promise<unknown> {
    const f = this.o.fetchFn ?? fetch;
    let res: Response;
    try {
      res = await f(`${this.o.host}${path}`, { headers: { Authorization: `Bearer ${this.o.token}` } });
    } catch (e) {
      throw new SonarUnavailable(`SonarQube request failed: ${(e as Error).message}`);
    }
    // Even a refused request must cost the night its SonarQube check only, never its tests.
    if (!res.ok) throw new SonarUnavailable(`SonarQube answered ${res.status} for ${path.split("?")[0]}`);
    return res.json();
  }

  async gate(): Promise<string> {
    const json = await this.api(`/api/qualitygates/project_status?projectKey=${encodeURIComponent(this.o.projectKey)}`);
    return (json as { projectStatus?: { status?: string } }).projectStatus?.status ?? "NONE";
  }

  analyse(root: string, files: string[]): Promise<Map<string, SonarIssue[]>> {
    const mine = this.turn.then(() => this.analyseNow(root, files));
    this.turn = mine.catch(() => {});
    return mine;
  }

  private async analyseNow(root: string, files: string[]): Promise<Map<string, SonarIssue[]>> {
    const { host, organization, projectKey, token } = this.o;
    const props = [
      `-Dsonar.host.url=${host}`,
      `-Dsonar.organization=${organization}`,
      `-Dsonar.projectKey=${projectKey}`,
      "-Dsonar.sources=.",
      `-Dsonar.inclusions=${files.join(",")}`,
      "-Dsonar.scm.disabled=true",
      // Every analysed file is a test: SonarQube never asks tests to be covered or free of repetition.
      "-Dsonar.coverage.exclusions=**/*",
      "-Dsonar.cpd.exclusions=**/*",
      "-Dsonar.qualitygate.wait=false",
    ];
    const cmd = `${this.o.scanner ?? "sonar-scanner-npm"} ${props.map(shQuote).join(" ")}`;
    const run = await this.o.executor.exec(cmd, { cwd: root, timeoutMs: 20 * 60_000, env: { SONAR_TOKEN: token } });
    if (run.code !== 0) throw new SonarUnavailable(`sonar-scanner failed: ${(run.stderr || run.stdout).slice(-400)}`);

    const task = parseReportTask(await readFile(join(root, ".scannerwork", "report-task.txt"), "utf8"));
    const taskId = task.ceTaskId;
    if (!taskId) throw new SonarUnavailable("sonar-scanner left no task id");
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = Date.now() + (this.o.maxWaitMs ?? 15 * 60_000);
    for (;;) {
      const status = ((await this.api(`/api/ce/task?id=${encodeURIComponent(taskId)}`)) as { task?: { status?: string } }).task?.status;
      if (status === "SUCCESS") break;
      if (status === "FAILED" || status === "CANCELED") throw new SonarUnavailable(`SonarQube analysis ${status}`);
      if (Date.now() > deadline) throw new SonarUnavailable("SonarQube analysis timed out");
      await sleep(this.o.pollIntervalMs ?? 5_000);
    }
    const found = new Map<string, SonarIssue[]>();
    for (const keys of keyBatches(files.map((f) => `${projectKey}:${f}`))) {
      const json = await this.api(`/api/issues/search?componentKeys=${keys}&resolved=false&ps=500`);
      for (const [file, issues] of parseIssues(json, projectKey)) found.set(file, issues);
    }
    for (const f of files) if (!found.has(f)) found.set(f, []);
    return found;
  }
}
