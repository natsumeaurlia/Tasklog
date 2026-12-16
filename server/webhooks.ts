import { and, desc, eq, exists, gte, lt, lte, sql } from 'drizzle-orm';
import { hmacSha256Hex } from './auth.ts';
import { dispatchEvents, type QueuedEvent } from './connector/events.ts';
import { asText, nowSql, safeJsonParse } from './http.ts';
import { orm } from './orm.ts';
import { DEFAULT_EVENTS, isValidHttpUrl } from './project-webhooks.ts';
import { pendingReplyWebhooks, projects, projectWebhooks, webhookDeliveries } from './schema.ts';
import type { BackgroundContext } from './db.ts';
import type { Env, ProjectRow, ProjectWebhookRow } from './types.ts';

export type WebhookProject = Pick<ProjectRow, 'id' | 'project_key' | 'name'> | null | undefined;

/** A signed-in user, or a bare display name for actors without an account such as inbound email senders. */
export type WebhookActor = { id?: number; user_id?: string; name?: string | null } | null | undefined;

/** Event payloads are free-form per event type and forwarded to the receiver as-is. */
export type WebhookEventPayload = Record<string, unknown>;

export interface WebhookEvent {
  event: string;
  project: WebhookProject;
  actor: WebhookActor;
  payload: WebhookEventPayload | null | undefined;
}

export interface WebhookDeliveryResult {
  webhook_id: number;
  status_code: number;
  ok: boolean;
  response_excerpt: string;
  duration_ms: number;
}

const WEBHOOK_TIMEOUT_MS = 8000;

const EVENT_LABELS: Record<string, string> = {
  'issue.created': '課題を追加しました',
  'issue.updated': '課題を更新しました',
  'issue.commented': '課題にコメントしました',
  'issue.deleted': '課題を削除しました',
  'wiki.created': 'Wikiを追加しました',
  'wiki.updated': 'Wikiを更新しました',
  'file.uploaded': '共有ファイルをアップロードしました',
  'webhook.test': 'テスト通知を送信しました',
};

/** Escapes user-controlled text for Slack mrkdwn so `<...>` links/mentions and `&` are not interpreted. */
function escapeSlackMrkdwn(text: unknown): string {
  return asText(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildPayload(
  format: string,
  { event, project, actor, payload, appUrl }: WebhookEvent & { appUrl: string }
): Record<string, unknown> {
  const baseUrl = String(appUrl || '').replace(/\/$/, '');
  const label = EVENT_LABELS[event] || event;
  const actorName = actor?.name || 'Tasklog';
  const issueKey = asText(payload?.issue_key);
  const wikiName = asText(payload?.wiki_name);
  const summary = asText(payload?.summary) || asText(payload?.title) || wikiName || asText(payload?.filename);
  const comment = asText(payload?.comment);
  const statusName = asText(payload?.status_name);
  const description = asText(payload?.description);
  const targetUrl = issueKey
    ? `${baseUrl}/view/${issueKey}`
    : wikiName
      ? `${baseUrl}/projects/${project?.project_key || ''}/wiki?page=${encodeURIComponent(wikiName)}`
      : `${baseUrl}/projects/${project?.project_key || ''}`;

  if (format === 'slack') {
    const safeProjKey = escapeSlackMrkdwn(project?.project_key || '');
    const safeActor = escapeSlackMrkdwn(actorName);
    const safeSummary = escapeSlackMrkdwn(summary).replace(/[\r\n]+/g, ' ');
    const safeIssueKey = escapeSlackMrkdwn(issueKey);
    const titleLine = issueKey
      ? `[${safeProjKey}] ${safeActor} が${label}: <${targetUrl}|${safeIssueKey} ${safeSummary}>`
      : `[${safeProjKey}] ${safeActor} が${label}: ${safeSummary}`;
    const lines = [titleLine];
    if (statusName) lines.push(`状態: *${escapeSlackMrkdwn(statusName)}*`);
    if (comment) lines.push(`> ${escapeSlackMrkdwn(comment.slice(0, 300))}`);
    return {
      text: lines.join('\n'),
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text: lines.join('\n') },
        },
      ],
    };
  }

  if (format === 'discord') {
    const colorMap: Record<string, number> = {
      'issue.created': 0x30a46c,
      'issue.updated': 0x3e63dd,
      'issue.commented': 0x0d9488,
      'issue.deleted': 0xd9383a,
      'wiki.created': 0x7b639b,
      'wiki.updated': 0x7b639b,
      'file.uploaded': 0xd48244,
      'webhook.test': 0x4655c4,
    };
    return {
      content: `[${project?.project_key || 'TASKLOG'}] ${actorName} が${label}`,
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: issueKey ? `${issueKey} ${summary}` : summary || label,
          url: targetUrl.startsWith('http') ? targetUrl : undefined,
          description: comment ? comment.slice(0, 500) : description ? description.slice(0, 300) : undefined,
          color: colorMap[event] || 0x4655c4,
          footer: { text: `Tasklog • ${project?.name || ''}` },
          timestamp: new Date().toISOString(),
        },
      ],
    };
  }

  // Default: structured JSON payload
  return {
    event,
    timestamp: new Date().toISOString(),
    project: project ? { id: project.id, projectKey: project.project_key, name: project.name } : null,
    createdUser: actor ? { id: actor.id, userId: actor.user_id, name: actor.name } : null,
    content: payload || {},
    url: targetUrl,
  };
}

type ReplyDelivery = { id: string; replyId: number; lease: number };

function pendingDelivery(webhookId: number, delivery: ReplyDelivery, exhausted = false) {
  return and(
    eq(pendingReplyWebhooks.reply_id, delivery.replyId),
    eq(pendingReplyWebhooks.webhook_id, webhookId),
    eq(pendingReplyWebhooks.delivery_id, delivery.id),
    eq(pendingReplyWebhooks.lease_until, delivery.lease),
    exhausted ? and(gte(pendingReplyWebhooks.attempts, 3), lte(pendingReplyWebhooks.lease_until, Date.now())) : undefined
  );
}

export async function deliverSingleWebhook(
  env: Pick<Env, 'DB' | 'APP_URL'>,
  webhook: ProjectWebhookRow,
  { event, project, actor, payload }: WebhookEvent,
  delivery?: ReplyDelivery,
  requireHttps = false
): Promise<WebhookDeliveryResult> {
  const started = Date.now();
  const bodyObj = buildPayload(webhook.payload_format, {
    event,
    project,
    actor,
    payload,
    appUrl: env.APP_URL || '',
  });
  let bodyStr = JSON.stringify(bodyObj);
  const expired = { webhook_id: webhook.id, status_code: 0, ok: false, response_excerpt: '配信の確保が失効しました', duration_ms: 0 };
  if (delivery) {
    // Pin the complete signed message (including the timestamp) to this delivery ID before its first POST.
    const rows = await orm(env.DB)
      .update(pendingReplyWebhooks)
      .set({ request_body: sql`coalesce(${pendingReplyWebhooks.request_body}, ${bodyStr})`, posted_content: null })
      .where(pendingDelivery(webhook.id, delivery))
      .returning({ body: pendingReplyWebhooks.request_body });
    const prepared = rows.at(0);
    if (!prepared?.body) return expired;
    bodyStr = prepared.body;
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': 'Tasklog-Webhook/2.0',
    'X-Tasklog-Event': event,
  };
  if (delivery) headers['X-Tasklog-Delivery'] = delivery.id;
  if (webhook.secret) {
    const sig = await hmacSha256Hex(webhook.secret, bodyStr);
    headers['X-Tasklog-Signature-256'] = `sha256=${sig}`;
  }

  let statusCode = 0;
  let ok = false;
  let excerpt = '';
  if (!isValidHttpUrl(webhook.url) || (requireHttps && new URL(webhook.url).protocol !== 'https:')) {
    excerpt = '許可されていないWebhook URLです';
  } else {
    // Signing may yield while a subscription changes. Its trigger revokes the old claim.
    if (delivery) {
      const owned = await orm(env.DB)
        .select({ id: pendingReplyWebhooks.delivery_id })
        .from(pendingReplyWebhooks)
        .where(pendingDelivery(webhook.id, delivery))
        .get();
      if (!owned || delivery.lease - Date.now() < WEBHOOK_TIMEOUT_MS) return expired;
    }
    try {
      const res = await fetch(webhook.url, {
        method: 'POST',
        headers,
        body: bodyStr,
        redirect: 'manual',
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      statusCode = res.status;
      await res.body?.cancel().catch(() => {});
      if (res.status >= 300 && res.status < 400) {
        ok = false;
        excerpt = `リダイレクトは許可されていません (HTTP ${res.status})`;
      } else {
        ok = res.ok;
        excerpt = `HTTP ${statusCode}${res.statusText ? ` ${res.statusText}` : ''}`.slice(0, 240);
      }
    } catch (err) {
      excerpt = String((err as Error | undefined)?.message || 'Network error').slice(0, 240);
    }
  }
  const result = { webhook_id: webhook.id, status_code: statusCode, ok, response_excerpt: excerpt, duration_ms: Date.now() - started };
  await recordWebhookDelivery(env.DB, event, result, delivery);
  return result;
}

export async function recordWebhookDelivery(
  d1: D1Database,
  event: string,
  { webhook_id: webhookId, status_code: statusCode, ok, response_excerpt: excerpt, duration_ms: durationMs }: WebhookDeliveryResult,
  delivery?: ReplyDelivery & { exhausted?: boolean }
) {
  const now = nowSql();
  const db = orm(d1);
  const owner = delivery ? pendingDelivery(webhookId, delivery, delivery.exhausted) : undefined;
  const allowed = owner ? exists(db.select({ id: pendingReplyWebhooks.delivery_id }).from(pendingReplyWebhooks).where(owner)) : sql`1`;
  const fiftieth = db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.webhook_id, webhookId))
    .orderBy(desc(webhookDeliveries.id))
    .limit(1)
    .offset(49);
  // A stale sender must not overwrite the outcome recorded by its successor.
  try {
    await db.batch([
      db
        .update(projectWebhooks)
        .set({ last_status: statusCode, last_error: ok ? '' : excerpt, last_triggered_at: now })
        .where(and(eq(projectWebhooks.id, webhookId), allowed)),
      db.insert(webhookDeliveries).select(sql`SELECT NULL, ${webhookId}, ${event}, ${statusCode}, ${Number(ok)},
        ${excerpt}, ${durationMs}, ${now}, ${delivery?.id ?? null} WHERE ${allowed}`),
      db
        .delete(webhookDeliveries)
        .where(and(eq(webhookDeliveries.webhook_id, webhookId), lt(webhookDeliveries.id, sql`coalesce(${fiftieth}, 0)`), allowed)),
      ...(owner ? [db.delete(pendingReplyWebhooks).where(owner)] : []),
    ]);
  } catch (err) {
    console.error('Failed to record webhook delivery:', err);
  }
}

type ProjectWebhookInput = { projectId: number; event: string; actor?: WebhookActor; requireHttps?: boolean } & (
  { payload?: WebhookEventPayload; payloads?: never } | { payloads: WebhookEventPayload[]; payload?: never }
);

/** Returns delivery outcomes to callers that must distinguish an unknown result from a successful send. */
export async function deliverProjectWebhooks(
  env: Pick<Env, 'DB' | 'APP_URL'>,
  { projectId, event, actor = null, payload, payloads = [payload ?? {}], requireHttps = false }: ProjectWebhookInput,
  beforeDelivery?: () => Promise<void>
): Promise<WebhookDeliveryResult[]> {
  // A bulk action still sends one delivery per affected issue, but reads the
  // active subscriptions and project once, including when there are no hooks.
  const subscribed = async () => {
    const hooks = await orm(env.DB)
      .select({ hook: projectWebhooks, project: { id: projects.id, project_key: projects.project_key, name: projects.name } })
      .from(projectWebhooks)
      .innerJoin(projects, eq(projects.id, projectWebhooks.project_id))
      .where(and(eq(projectWebhooks.project_id, projectId), eq(projectWebhooks.active, 1)));
    return hooks.filter(({ hook }) => {
      const events = safeJsonParse(hook.events_json, []);
      return events.includes('*') || events.includes(event);
    });
  };
  let matched = await subscribed();
  if (matched.length === 0) return [];
  if (beforeDelivery) {
    const destinations = new Map(matched.map(({ hook }) => [hook.id, hook.url]));
    await beforeDelivery();
    matched = (await subscribed()).filter(({ hook }) => destinations.get(hook.id) === hook.url);
  }
  return Promise.all(
    payloads.flatMap((data) =>
      matched.map(({ hook, project }) => deliverSingleWebhook(env, hook, { event, project, actor, payload: data }, undefined, requireHttps))
    )
  );
}

/**
 * Dispatches all active project webhooks subscribed to `event`.
 * Runs via `ctx.waitUntil` when available so API latency stays low on Cloudflare Workers.
 */
export function dispatchProjectWebhooks(
  env: Pick<Env, 'DB' | 'APP_URL'>,
  ctx: BackgroundContext,
  input: ProjectWebhookInput,
  queued?: QueuedEvent
): void {
  dispatchEvents(env, ctx, queued);
  const work = deliverProjectWebhooks(env, input).catch((err: unknown) => {
    console.error('dispatchProjectWebhooks error:', err);
  });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(work);
  }
}

/** The events a webhook subscribes to, from a request: one or more of `DEFAULT_EVENTS`, or an error message. */
export function parseWebhookEvents(raw: unknown): { events: string[]; error: null } | { events: null; error: string } {
  if (!Array.isArray(raw)) return { events: null, error: 'events はイベント名の配列で指定してください' };
  const events = [...new Set(raw.map(String))];
  const unknown = events.find((e) => !DEFAULT_EVENTS.includes(e));
  if (unknown) return { events: null, error: `通知できないイベントです: ${unknown}` };
  if (events.length === 0) return { events: null, error: '通知するイベントを1つ以上選択してください' };
  return { events, error: null };
}
