import type { TokenSource } from "./sign-in.ts";

export interface PullInfo {
  number: number;
  title: string;
  body: string;
  url: string;
  headRef: string;
  headSha: string;
  /** `owner/name` of the head repository; differs from the base repository for fork PRs. */
  headRepo: string;
  baseRef: string;
  baseSha: string;
  createdAt: string;
}

export interface GitHub {
  /** Current head commit of a branch of the monitored repository. */
  getBranchSha(branch: string): Promise<string>;
  listOpenPulls(): Promise<PullInfo[]>;
  findOpenPull(headBranch: string): Promise<{ number: number; url: string } | null>;
  createPull(input: { title: string; head: string; base: string; body: string }): Promise<{ number: number; url: string }>;
  getPullDiff(number: number): Promise<string>;
  createComment(number: number, body: string): Promise<number>;
  updateComment(commentId: number, body: string): Promise<void>;
}

export class GitHubError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface GitHubRestOptions {
  owner: string;
  repo: string;
  signIn: TokenSource;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  /** Per-request timeout (default 60 s). */
  timeoutMs?: number;
}

/**
 * How long to wait before retrying: GitHub's Retry-After if given, else until the rate-limit
 * window resets (x-ratelimit-reset, when nothing is left), else exponential backoff. Capped at
 * 15 minutes so a bad header cannot park the run for hours.
 */
export function retryDelayMs(headers: Headers, attempt: number, nowMs: number): number {
  const retryAfter = Number(headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 15 * 60_000);
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) && reset > 0) {
    return Math.min(Math.max(reset * 1000 - nowMs, 1000) + 1000, 15 * 60_000);
  }
  return Math.min(2000 * 2 ** attempt, 120_000);
}

/** GitHub refuses a longer pull request description or comment. */
export const MAX_BODY_LENGTH = 65_536;

const CUT = "\n\n_Cut here: GitHub allows no longer text._";

/** The last guard, so a long text costs its own end and never the pull request or the comment. */
export const fitBody = (body: string) => (body.length <= MAX_BODY_LENGTH ? body : body.slice(0, MAX_BODY_LENGTH - CUT.length) + CUT);

/** GitHub's REST API with backoff on 403/429 (honouring Retry-After) and 5xx (docs/08-github.md). */
export class GitHubRest implements GitHub {
  private readonly o: GitHubRestOptions;
  constructor(options: GitHubRestOptions) {
    this.o = options;
  }

  private async request(method: string, path: string, body?: unknown, accept = "application/vnd.github+json"): Promise<Response> {
    const f = this.o.fetchFn ?? fetch;
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const max = this.o.maxRetries ?? 6;
    let token = await this.o.signIn.token();
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      let res: Response | null = null;
      try {
        res = await f(`${this.o.baseUrl ?? "https://api.github.com"}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: accept,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "saboteur",
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          // A connection that hangs must not stall the night: give up and retry like a 5xx.
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 60_000),
        });
      } catch (e) {
        if (attempt >= max) throw new GitHubError(`GitHub unreachable: ${(e as Error).message}`, 0);
      }
      if (res) {
        const limited = res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") || (res.status === 403 && res.headers.has("retry-after"));
        if (res.ok) return res;
        if (res.status === 401 && !renewed) {
          renewed = true;
          const next = await this.o.signIn.token(token);
          if (next !== token) {
            token = next;
            continue;
          }
          throw new GitHubError("GitHub no longer accepts the saved sign-in (401): sign in to Saboteur again", 401);
        }
        if (!(limited || res.status >= 500) || attempt >= max) {
          throw new GitHubError(`GitHub ${method} ${path} answered ${res.status}: ${(await res.text()).slice(0, 300)}`, res.status);
        }
        await sleep(retryDelayMs(res.headers, attempt, Date.now()));
        continue;
      }
      await sleep(Math.min(2000 * 2 ** attempt, 120_000));
    }
  }

  private repoPath(): string {
    return `/repos/${this.o.owner}/${this.o.repo}`;
  }

  async getBranchSha(branch: string): Promise<string> {
    const res = await this.request("GET", `${this.repoPath()}/commits/${encodeURIComponent(branch)}`);
    return ((await res.json()) as { sha: string }).sha;
  }

  async listOpenPulls(): Promise<PullInfo[]> {
    const out: PullInfo[] = [];
    for (let page = 1; ; page++) {
      const res = await this.request("GET", `${this.repoPath()}/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`);
      const items = (await res.json()) as Record<string, any>[];
      for (const p of items) {
        out.push({
          number: p.number,
          title: p.title ?? "",
          body: p.body ?? "",
          url: p.html_url,
          headRef: p.head.ref,
          headSha: p.head.sha,
          headRepo: p.head.repo?.full_name ?? "",
          baseRef: p.base.ref,
          baseSha: p.base.sha,
          createdAt: p.created_at,
        });
      }
      if (items.length < 100) return out;
    }
  }

  async findOpenPull(headBranch: string): Promise<{ number: number; url: string } | null> {
    const head = encodeURIComponent(`${this.o.owner}:${headBranch}`);
    const res = await this.request("GET", `${this.repoPath()}/pulls?state=open&head=${head}`);
    const items = (await res.json()) as { number: number; html_url: string }[];
    const first = items[0];
    return first ? { number: first.number, url: first.html_url } : null;
  }

  async createPull(input: { title: string; head: string; base: string; body: string }) {
    const res = await this.request("POST", `${this.repoPath()}/pulls`, { ...input, body: fitBody(input.body), draft: false });
    const p = (await res.json()) as { number: number; html_url: string };
    return { number: p.number, url: p.html_url };
  }

  async getPullDiff(number: number): Promise<string> {
    return (await this.request("GET", `${this.repoPath()}/pulls/${number}`, undefined, "application/vnd.github.diff")).text();
  }

  async createComment(number: number, body: string): Promise<number> {
    const res = await this.request("POST", `${this.repoPath()}/issues/${number}/comments`, { body: fitBody(body) });
    return ((await res.json()) as { id: number }).id;
  }

  async updateComment(commentId: number, body: string): Promise<void> {
    await this.request("PATCH", `${this.repoPath()}/issues/comments/${commentId}`, { body: fitBody(body) });
  }
}
