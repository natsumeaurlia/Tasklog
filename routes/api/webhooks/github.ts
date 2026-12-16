import { eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { verifyHmacSha256 } from '#server/auth.ts';
import { commitIssueChange, dispatchEvents } from '#server/connector/events.ts';
import { apiContext } from '#server/context.ts';
import { recordActivity } from '#server/db.ts';
import { json, error, nowSql, extractIssueKeys } from '#server/http.ts';
import type { ChangeLogEntry } from '#server/issues.ts';
import { orm } from '#server/orm.ts';
import { receiveRelease } from '#server/releases.ts';
import { activities, issueComments, issues } from '#server/schema.ts';
import type { GithubRepoRow, IssueRow, StatusRow } from '#server/types.ts';
import { dispatchProjectWebhooks } from '#server/webhooks.ts';

interface GithubCommitPayload {
  id?: string;
  message?: string;
  url?: string;
  author?: { name?: string };
}

interface GithubPullRequestPayload {
  number?: number;
  title?: string;
  body?: string | null;
  state?: string;
  merged?: boolean;
  html_url?: string;
  user?: { login?: string };
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
}

interface GithubWebhookPayload {
  repository?: { full_name?: string };
  ref?: string;
  action?: string;
  pusher?: { name?: string };
  commits?: GithubCommitPayload[];
  pull_request?: GithubPullRequestPayload;
  release?: unknown;
}

function safeGithubUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
  } catch {
    return '';
  }
}

function normalizePrState(rawState: unknown, merged: unknown): 'open' | 'closed' | 'merged' {
  if (merged) return 'merged';
  return typeof rawState === 'string' && rawState.toLowerCase() === 'closed' ? 'closed' : 'open';
}

// GitHub Webhook receiver (public endpoint verified by HMAC-SHA256)
export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const rawBody = await request.text();
  const eventName = request.headers.get('X-GitHub-Event') || '';
  const sig = request.headers.get('X-Hub-Signature-256') || '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return error('Invalid JSON payload', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return json({ ok: true, ignored: true });
  const payload = parsed as GithubWebhookPayload;

  const fullName = typeof payload.repository?.full_name === 'string' ? payload.repository.full_name : '';
  const [owner, repo] = fullName.split('/');
  if (!owner || !repo) return json({ ok: true, ignored: true });

  const { results: matchedRepos } = await env.DB.prepare(
    'SELECT * FROM github_repos WHERE LOWER(owner) = LOWER(?) AND LOWER(repo) = LOWER(?)'
  )
    .bind(owner, repo)
    .all<GithubRepoRow>();

  let processed = 0;
  let verified = 0;
  for (const repoRow of matchedRepos) {
    // Each link is checked on its own, so a link whose secret does not match cannot fail another project's delivery.
    const secret = repoRow.webhook_secret || (repoRow.space_credentials ? env.GITHUB_WEBHOOK_SECRET : '');
    if (!(await verifyHmacSha256(secret, rawBody, sig))) continue;
    verified++;
    // Like GitHub's own closing keywords, a commit or a merged pull request closes issues only once it reaches this branch.
    const defaultBranch = repoRow.default_branch || 'main';

    const gitEnabled = await env.DB.prepare('SELECT git_enabled FROM projects WHERE id = ?')
      .bind(repoRow.project_id)
      .first<{ git_enabled: number }>();
    if (!gitEnabled?.git_enabled) continue;

    if (eventName === 'release') {
      if (payload.action === 'published' && (await receiveRelease(env, repoRow, payload.release, ctx))) processed++;
      continue;
    }

    const closedStatus = await env.DB.prepare(
      'SELECT id, name FROM statuses WHERE project_id = ? AND is_closed = 1 ORDER BY display_order DESC LIMIT 1'
    )
      .bind(repoRow.project_id)
      .first<Pick<StatusRow, 'id' | 'name'>>();

    const processLinkedIssues = async (text: string, eventLabel: string, urlLink: string, allowAutoClose: boolean) => {
      const keys = extractIssueKeys(text);
      if (keys.length === 0) return [];
      const { results: foundIssues } = await env.DB.prepare(
        `SELECT i.id, i.issue_key, i.summary, i.status_id, s.name AS status_name
           FROM issues i LEFT JOIN statuses s ON s.id = i.status_id
           WHERE i.project_id = ? AND i.issue_key IN (SELECT UPPER(value) FROM json_each(?))`
      )
        .bind(repoRow.project_id, JSON.stringify(keys))
        .all<Pick<IssueRow, 'id' | 'issue_key' | 'summary' | 'status_id'> & { status_name: string | null }>();
      const issueByKey = new Map(foundIssues.map((iss) => [iss.issue_key.toUpperCase(), iss]));
      const linked: string[] = [];
      for (const key of keys) {
        const issue = issueByKey.get(key.toUpperCase());
        if (!issue) continue;
        linked.push(issue.issue_key);
        const shouldClose =
          allowAutoClose &&
          repoRow.auto_close_issues &&
          closedStatus &&
          new RegExp(`(?:fix(?:es|ed)?|close(?:s|d)?|resolve(?:s|d)?)\\s+#?${issue.issue_key}\\b`, 'i').test(text);

        const safeUrl = safeGithubUrl(urlLink);
        const commentBody = `**GitHub ${eventLabel}**: ${safeUrl ? `[詳細を見る](${safeUrl})` : ''}\n> ${text.slice(0, 300)}`;
        const changeLog: ChangeLogEntry[] = [];
        const db = orm(env.DB);
        const now = nowSql();
        const close = shouldClose && issue.status_id !== closedStatus.id ? closedStatus : null;
        if (close) {
          changeLog.push({
            field: 'status_id',
            label: '状態',
            old: issue.status_name || '未設定',
            new: close.name,
            old_id: issue.status_id,
            new_id: close.id,
          });
        }
        const change = {
          projectId: repoRow.project_id,
          event: close ? 'issue.updated' : 'issue.commented',
          payload: { issue_id: issue.id, issue_key: issue.issue_key, summary: issue.summary, comment: commentBody, change_log: changeLog },
        };
        const insertComment = db.insert(issueComments).values({
          issue_id: issue.id,
          content: commentBody,
          change_log_json: JSON.stringify(changeLog),
          created_at: now,
          updated_at: now,
        });
        if (close) {
          const { queued } = await commitIssueChange(env, change, [
            db.update(issues).set({ status_id: close.id, updated_at: now }).where(eq(issues.id, issue.id)),
            insertComment,
            db.insert(activities).values({
              project_id: repoRow.project_id,
              type: 2,
              issue_id: issue.id,
              // The preceding insert in this D1 batch created the comment.
              comment_id: sql`last_insert_rowid()`,
              content_json: JSON.stringify({
                issue_key: issue.issue_key,
                summary: issue.summary,
                comment: commentBody.slice(0, 140),
                change_log: changeLog,
                via: 'github',
              }),
              created_at: now,
            }),
          ]);
          dispatchProjectWebhooks(env, ctx, { ...change, payload: { ...change.payload, status_name: close.name } }, queued);
        } else {
          const { queued } = await commitIssueChange(env, change, [insertComment]);
          dispatchEvents(env, ctx, queued);
        }
      }
      return linked;
    };

    if (eventName === 'push' && Array.isArray(payload.commits)) {
      for (const c of payload.commits) {
        const msg = c.message || '';
        const commitUrl = safeGithubUrl(c.url);
        const onDefaultBranch = payload.ref === `refs/heads/${defaultBranch}`;
        const linked = await processLinkedIssues(msg, `Commit \`${(c.id || '').slice(0, 7)}\``, commitUrl, onDefaultBranch);
        const evRes = await env.DB.prepare(
          `INSERT INTO github_events (project_id, repo_id, event_type, title, body, author, url, sha, state, linked_issue_keys_json, created_at)
             VALUES (?, ?, 'push', ?, ?, ?, ?, ?, 'pushed', ?, ?)`
        )
          .bind(
            repoRow.project_id,
            repoRow.id,
            msg.split('\n')[0].slice(0, 200),
            msg,
            c.author?.name || payload.pusher?.name || 'github',
            commitUrl,
            (c.id || '').slice(0, 12),
            JSON.stringify(linked),
            nowSql()
          )
          .run();
        if (linked.length > 0 && evRes.meta.last_row_id) {
          await env.DB.batch(
            linked.map((issueKey) =>
              env.DB.prepare('INSERT OR IGNORE INTO github_event_issues (project_id, issue_key, event_id) VALUES (?, UPPER(?), ?)').bind(
                repoRow.project_id,
                issueKey,
                evRes.meta.last_row_id
              )
            )
          );
        }
        await recordActivity(env.DB, {
          projectId: repoRow.project_id,
          type: 12,
          content: {
            repo: `${owner}/${repo}`,
            branch: (payload.ref || '').replace('refs/heads/', ''),
            sha: (c.id || '').slice(0, 7),
            message: msg.split('\n')[0],
            url: commitUrl,
            linked_issues: linked,
          },
        });
        processed++;
      }
    } else if (eventName === 'pull_request' && payload.pull_request) {
      const pr = payload.pull_request;
      const action = payload.action || 'opened';
      const state = normalizePrState(pr.state, pr.merged);
      const prUrl = safeGithubUrl(pr.html_url);
      const text = `${pr.title || ''} ${pr.body || ''} ${pr.head?.ref || ''}`;
      // Later deliveries for a merged pull request (an edit, a label) only link, or they would close a reopened issue again.
      const mergedToDefaultBranch = action === 'closed' && state === 'merged' && pr.base?.ref === defaultBranch;
      const linked = await processLinkedIssues(text, `PR #${pr.number} (${state})`, prUrl, mergedToDefaultBranch);
      const evRes = await env.DB.prepare(
        `INSERT INTO github_events (project_id, repo_id, event_type, ref_number, title, body, author, url, sha, state, linked_issue_keys_json, created_at)
           VALUES (?, ?, 'pull_request', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          repoRow.project_id,
          repoRow.id,
          Number.isFinite(Number(pr.number)) ? Number(pr.number) : null,
          pr.title || '',
          (pr.body || '').slice(0, 500),
          pr.user?.login || 'github',
          prUrl,
          (pr.head?.sha || '').slice(0, 12),
          state,
          JSON.stringify(linked),
          nowSql()
        )
        .run();
      if (linked.length > 0 && evRes.meta.last_row_id) {
        await env.DB.batch(
          linked.map((issueKey) =>
            env.DB.prepare('INSERT OR IGNORE INTO github_event_issues (project_id, issue_key, event_id) VALUES (?, UPPER(?), ?)').bind(
              repoRow.project_id,
              issueKey,
              evRes.meta.last_row_id
            )
          )
        );
      }
      await recordActivity(env.DB, {
        projectId: repoRow.project_id,
        type: action === 'opened' ? 18 : 19,
        content: {
          repo: `${owner}/${repo}`,
          number: pr.number,
          title: pr.title,
          state,
          action,
          url: prUrl,
          linked_issues: linked,
        },
      });
      processed++;
    }
  }

  if (verified === 0) {
    // One answer for every delivery no secret verifies, so it does not tell an unsigned caller whether the repository is linked.
    const fromDeployment = matchedRepos.length === 0 && (await verifyHmacSha256(env.GITHUB_WEBHOOK_SECRET, rawBody, sig));
    return fromDeployment ? json({ ok: true, matched: 0 }) : error('Invalid webhook signature', 401);
  }
  return json({ ok: true, processed });
});
