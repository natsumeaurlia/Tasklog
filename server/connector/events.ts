import { sql, type SQL } from 'drizzle-orm';
import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';
import { RpcError } from '../../spec/mcp.ts';
import { recordAuditLog } from '../audit.ts';
import { randomHex } from '../auth.ts';
import type { BackgroundContext } from '../db.ts';
import { orm, rawBatchItem } from '../orm.ts';
import { mcpDeliveries } from '../schema.ts';
import { consumeRateLimit } from '../rate-limit.ts';
import type { AuthUser } from '../types.ts';
import { configured, digest, LIVE_USER, RESOURCE_PATH, sharedProject, type Connection } from './oauth.ts';
import { allowedCallback, eventOrigins, postSigned, seal, unseal, validSecret, verifyCallback } from './webhook.ts';
import type { Destination, EventEnv } from './webhook.ts';

const names = new Map([
  ['issue.created', 'プロジェクトに課題が作成されたとき。チャットからの登録も含む。'],
  ['issue.updated', '課題の状態・担当・ボール持ち・期限などが変更されたとき。この接続からの更新を除く。'],
  ['issue.commented', '課題に公開コメントだけが追加されたとき。この接続からの返信を除く。'],
]);
const DELIVERY_BATCH = 20;
const canSubscribe = `${LIVE_USER} AND p.archived=0 AND p.importing=0
  AND instr(' '||g.scope||' ',' events:subscribe ')>0 AND p.id IN (SELECT value FROM json_each(g.project_ids))
  AND (u.role='admin' OR EXISTS (SELECT 1 FROM project_members WHERE user_id=u.id AND project_id=p.id))`;
const DAY = 86400_000;
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function catalog() {
  const text = { type: 'string' };
  return [...names].map(([name, description]) => ({
    name,
    description,
    delivery: ['webhook'],
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: ['string', 'integer'],
          minimum: 1,
          description: 'list_projects のプロジェクトキーまたは ID。数字だけのキーは ID を数値で指定する。',
        },
      },
      required: ['project'],
      additionalProperties: false,
    },
    payloadSchema: {
      type: 'object',
      properties: { project: text, issue_key: text, summary: text, url: text, actor: text, changed: { type: 'array', items: text } },
      required: ['project', 'issue_key', 'summary', 'url', 'actor', 'changed'],
      additionalProperties: false,
    },
  }));
}

export async function eventRequest(env: EventEnv, grant: Connection, method: string, params: Record<string, unknown>, request: Request) {
  if (method === 'events/list') return { events: grant.projects.length && eventOrigins(env).length ? catalog() : [] };
  if (method !== 'events/subscribe' && method !== 'events/unsubscribe') throw new RpcError(-32601, 'Method not found');
  const { name, arguments: args, delivery, ttlMs } = params;
  if (
    typeof name !== 'string' ||
    !names.has(name) ||
    !record(args) ||
    Object.keys(args).length !== 1 ||
    (typeof args.project !== 'string' && (typeof args.project !== 'number' || !Number.isSafeInteger(args.project) || args.project < 1)) ||
    !record(delivery) ||
    delivery.mode !== 'webhook' ||
    typeof delivery.url !== 'string' ||
    (method === 'events/subscribe' ? !allowedCallback(env, delivery.url) : delivery.url.length > 4096)
  )
    throw new RpcError(-32602, 'Invalid event, project or webhook destination');
  // Previously subscriptions only accepted keys, including numeric ones. Keep their IDs and sealed destinations valid.
  const legacy =
    typeof args.project === 'string' && /^\d+$/.test(args.project) ? grant.projects.find((p) => p.project_key === args.project) : undefined;
  const project = sharedProject(grant.projects, String(args.project)) ?? legacy;
  if (!project) throw new RpcError(-32602, 'Project not shared');
  const key = project.project_key;
  const hash = await digest(env, JSON.stringify([grant.id, delivery.url]));
  const id = 'sub_' + (await digest(env, JSON.stringify([hash, name, key])));
  const action = method === 'events/unsubscribe' ? '課題の購読を解除' : '課題を購読';
  if (method === 'events/unsubscribe') {
    if (legacy && legacy.id !== project.id) {
      const subscribed = await env.DB.prepare(
        'SELECT 1 FROM mcp_subscriptions WHERE grant_id=? AND destination_hash=? AND name=? AND project_id=? AND expires_at>?'
      )
        .bind(grant.id, hash, name, legacy.id, Date.now())
        .first();
      if (subscribed) throw new RpcError(-32602, 'Ambiguous project. Pass the project ID from list_projects as a JSON number.');
    }
    await env.DB.prepare('DELETE FROM mcp_subscriptions WHERE id=? AND grant_id=?').bind(id, grant.id).run();
    await recordAuditLog(env.DB, { category: 'webhook', action, user: grant.user, target: name, request });
    return {};
  }
  if (!validSecret(delivery.secret) || (ttlMs != null && (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 1)))
    throw new RpcError(-32602, 'Invalid subscription parameters');
  const limit = await consumeRateLimit(env.DB, { key: 'mcp:events:' + grant.id, limit: 60, windowSec: 60 });
  if (!limit.allowed) throw new RpcError(-32000, 'Too many subscription requests');
  const now = Date.now();
  const target: Destination = { url: delivery.url, secret: delivery.secret };
  const previous = await env.DB.prepare(
    `SELECT (SELECT sealed FROM mcp_subscriptions WHERE id=? AND expires_at>?) AS sealed, max(verified_at) AS verified_at
    FROM mcp_subscriptions WHERE grant_id=? AND destination_hash=? AND verified_at>? AND expires_at>?`
  )
    .bind(id, now, grant.id, hash, now - 300_000, now)
    .first<{ sealed: string | null; verified_at: number | null }>();
  if (previous?.sealed) {
    const old = await unseal(env, id, previous.sealed);
    if (old.secret !== target.secret) {
      target.previous = old.secret;
      target.previousUntil = now + 300_000;
    } else if ((old.previousUntil ?? 0) > now) Object.assign(target, old);
  }
  if (!previous?.verified_at) await verifyCallback(env, target, id);
  const sealed = await seal(env, id, target);
  const checked = Date.now();
  const expires = checked + Math.min(typeof ttlMs === 'number' ? ttlMs : 7 * DAY, 7 * DAY);
  // Expired subscriptions lose their pending deliveries even when cron has not run yet.
  const [, saved] = await env.DB.batch([
    env.DB.prepare('DELETE FROM mcp_subscriptions WHERE id=? AND expires_at<=?').bind(id, checked),
    env.DB.prepare(
      `INSERT INTO mcp_subscriptions (id,grant_id,project_id,name,destination_hash,sealed,verified_at,expires_at)
    SELECT ?,g.id,p.id,?,?,?,?,? FROM mcp_grants g JOIN projects p ON p.id=?
    JOIN users u ON u.id=g.user_id JOIN org_settings o ON o.id=1
    WHERE g.id=? AND g.expires_at>? AND ${canSubscribe}
    ON CONFLICT(id) DO UPDATE SET sealed=excluded.sealed,verified_at=excluded.verified_at,expires_at=excluded.expires_at`
    ).bind(id, name, hash, sealed, previous?.verified_at ?? checked, expires, project.id, grant.id, checked),
  ]);
  if (!saved.meta.changes) throw new RpcError(-32602, 'Project no longer shared');
  await recordAuditLog(env.DB, { category: 'webhook', action, user: grant.user, target: key + ' / ' + name, request });
  return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
}

interface Change {
  projectId: number;
  event: string;
  actor?: { name?: string | null; connector?: AuthUser['connector'] } | null;
  payload: { issue_key: string; summary: unknown; change_log?: readonly { field: string }[] };
}

export interface QueuedEvent {
  eventId: string;
  count: number;
}

function prepareIssueEvent(env: EventEnv, change: Change | undefined, guard: SQL = sql`1`) {
  if (!change || !configured(env) || !eventOrigins(env).length) return;
  const db = orm(env.DB);
  const { projectId, event, actor, payload } = change;
  // Creation can wake the originating assistant. Only suppress its own replies and edits.
  const skipGrant = event === 'issue.created' ? null : actor?.connector?.grantId;
  const timestamp = new Date();
  const issue = payload.issue_key;
  const eventId = 'evt_' + randomHex(16);
  const data = {
    issue_key: issue,
    summary: (typeof payload.summary === 'string' ? payload.summary : '').slice(0, 240),
    actor: actor?.name ?? '',
    changed: payload.change_log?.map((c) => c.field) ?? [],
  };
  const body = JSON.stringify({ eventId, name: event, timestamp: timestamp.toISOString(), data, cursor: null });
  const insert = db.insert(mcpDeliveries).select(sql`
    SELECT s.id,${eventId},json_set(${body},'$.data.project',p.project_key,'$.data.url',
      replace(g.resource,${RESOURCE_PATH},${'/view/' + encodeURIComponent(issue)})),0,${timestamp.getTime()}
    FROM mcp_subscriptions s JOIN projects p ON p.id=s.project_id JOIN mcp_grants g ON g.id=s.grant_id
    WHERE s.project_id=${projectId} AND s.name=${event} AND s.expires_at>${timestamp.getTime()}
      AND s.grant_id IS NOT ${skipGrant ?? null} AND ${guard}`);
  return { insert, eventId };
}

// Select recipients in the very same transaction as the change, under the same write condition.
export async function commitIssueChange<const T extends readonly [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]>(
  env: EventEnv,
  change: Change | undefined,
  writes: T,
  guard?: SQL
): Promise<{ results: BatchResponse<T>; queued?: QueuedEvent }> {
  const db = orm(env.DB);
  const event = prepareIssueEvent(env, change, guard);
  if (!event) return { results: await db.batch(writes) };
  const [deliveries, ...results] = await db.batch([event.insert, ...writes]);
  return { results, queued: { eventId: event.eventId, count: deliveries.meta.changes } };
}

/** Issue creation also batches prepared D1 statements for people, diagram links and the request receipt. */
export async function commitRawIssueChange(
  env: EventEnv,
  change: Change,
  writes: D1PreparedStatement[]
): Promise<{ results: D1Result[]; queued?: QueuedEvent }> {
  const event = prepareIssueEvent(env, change);
  if (!event) return { results: await env.DB.batch(writes) };
  const [deliveries, ...results] = await env.DB.batch([rawBatchItem(env.DB, event.insert).statement, ...writes]);
  return { results, queued: { eventId: event.eventId, count: deliveries.meta.changes } };
}

export function dispatchEvents(env: EventEnv, ctx: BackgroundContext, queued?: QueuedEvent) {
  if (!queued?.count) return;
  const send = async () => {
    for (let i = 0; i < queued.count; i += DELIVERY_BATCH) await deliverPending(env, queued.eventId);
  };
  const work = send().catch((err: unknown) => console.error('Tasklog MCP event failed:', err instanceof Error ? err.name : 'Error'));
  ctx?.waitUntil(work);
}

// Take a short lease per delivery. Check current membership and the grant again, including on a scheduled retry.
async function deliverPending(env: EventEnv, eventId?: string) {
  if (!configured(env)) return;
  const now = Date.now();
  const lease = now + 60_000;
  const rows = await env.DB.prepare(
    `UPDATE mcp_deliveries SET due_at=? WHERE rowid IN
    (SELECT rowid FROM mcp_deliveries WHERE due_at<=? ${eventId ? 'AND event_id=? AND attempts=0' : ''} ORDER BY due_at LIMIT ${DELIVERY_BATCH})
    RETURNING subscription_id,event_id,attempts+1 AS attempt`
  )
    .bind(lease, now, ...(eventId ? [eventId] : []))
    .all<{ subscription_id: string; event_id: string; attempt: number }>();
  await Promise.all(
    rows.results.map(async (row) => {
      const id = row.subscription_id;
      const sub = await env.DB.prepare(
        `SELECT d.body,s.sealed FROM mcp_deliveries d JOIN mcp_subscriptions s ON s.id=d.subscription_id
      JOIN mcp_grants g ON g.id=s.grant_id
      JOIN users u ON u.id=g.user_id JOIN org_settings o ON o.id=1 JOIN projects p ON p.id=s.project_id
      WHERE d.subscription_id=? AND d.event_id=? AND d.due_at=? AND s.expires_at>? AND g.expires_at>? AND ${canSubscribe}`
      )
        .bind(id, row.event_id, lease, now, now)
        .first<{ sealed: string; body: string }>();
      let done = !sub;
      if (sub) {
        try {
          const target = await unseal(env, id, sub.sealed);
          const response = await postSigned(env, target, id, row.event_id, sub.body);
          // Only transient errors are retryable. A gone or oversized delivery is final.
          done = response.ok || (response.status < 500 && ![408, 425, 429].includes(response.status));
          await response.body?.cancel();
        } catch (err) {
          console.warn('MCP event delivery failed', row.event_id, err instanceof Error ? err.name : 'Error');
        }
      }
      if (!done && row.attempt >= 3) console.warn('MCP event retries exhausted', row.event_id);
      if (done || row.attempt >= 3)
        await env.DB.prepare('DELETE FROM mcp_deliveries WHERE subscription_id=? AND event_id=? AND due_at=?')
          .bind(id, row.event_id, lease)
          .run();
      else
        await env.DB.prepare('UPDATE mcp_deliveries SET due_at=?, attempts=? WHERE subscription_id=? AND event_id=? AND due_at=?')
          .bind(Date.now() + 300_000 * 2 ** (row.attempt - 1), row.attempt, id, row.event_id, lease)
          .run();
    })
  );
}

export async function retryEvents(env: EventEnv) {
  if (!configured(env)) return;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM mcp_grants WHERE expires_at<=?').bind(now),
    env.DB.prepare('DELETE FROM mcp_subscriptions WHERE expires_at<=?').bind(now),
  ]);
  await deliverPending(env);
}
