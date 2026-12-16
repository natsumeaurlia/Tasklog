import { sql, type SQL } from 'drizzle-orm';
import type { BackgroundContext } from './db.ts';
import { waitForDeliveries } from './deliveries.ts';
import { orm } from './orm.ts';
import { pendingReplyWebhooks } from './schema.ts';
import type { Env, ProjectWebhookRow } from './types.ts';
import { deliverSingleWebhook, recordWebhookDelivery } from './webhooks.ts';

const subscribed = `h.active = 1 AND EXISTS (
  SELECT 1 FROM json_each(CASE WHEN json_valid(h.events_json) THEN h.events_json ELSE '[]' END)
  WHERE value IN ('*', 'issue.commented')
)`;

/** Capture the posted text and active subscriptions in the same batch as the public reply. */
export function queueReplyWebhooks(db: D1Database, projectId: number, replyId: SQL, content: string, guard: SQL) {
  return orm(db).insert(pendingReplyWebhooks).select(sql`
    SELECT ${replyId}, h.id, 0, lower(hex(randomblob(16))), 0, NULL, ${content} FROM project_webhooks h
    WHERE h.project_id = ${projectId} AND ${sql.raw(subscribed)} AND ${guard}`);
}

type Hook = ProjectWebhookRow & {
  project_key: string;
  project_name: string;
  issue_id: number;
  issue_key: string;
  summary: string;
  status_name: string | null;
  content: string;
  reply_id: number;
  delivery_id: string;
  actor_id: number | null;
  user_id: string | null;
  actor_name: string | null;
};

/** The scheduled worker and HTTP retries use the same exclusive claim. */
export async function dispatchReplyWebhooks(env: Env, ctx: BackgroundContext, replyId?: number) {
  const now = Date.now();
  const lease = now + 60_000;
  const [claimed, hooks, exhausted] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE pending_reply_webhooks SET lease_until = ?, attempts = attempts + 1
       WHERE rowid IN (
         SELECT rowid FROM pending_reply_webhooks
         WHERE lease_until <= ? AND attempts < 3 ${replyId === undefined ? '' : 'AND reply_id = ?'}
         ORDER BY lease_until, rowid LIMIT 20
       ) RETURNING reply_id, webhook_id, delivery_id`
    ).bind(lease, now, ...(replyId === undefined ? [] : [replyId])),
    env.DB.prepare(
      `SELECT h.*, p.project_key, p.name AS project_name, i.id AS issue_id, i.issue_key, i.summary,
        s.name AS status_name, coalesce(w.posted_content, c.content) AS content, w.reply_id, w.delivery_id, u.id AS actor_id, u.user_id, u.name AS actor_name
      FROM pending_reply_webhooks w JOIN project_webhooks h ON h.id = w.webhook_id
      JOIN issue_comments c ON c.id = w.reply_id AND c.is_internal = 0
      LEFT JOIN users u ON u.id = c.created_by
      JOIN issues i ON i.id = c.issue_id AND i.project_id = h.project_id
      JOIN projects p ON p.id = h.project_id LEFT JOIN statuses s ON s.id = i.status_id
      WHERE w.lease_until = ? AND ${subscribed}`
    ).bind(lease),
    env.DB.prepare(
      `SELECT reply_id, webhook_id, delivery_id, lease_until FROM pending_reply_webhooks
       WHERE lease_until <= ? AND attempts >= 3 ${replyId === undefined ? '' : 'AND reply_id = ?'}
       ORDER BY lease_until, rowid LIMIT 20`
    ).bind(now, ...(replyId === undefined ? [] : [replyId])),
  ]);
  type Claim = { reply_id: number; webhook_id: number; delivery_id: string };
  await waitForDeliveries(
    (exhausted.results as (Claim & { lease_until: number })[]).map((row) =>
      recordWebhookDelivery(
        env.DB,
        'issue.commented',
        {
          webhook_id: row.webhook_id,
          status_code: 0,
          ok: false,
          duration_ms: 0,
          response_excerpt: '配信結果不明（3回の処理が中断）',
        },
        { id: row.delivery_id, replyId: row.reply_id, lease: row.lease_until, exhausted: true }
      )
    )
  );
  if (!claimed.results.length) return;
  const active = new Map((hooks.results as Hook[]).map((h) => [h.delivery_id, h]));
  const work = waitForDeliveries(
    (claimed.results as Claim[]).map(async (row) => {
      const hook = active.get(row.delivery_id);
      if (!hook) {
        await env.DB.prepare('DELETE FROM pending_reply_webhooks WHERE reply_id = ? AND webhook_id = ? AND lease_until = ?')
          .bind(row.reply_id, row.webhook_id, lease)
          .run();
        return;
      }
      await deliverSingleWebhook(
        env,
        hook,
        {
          event: 'issue.commented',
          project: { id: hook.project_id, project_key: hook.project_key, name: hook.project_name },
          actor: hook.actor_id === null ? null : { id: hook.actor_id, user_id: hook.user_id ?? undefined, name: hook.actor_name },
          payload: {
            issue_id: hook.issue_id,
            issue_key: hook.issue_key,
            summary: hook.summary,
            change_log: [],
            status_name: hook.status_name ?? '未設定',
            comment: hook.content,
            comment_id: hook.reply_id,
          },
        },
        { id: hook.delivery_id, replyId: hook.reply_id, lease }
      );
    })
  );
  if (ctx?.waitUntil) ctx.waitUntil(work);
  else await work;
}
