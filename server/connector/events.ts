import { RpcError } from '../../spec/mcp.ts';
import { recordAuditLog } from '../audit.ts';
import { randomHex } from '../auth.ts';
import { consumeRateLimit } from '../rate-limit.ts';
import type { AuthUser } from '../types.ts';
import { configured, digest, LIVE_USER, sharedProject, type Connection } from './oauth.ts';
import { allowedCallback, postSigned, seal, unseal, validSecret, verifyCallback } from './webhook.ts';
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
  if (method === 'events/list') return { events: grant.projects.length ? catalog() : [] };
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
    !allowedCallback(env, delivery.url)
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
  const expires = now + Math.min(typeof ttlMs === 'number' ? ttlMs : 7 * DAY, 7 * DAY);
  const target: Destination = { url: delivery.url, secret: delivery.secret };
  const previous = await env.DB.prepare('SELECT sealed FROM mcp_subscriptions WHERE id=? AND expires_at>?')
    .bind(id, now)
    .first<{ sealed: string }>();
  if (previous) {
    const old = await unseal(env, id, previous.sealed);
    if (old.secret !== target.secret) {
      target.previous = old.secret;
      target.previousUntil = now + 300_000;
    } else if ((old.previousUntil ?? 0) > now) Object.assign(target, old);
  }
  const cached = await env.DB.prepare(
    'SELECT verified_at FROM mcp_subscriptions WHERE grant_id=? AND destination_hash=? AND verified_at>? AND expires_at>? LIMIT 1'
  )
    .bind(grant.id, hash, now - 300_000, now)
    .first<{ verified_at: number }>();
  if (!cached) await verifyCallback(env, target, id);
  // Callback verification may complete after the user changed the shared projects.
  const saved = await env.DB.prepare(
    `INSERT INTO mcp_subscriptions (id,grant_id,project_id,name,destination_hash,sealed,verified_at,expires_at)
    SELECT ?,g.id,p.id,?,?,?,?,? FROM mcp_grants g JOIN projects p ON p.id=?
    JOIN users u ON u.id=g.user_id JOIN org_settings o ON o.id=1
    WHERE g.id=? AND g.expires_at>? AND ${canSubscribe}
    ON CONFLICT(id) DO UPDATE SET sealed=excluded.sealed,verified_at=excluded.verified_at,expires_at=excluded.expires_at
    RETURNING id`
  )
    .bind(id, name, hash, await seal(env, id, target), cached?.verified_at ?? now, expires, project.id, grant.id, Date.now())
    .first();
  if (!saved) throw new RpcError(-32602, 'Project no longer shared');
  await recordAuditLog(env.DB, { category: 'webhook', action, user: grant.user, target: key + ' / ' + name, request });
  return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
}

interface Change {
  projectId: number;
  event: string;
  actor?: { name?: string | null; connector?: AuthUser['connector'] } | null;
  payload?: Record<string, unknown>;
}

export async function enqueueEvents(env: EventEnv, change: Change) {
  const { projectId, event, actor, payload } = change;
  if (!configured(env) || !names.has(event) || !payload || typeof payload.issue_key !== 'string') return;
  // Creation can wake the originating assistant. Only suppress its own replies and edits.
  const skipGrant = event === 'issue.created' ? null : actor?.connector?.grantId;
  const timestamp = new Date();
  const subscriptions = await env.DB.prepare(
    `SELECT s.id,p.project_key,g.resource FROM mcp_subscriptions s
    JOIN projects p ON p.id=s.project_id JOIN mcp_grants g ON g.id=s.grant_id
    WHERE s.project_id=? AND s.name=? AND s.expires_at>? AND s.grant_id IS NOT ?`
  )
    .bind(projectId, event, timestamp.getTime(), skipGrant ?? null)
    .all<{ id: string; project_key: string; resource: string }>();
  if (!subscriptions.results.length) return;
  const issue = payload.issue_key;
  const eventId = 'evt_' + randomHex(16);
  const changes: unknown[] = Array.isArray(payload.change_log) ? payload.change_log : [];
  const changed = changes.flatMap((c) => (record(c) && typeof c.field === 'string' ? [c.field] : []));
  const statements = subscriptions.results.map((s) => {
    const data = {
      project: s.project_key,
      issue_key: issue,
      summary: (typeof payload.summary === 'string' ? payload.summary : '').slice(0, 240),
      url: new URL('/view/' + encodeURIComponent(issue), s.resource).href,
      actor: actor?.name ?? '',
      changed,
    };
    const body = JSON.stringify({ eventId, name: event, timestamp: timestamp.toISOString(), data, cursor: null });
    return env.DB.prepare(
      'INSERT INTO mcp_deliveries (subscription_id,event_id,body,due_at) SELECT id,?,?,? FROM mcp_subscriptions WHERE id=?'
    ).bind(eventId, body, timestamp.getTime(), s.id);
  });
  await env.DB.batch(statements);
  for (let i = 0; i < statements.length; i += DELIVERY_BATCH) await deliverPending(env, eventId);
}

// Take a short lease per delivery. Check current membership and the grant again, including on a scheduled retry.
export async function deliverPending(env: EventEnv, eventId?: string) {
  if (!configured(env)) return;
  const now = Date.now();
  const rows = await env.DB.prepare(
    `UPDATE mcp_deliveries SET due_at=?, attempts=attempts+1 WHERE rowid IN
    (SELECT rowid FROM mcp_deliveries WHERE due_at<=? AND attempts<3 ${eventId ? 'AND event_id=? AND attempts=0' : ''} ORDER BY due_at LIMIT ${DELIVERY_BATCH})
    RETURNING subscription_id,event_id,body,attempts`
  )
    .bind(now + 60_000, now, ...(eventId ? [eventId] : []))
    .all<{ subscription_id: string; event_id: string; body: string; attempts: number }>();
  await Promise.all(
    rows.results.map(async (row) => {
      const id = row.subscription_id;
      const sub = await env.DB.prepare(
        `SELECT s.sealed FROM mcp_subscriptions s JOIN mcp_grants g ON g.id=s.grant_id
      JOIN users u ON u.id=g.user_id JOIN org_settings o ON o.id=1 JOIN projects p ON p.id=s.project_id
      WHERE s.id=? AND s.expires_at>? AND g.expires_at>? AND ${canSubscribe}`
      )
        .bind(id, now, now)
        .first<{ sealed: string }>();
      let done = !sub;
      if (sub) {
        try {
          const target = await unseal(env, id, sub.sealed);
          const response = await postSigned(env, target, id, row.event_id, row.body);
          // Only transient errors are retryable. A gone or oversized delivery is final.
          done = response.ok || (response.status < 500 && ![408, 425, 429].includes(response.status));
          await response.body?.cancel();
        } catch (err) {
          console.warn('MCP event delivery failed', row.event_id, err instanceof Error ? err.name : 'Error');
        }
      }
      if (!done && row.attempts >= 3) console.warn('MCP event retries exhausted', row.event_id);
      if (done || row.attempts >= 3)
        await env.DB.prepare('DELETE FROM mcp_deliveries WHERE subscription_id=? AND event_id=?').bind(id, row.event_id).run();
      else
        await env.DB.prepare('UPDATE mcp_deliveries SET due_at=? WHERE subscription_id=? AND event_id=? AND attempts=?')
          .bind(Date.now() + 300_000 * 2 ** (row.attempts - 1), id, row.event_id, row.attempts)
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
    env.DB.prepare('DELETE FROM mcp_deliveries WHERE attempts>=3 AND due_at<=?').bind(now),
  ]);
  await deliverPending(env);
}
