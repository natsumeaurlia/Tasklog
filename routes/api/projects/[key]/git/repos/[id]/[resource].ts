import { and, desc, eq, inArray } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext, apiNotFound, digitsParam, rawParam } from '#server/context.ts';
import { json, error, extractIssueKeys, safeJsonParse } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { featureDisabled, requireProject } from '#server/projects.ts';
import { githubEvents, githubRepos, spaceSettings } from '#server/schema.ts';
import type { Env, GithubRepoRow } from '#server/types.ts';

interface GithubPullItem {
  number?: number;
  title?: string;
  body?: string | null;
  state?: string;
  merged_at?: string | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  user?: { login?: string; avatar_url?: string };
  assignee?: { login?: string } | null;
  head?: { ref?: string };
  base?: { ref?: string };
}

interface GithubCommitItem {
  sha?: string;
  html_url?: string;
  commit?: { message?: string; author?: { name?: string; date?: string } };
  author?: { login?: string; avatar_url?: string } | null;
}

type GithubResult = { ok: false; status: number; error: string } | { ok: true; status: number; data: unknown };

const RESOURCES = ['pulls', 'commits', 'branches', 'tags', 'contents'];
const GITHUB_API = 'https://api.github.com';
const MAX_REDIRECTS = 3;

async function githubFetch(path: string, token: string): Promise<GithubResult> {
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
    const res = await fetch(target, { headers, redirect: 'manual' });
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

async function resolveToken(env: Env, repoRow: GithubRepoRow): Promise<string> {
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

// Live GitHub API proxy for a connected repo: /repos/:id/(pulls|commits|branches|tags|contents).
// Sign-in and the project are checked before the path, so an unknown resource answers 401 or the project 404 first.
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, project } = await requireProject(c);
  if (denied) return denied;
  const off = featureDisabled(project, 'git');
  if (off) return off;

  const id = digitsParam(c, 'id');
  const resource = rawParam(c, 'resource');
  if (id === null || !RESOURCES.includes(resource)) return apiNotFound(c);

  const db = orm(env.DB);
  const repoRow = await db
    .select()
    .from(githubRepos)
    .where(and(eq(githubRepos.id, Number(id)), eq(githubRepos.project_id, project.id)))
    .get();
  if (!repoRow) return error('連携リポジトリが見つかりません', 404);

  const token = await resolveToken(env, repoRow);
  const repoPath = `/repos/${encodeURIComponent(repoRow.owner)}/${encodeURIComponent(repoRow.repo)}`;
  let ghPath = repoPath;
  if (resource === 'pulls') {
    const state = url.searchParams.get('state') || 'open';
    ghPath += `/pulls?state=${encodeURIComponent(state)}&per_page=30`;
  } else if (resource === 'commits') {
    const sha = url.searchParams.get('sha') || repoRow.default_branch || 'main';
    ghPath += `/commits?sha=${encodeURIComponent(sha)}&per_page=30`;
  } else if (resource === 'branches') {
    ghPath += '/branches?per_page=50';
  } else if (resource === 'tags') {
    ghPath += '/tags?per_page=50';
  } else if (resource === 'contents') {
    const filePath = (url.searchParams.get('path') || '').replace(/^\/+/, '');
    const ref = url.searchParams.get('ref') || repoRow.default_branch || 'main';
    ghPath += `/contents/${filePath ? filePath.split('/').map(encodeURIComponent).join('/') : ''}?ref=${encodeURIComponent(ref)}`;
  }

  // fetch resolves `.` and `..` segments, so a path, owner, or repo that holds them would carry the link's token to another
  // GitHub endpoint. The address fetch will use must still be this resource of this repository.
  const sentPath = new URL(`${GITHUB_API}${ghPath}`).pathname;
  const inResource = resource === 'contents' ? sentPath.startsWith(`${repoPath}/contents/`) : sentPath === `${repoPath}/${resource}`;
  if (!inResource) return error('パスが正しくありません', 400);

  try {
    const res = await githubFetch(ghPath, token);
    if (!res.ok) {
      // Fallback to local webhook events for pulls/commits if GitHub API is unreachable or rate-limited
      if (resource === 'pulls' || resource === 'commits') {
        const evType = resource === 'pulls' ? 'pull_request' : 'push';
        const prState = url.searchParams.get('state') || 'open';
        // The pull request tabs filter the received events the way GitHub filters pull requests.
        const state =
          resource !== 'pulls' || prState === 'all'
            ? undefined
            : prState === 'open'
              ? eq(githubEvents.state, 'open')
              : inArray(githubEvents.state, ['closed', 'merged']);
        const localEvents = await db
          .select()
          .from(githubEvents)
          .where(and(eq(githubEvents.repo_id, repoRow.id), eq(githubEvents.event_type, evType), state))
          .orderBy(desc(githubEvents.created_at))
          .limit(30);
        return json({
          source: 'local_cache',
          github_error: `GitHub API (${res.status}): ${res.error}`,
          items: localEvents.map((e) => ({
            ...e,
            linked_issue_keys: safeJsonParse(e.linked_issue_keys_json, []),
          })),
        });
      }
      return json({ source: 'error', github_error: `GitHub API (${res.status}): ${res.error}`, items: [] });
    }

    const data = res.data;
    if (resource === 'pulls' && Array.isArray(data)) {
      const items = (data as GithubPullItem[]).map((pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.merged_at ? 'merged' : pr.state,
        user: pr.user?.login || '',
        user_avatar: pr.user?.avatar_url || '',
        assignee: pr.assignee?.login || '',
        head: pr.head?.ref || '',
        base: pr.base?.ref || '',
        url: pr.html_url,
        created_at: pr.created_at,
        updated_at: pr.updated_at,
        linked_issue_keys: extractIssueKeys(`${pr.title || ''} ${pr.head?.ref || ''} ${pr.body || ''}`),
      }));
      return json({ source: 'github', items });
    }

    if (resource === 'commits' && Array.isArray(data)) {
      const items = (data as GithubCommitItem[]).map((c) => ({
        sha: (c.sha || '').slice(0, 7),
        full_sha: c.sha,
        message: c.commit?.message || '',
        author: c.commit?.author?.name || c.author?.login || '',
        author_avatar: c.author?.avatar_url || '',
        date: c.commit?.author?.date || '',
        url: c.html_url,
        linked_issue_keys: extractIssueKeys(c.commit?.message || ''),
      }));
      return json({ source: 'github', items });
    }

    return json({ source: 'github', items: data });
  } catch (err) {
    return json({ source: 'offline', github_error: (err as Error).message, items: [] });
  }
});
