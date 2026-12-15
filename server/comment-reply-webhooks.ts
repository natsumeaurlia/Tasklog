import { sql, type SQL } from 'drizzle-orm';
import type { BackgroundContext } from './db.ts';
import { orm } from './orm.ts';
import { pendingReplyWebhooks } from './schema.ts';
import type { AuthUser, Env, ProjectWebhookRow } from './types.ts';
import { deliverSingleWebhook } from './webhooks.ts';

const subscribed = `h.active = 1 AND EXISTS (
  SELECT 1 FROM json_each(CASE WHEN json_valid(h.events_json) THEN h.events_json ELSE '[]' END)
  WHERE value IN ('*', 'issue.commented')
)`;

/** Capture just the subscriptions active when the public reply commits. */
export function queueReplyWebhooks(db: D1Database, projectId: number, replyId: SQL, guard: SQL) {
  return orm(db).insert(pendingReplyWebhooks).select(sql`
    SELECT ${replyId}, h.id, 0 FROM project_webhooks h
    WHERE h.project_id = ${projectId} AND ${sql.raw(subscribed)} AND ${guard}`);
}

/** Both the first request and an HTTP retry can start work that was interrupted after commit. */
export async function dispatchReplyWebhooks(env: Env, ctx: BackgroundContext, replyId: number, actor: AuthUser) {
  const now = Date.now();
  const lease = now + 60_000;
  const [claimed, hooks] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE pending_reply_webhooks SET lease_until = ?
      WHERE reply_id = ? AND lease_until <= ? RETURNING webhook_id`
    ).bind(lease, replyId, now),
    env.DB.prepare(
      `SELECT h.*, p.project_key, p.name AS project_name, i.id AS issue_id, i.issue_key, i.summary,
        s.name AS status_name, c.content
      FROM pending_reply_webhooks w JOIN project_webhooks h ON h.id = w.webhook_id
      JOIN issue_comments c ON c.id = w.reply_id AND c.is_internal = 0 AND c.created_by = ?
      JOIN issues i ON i.id = c.issue_id AND i.project_id = h.project_id
      JOIN projects p ON p.id = h.project_id LEFT JOIN statuses s ON s.id = i.status_id
      WHERE w.reply_id = ? AND ${subscribed}`
    ).bind(actor.id, replyId),
  ]);
  if (!claimed.results.length) return;
  type Hook = ProjectWebhookRow & {
    project_key: string;
    project_name: string;
    issue_id: number;
    issue_key: string;
    summary: string;
    status_name: string | null;
    content: string;
  };
  const active = new Map((hooks.results as Hook[]).map((h) => [h.id, h]));
  const work = Promise.all(
    (claimed.results as { webhook_id: number }[]).map(async ({ webhook_id }) => {
      const hook = active.get(webhook_id);
      if (hook) {
        await deliverSingleWebhook(env, hook, {
          event: 'issue.commented',
          project: { id: hook.project_id, project_key: hook.project_key, name: hook.project_name },
          actor,
          payload: {
            issue_id: hook.issue_id,
            issue_key: hook.issue_key,
            summary: hook.summary,
            change_log: [],
            status_name: hook.status_name ?? '未設定',
            comment: hook.content,
          },
        });
      }
      // The ordinary webhook delivery log owns the outcome of an attempted request, including errors.
      await env.DB.prepare('DELETE FROM pending_reply_webhooks WHERE reply_id = ? AND webhook_id = ? AND lease_until = ?')
        .bind(replyId, webhook_id, lease)
        .run();
    })
  );
  if (ctx?.waitUntil) ctx.waitUntil(work);
  else await work;
}
