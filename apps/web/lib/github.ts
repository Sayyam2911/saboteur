// The repository picker lists the signed-in user's public repositories (docs/08 "Reading").
// Public data only, so this needs no token and the web app never has to decrypt the stored one.

export interface RepoChoice {
  owner: string;
  name: string;
  defaultBranch: string;
  description: string | null;
  language: string | null;
  fork: boolean;
  stars: number;
  pushedAt: string | null;
}

interface GitHubRepo {
  name: string;
  owner: { login: string };
  default_branch: string;
  description: string | null;
  language: string | null;
  fork: boolean;
  private: boolean;
  archived: boolean;
  stargazers_count: number;
  pushed_at: string | null;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** TypeScript first (what Saboteur can test), then most recently pushed. */
export function sortChoices(repos: RepoChoice[]): RepoChoice[] {
  const ts = (r: RepoChoice) => (r.language === "TypeScript" ? 0 : 1);
  return [...repos].sort((a, b) => ts(a) - ts(b) || (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
}

/** A sentence for the picker page. GitHub allows 60 unauthenticated listings an hour per address. */
export function githubErrorMessage(res: Response): string {
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0" && reset > 0) {
    const at = new Date(reset * 1000).toISOString().slice(11, 16);
    return `GitHub answered ${res.status}: its hourly limit for listing repositories is used up. Try again after ${at} UTC.`;
  }
  if (res.status === 404) return "GitHub answered 404: that account was not found.";
  return `GitHub answered ${res.status} when listing repositories`;
}

export async function listPublicRepos(
  login: string,
  fetchImpl: Fetch = fetch,
  apiUrl = process.env.GITHUB_API_URL || "https://api.github.com",
): Promise<RepoChoice[]> {
  const out: RepoChoice[] = [];
  for (let page = 1; page <= 5; page++) {
    const res = await fetchImpl(
      `${apiUrl}/users/${encodeURIComponent(login)}/repos?type=owner&sort=pushed&per_page=100&page=${page}`,
      { headers: { accept: "application/vnd.github+json", "user-agent": "saboteur" }, cache: "no-store" },
    );
    if (!res.ok) throw new Error(githubErrorMessage(res));
    const rows = (await res.json()) as GitHubRepo[];
    for (const r of rows) {
      if (r.private || r.archived) continue;
      out.push({
        owner: r.owner.login,
        name: r.name,
        defaultBranch: r.default_branch,
        description: r.description,
        language: r.language,
        fork: r.fork,
        stars: r.stargazers_count,
        pushedAt: r.pushed_at,
      });
    }
    if (rows.length < 100) break;
  }
  return sortChoices(out);
}
