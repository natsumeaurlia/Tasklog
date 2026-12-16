import { eq } from 'drizzle-orm';
import { orm } from './orm.ts';
import { spaceSettings } from './schema.ts';
import type { Env, GithubRepoRow } from './types.ts';

type GithubResult = { ok: false; status: number; error: string } | { ok: true; status: number; data: unknown };

const GITHUB_API = 'https://api.github.com';
const MAX_REDIRECTS = 3;

export async function githubFetch(path: string, token: string, signal?: AbortSignal): Promise<GithubResult> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Tasklog-Worker/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  // GitHub answers for a renamed repository with a redirect to its address by id. The token follows a redirect only
  // inside the GitHub API, so no other host ever receives it.
  let target = new URL(`${GITHUB_API}${path}`);
  for (let hop = 0; ; hop++) {
    const res = await fetch(target, { headers, redirect: 'manual', ...(signal ? { signal } : {}) });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('Location') : null;
    if (location) {
      const next = new URL(location, target);
      if (next.origin !== GITHUB_API || hop === MAX_REDIRECTS) {
        return { ok: false, status: res.status, error: 'GitHub API の外へのリダイレクトには従いません' };
      }
      target = next;
      continue;
    }
    if (!res.ok) {
      const text = await res.text();
      return { ok: false, status: res.status, error: text.slice(0, 300) };
    }
    return { ok: true, status: res.status, data: await res.json() };
  }
}

export async function resolveToken(env: Env, repoRow: GithubRepoRow): Promise<string> {
  if (repoRow.access_token) return repoRow.access_token;
  // The space-wide token reads every repository its owner can. A project administrator can link any repository by name,
  // so only a link a space administrator made gets it.
  if (!repoRow.space_credentials) return '';
  const space = await orm(env.DB)
    .select({ github_default_token: spaceSettings.github_default_token })
    .from(spaceSettings)
    .where(eq(spaceSettings.id, 1))
    .get();
  if (space?.github_default_token) return space.github_default_token;
  return env.GITHUB_TOKEN || '';
}
