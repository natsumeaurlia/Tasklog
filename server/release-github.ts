import * as v from 'valibot';
import { githubFetch, resolveToken } from './github.ts';
import { extractIssueKeys } from './http.ts';
import { isIssueDate } from './time-of-day.ts';
import type { Env, GithubRepoRow } from './types.ts';

const release = v.object({
  id: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  tag_name: v.string(),
  published_at: v.nullable(v.string()),
  draft: v.boolean(),
  prerelease: v.boolean(),
  body: v.nullish(v.string()),
});
const comparison = v.object({
  status: v.string(),
  total_commits: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  commits: v.array(v.object({ commit: v.object({ message: v.string() }) })),
});
const mergedPull = v.object({
  number: v.number(),
  title: v.string(),
  body: v.nullish(v.string()),
  merged_at: v.string(),
  head: v.nullish(v.object({ ref: v.string(), sha: v.optional(v.string()) })),
  base: v.nullish(v.object({ ref: v.string() })),
  merge_commit_sha: v.nullish(v.string()),
});
type MergedPull = v.InferOutput<typeof mergedPull>;
type Pull = { number: number; title: string; keys?: string[]; references?: number[] };
type Published = { id: number; tag: string; at: string; notes: string };
export type ReleaseInput = {
  repoId: number | null;
  githubId: number | null;
  tag: string;
  at: string;
  notes: string;
  coverage: 'manual' | 'notes' | 'compare' | 'partial';
  pulls: Pull[];
  keys: string[];
};

export function validTag(tag: string) {
  return (
    tag.length > 0 &&
    tag.length <= 128 &&
    !/[\s\\?#~^:*[\]\p{Cc}]/u.test(tag) &&
    !tag.includes('..') &&
    tag.split('/').every((part) => part !== '' && part !== '.')
  );
}

// All issue and comment timestamps in D1 are UTC, including the cutoff for a backfill.
export function releaseTime(value: string) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !isIssueDate(value.slice(0, 10))) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms > Date.now()) return null;
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

export function publishedRelease(raw: unknown): Published | null {
  const parsed = v.safeParse(release, raw);
  if (!parsed.success) return null;
  const r = parsed.output;
  const at = r.published_at && releaseTime(r.published_at);
  if (r.draft || r.prerelease || !at || !validTag(r.tag_name)) return null;
  return { id: r.id, tag: r.tag_name, at, notes: r.body ?? '' };
}

function repositoryPath(repo: GithubRepoRow) {
  const parts = [repo.owner, repo.repo];
  if (!parts.every((part) => /^[A-Za-z0-9._-]+$/.test(part) && !/^\.+$/.test(part))) throw new Error('Invalid GitHub repository');
  return '/repos/' + parts.join('/');
}

export async function githubReleaseByTag(env: Env, repo: GithubRepoRow, tag: string) {
  if (!validTag(tag)) return null;
  const token = await resolveToken(env, repo);
  const result = await githubFetch(repositoryPath(repo) + '/releases/tags/' + encodeURIComponent(tag), token, AbortSignal.timeout(7000));
  if (!result.ok) {
    if (result.status === 404) return null;
    throw new Error('GitHub release request failed: ' + result.status);
  }
  const parsed = publishedRelease(result.data);
  return parsed?.tag === tag ? githubReleaseInput(env, repo, parsed, token) : null;
}

function previousTagFromNotes(repo: GithubRepoRow, r: Published) {
  for (const m of r.notes.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/compare\/([^\s)]+?)\.\.\.([^\s)]+)/gi)) {
    if (m[1].toLowerCase() === [repo.owner, repo.repo].join('/').toLowerCase() && m[3] === r.tag && validTag(m[2])) return m[2];
  }
  return null;
}

async function commitMessages(token: string, repo: GithubRepoRow, r: Published, signal: AbortSignal) {
  const path = repositoryPath(repo);
  let previous = previousTagFromNotes(repo, r);
  if (!previous) {
    const result = await githubFetch(path + '/releases?per_page=100', token, signal);
    if (!result.ok || !Array.isArray(result.data)) throw new Error('Release list unavailable');
    const older = result.data.map(publishedRelease).filter((x): x is Published => Boolean(x && x.at < r.at && x.tag !== r.tag));
    previous = older.sort((a, b) => b.at.localeCompare(a.at))[0]?.tag ?? null;
  }
  if (!previous) return null;
  const messages: string[] = [];
  // Bound the number of API calls for large histories and disclose a partial comparison.
  for (let page = 1; page <= 5; page++) {
    const url = path + '/compare/' + encodeURIComponent(previous) + '...' + encodeURIComponent(r.tag) + '?per_page=100&page=' + page;
    const res = await githubFetch(url, token, signal);
    if (!res.ok) throw new Error('GitHub comparison failed: ' + res.status);
    const response = v.parse(comparison, res.data);
    if (!['ahead', 'identical'].includes(response.status)) return null;
    messages.push(...response.commits.map((c) => c.commit.message.slice(0, 8192)));
    if (messages.length >= response.total_commits) return { messages, complete: true };
    if (response.commits.length === 0) break;
  }
  return { messages, complete: false };
}

function pullRefs(repo: GithubRepoRow, notes: string, messages: string[]) {
  const name = [repo.owner, repo.repo].join('/').toLowerCase();
  const refs = new Map<number, Pull>();
  function add(no: string, line: string) {
    const number = Number(no);
    if (!Number.isSafeInteger(number) || number < 1 || refs.size >= 1000) return;
    const title = line
      .replace(/^[*-]\s+/, '')
      .replace(/\*\*/g, '')
      .replace(/\s*(?:\(\[#|\(#|https:\/\/github\.com\/).*$/, '')
      .trim()
      .slice(0, 220);
    if (!refs.has(number)) refs.set(number, { number, title });
  }
  for (const line of notes.split('\n')) {
    const local = line.replace(
      /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d+)\b/gi,
      (_, slug: string, kind: string, n: string) => {
        if (slug.toLowerCase() === name && (kind === 'pull' || line.includes('[#' + n + ']'))) add(n, line);
        return '';
      }
    );
    for (const m of local.matchAll(/(?:^(?:[-*]\s+)?|\b(?:pr|pull request)\s+|\()#(\d+)\b/gi)) add(m[1], line);
  }
  for (const message of messages) {
    const [subject, ...body] = message.split('\n');
    const pr = subject.match(/^Merge pull request #(\d+)\b/i) ?? subject.match(/\(#(\d+)\)\s*$/);
    if (!pr) continue;
    add(pr[1], subject);
    const pull = refs.get(Number(pr[1]));
    if (pull) {
      const mentions = body.join('\n').matchAll(/(?:^|[\s(])#(\d+)\b/g);
      pull.references = Array.from(mentions, (m) => Number(m[1]));
    }
  }
  return Array.from(refs.values());
}

function fillPull(pull: Pull, pr: MergedPull) {
  pull.title = pr.title.slice(0, 220);
  pull.keys = extractIssueKeys([pr.title, pr.body, pr.head?.ref].join(' '));
}

async function recentPulls(path: string, token: string, signal: AbortSignal) {
  const recent = new Map<number, MergedPull>();
  const result = await githubFetch(path + '/pulls?state=closed&sort=updated&direction=desc&per_page=100', token, signal);
  if (result.ok && Array.isArray(result.data)) {
    for (const raw of result.data) {
      const parsed = v.safeParse(mergedPull, raw);
      if (parsed.success) recent.set(parsed.output.number, parsed.output);
    }
  }
  return recent;
}

// A squash can hide a PR that was merged into the parent branch. A mention
// alone is not evidence: verify the target branch and the exact merge commit.
async function nestedPulls(path: string, token: string, signal: AbortSignal, pulls: Pull[], recent: Map<number, MergedPull>) {
  const seen = new Set(pulls.map((p) => p.number));
  const candidates = new Map<number, { child: MergedPull; from: string; to: string }>();
  for (const pull of pulls) {
    const head = recent.get(pull.number)?.head;
    if (!head?.sha || !validSha(head.sha)) continue;
    for (const n of pull.references ?? []) {
      const child = recent.get(n);
      if (!child?.merge_commit_sha || child.base?.ref !== head.ref || !validSha(child.merge_commit_sha) || seen.has(n)) continue;
      candidates.set(n, { child, from: child.merge_commit_sha, to: head.sha });
    }
  }
  const checks = await Promise.allSettled(
    [...candidates.values()].slice(0, 4).map(async ({ child, from, to }) => {
      if (from !== to) {
        const comparison = await githubFetch(path + '/compare/' + from + '...' + to + '?per_page=1', token, signal);
        if (!comparison.ok) return false;
        const parsed = v.safeParse(v.object({ status: v.string() }), comparison.data);
        if (!parsed.success) return false;
        if (!['ahead', 'identical'].includes(parsed.output.status)) return true;
      }
      const linked = { number: child.number, title: child.title };
      fillPull(linked, child);
      pulls.push(linked);
      return true;
    })
  );
  return candidates.size <= 4 && checks.every((c) => c.status === 'fulfilled' && c.value);
}

function validSha(value: string) {
  return /^[a-f0-9]{40}$/i.test(value);
}

// For older tags without PR deliveries, one page typically supplies all
// missing bodies. Bound individual requests for PRs outside that page.
async function backfillPulls(db: D1Database, repo: GithubRepoRow, pulls: Pull[], token: string, signal: AbortSignal) {
  if (!pulls.length) return true;
  const { results } = await db
    .prepare(
      `SELECT value FROM json_each(?) p WHERE NOT EXISTS (
    SELECT 1 FROM github_events e WHERE e.repo_id=? AND e.ref_number=p.value
      AND e.event_type='pull_request' AND e.state='merged')`
    )
    .bind(JSON.stringify(pulls.map((p) => p.number)), repo.id)
    .all<{ value: number }>();
  const missing = new Set(results.map((r) => r.value));
  const path = repositoryPath(repo);
  const nested = pulls.some((p) => p.references?.length);
  let complete = true;
  if (missing.size > 1 || nested) {
    const recent = await recentPulls(path, token, signal);
    for (const pull of pulls) {
      const pr = recent.get(pull.number);
      if (pr && missing.delete(pull.number)) fillPull(pull, pr);
    }
    if (nested) complete = await nestedPulls(path, token, signal, pulls, recent);
  }
  const pending = pulls.filter((p) => missing.has(p.number));
  const maxRequests = 12;
  if (pending.length > maxRequests) complete = false;
  for (let i = 0; i < Math.min(maxRequests, pending.length); i += 4) {
    if (signal.aborted) return false;
    const batch = await Promise.allSettled(
      pending.slice(i, i + 4).map(async (pull) => {
        const result = await githubFetch(path + '/pulls/' + pull.number, token, signal);
        if (!result.ok) return false;
        const parsed = v.safeParse(mergedPull, result.data);
        if (!parsed.success || parsed.output.number !== pull.number) return false;
        fillPull(pull, parsed.output);
        return true;
      })
    );
    if (batch.some((b) => b.status === 'rejected' || !b.value)) complete = false;
  }
  return complete;
}

export function releaseFromNotes(repo: GithubRepoRow, r: Published): ReleaseInput {
  return {
    repoId: repo.id,
    githubId: r.id,
    tag: r.tag,
    at: r.at,
    notes: r.notes.slice(0, 8000),
    coverage: 'notes',
    pulls: pullRefs(repo, r.notes, []),
    keys: extractIssueKeys(r.notes),
  };
}

export async function githubReleaseInput(env: Env, repo: GithubRepoRow, r: Published, credential?: string): Promise<ReleaseInput> {
  const token = credential ?? (await resolveToken(env, repo));
  const signal = AbortSignal.timeout(20000);
  let coverage: ReleaseInput['coverage'] = 'notes';
  let messages: string[] = [];
  try {
    const diff = await commitMessages(token, repo, r, signal);
    if (diff) {
      messages = diff.messages;
      coverage = diff.complete ? 'compare' : 'partial';
    }
  } catch (cause) {
    // Keep a verified publication and its notes even when GitHub rate-limits the optional comparison.
    console.warn('Release comparison unavailable; using release notes', repo.id, r.id, cause instanceof Error ? cause.name : 'unknown');
  }
  const pulls = pullRefs(repo, r.notes, messages);
  try {
    const complete = await backfillPulls(env.DB, repo, pulls, token, signal);
    if (!complete || pulls.length >= 1000) coverage = 'partial';
  } catch (cause) {
    console.warn('Release PRs unavailable', repo.id, r.id, cause instanceof Error ? cause.name : 'unknown');
    coverage = 'partial';
  }
  return {
    repoId: repo.id,
    githubId: r.id,
    tag: r.tag,
    at: r.at,
    notes: r.notes.slice(0, 8000),
    coverage,
    pulls,
    keys: extractIssueKeys([r.notes, ...messages].join('\n')),
  };
}
