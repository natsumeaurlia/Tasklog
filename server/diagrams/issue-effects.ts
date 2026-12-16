import { claimInlineAttachments } from '../files.ts';
import { notifyNewIssue, type NewIssuePlan } from '../issues.ts';
import { reindexIssue } from '../jp-search.ts';
import type { AuthUser, Env } from '../types.ts';
import { deliverProjectWebhooks } from '../webhooks.ts';

type Actor = Pick<AuthUser, 'id' | 'user_id' | 'name'>;
type Payloads = {
  search: null;
  attachments: { userId: number; projectId: number; hasFiles: boolean };
  notify: { actor: Actor; projectId: number; plan: NewIssuePlan; explicit: number[]; origin: string; activityId: number };
  webhook: { actor: Actor; projectId: number; issueKey: string; summary: string; description: string };
};
type Effect = keyof Payloads;
type Job = { event_id: string; issue_id: number; effect: Effect; attempts: number; payload_json: string | null };

/** One event per actor/request, one durable row per effect. No request or credential headers are retained. */
export function issueEffectWrites(
  db: D1Database,
  eventId: string,
  plan: NewIssuePlan,
  projectId: number,
  { id, user_id, name }: AuthUser,
  explicit: number[],
  origin: string
): D1PreparedStatement[] {
  const { issueKey, summary, description } = plan;
  const actor = { id, user_id, name };
  const enqueue = <K extends Effect>(effect: K, payload: Payloads[K]) =>
    db
      .prepare(
        `INSERT INTO diagram_effects (event_id,issue_id,effect,state,payload_json)
     SELECT ?1,i.id,?2,'pending',CASE WHEN ?2='notify' THEN json_set(?3, '$.activityId',
        (SELECT a.id FROM activities a WHERE a.issue_id=i.id AND a.type=1 ORDER BY a.id DESC LIMIT 1)) ELSE ?3 END
     FROM issues i WHERE i.issue_key=?4`
      )
      .bind(eventId, effect, JSON.stringify(payload), issueKey);
  return [
    enqueue('search', null),
    enqueue('attachments', { userId: id, projectId, hasFiles: description.includes('/api/attachments/') }),
    enqueue('notify', { actor, projectId, plan, explicit, origin, activityId: 0 }),
    enqueue('webhook', { actor, projectId, issueKey, summary, description: description.slice(0, 500) }),
  ];
}

async function applyEffect(env: Env, { issue_id: issueId, effect, payload_json, event_id: eventId, attempts }: Job) {
  const beforeDelivery = async () => {
    const result = await env.DB.prepare(
      `UPDATE diagram_effects SET state='uncertain', retry_after=NULL
       WHERE event_id=? AND effect=? AND state='pending' AND attempts=?`
    )
      .bind(eventId, effect, attempts)
      .run();
    if (result.meta.changes !== 1) throw new Error('Delivery lease lost');
  };
  if (effect === 'search') {
    // Re-read the latest description and visible comments, including edits since the first attempt.
    await reindexIssue(env.DB, issueId);
    return true;
  }
  if (!payload_json) throw new Error('Missing issue effect payload');
  if (effect === 'attachments') {
    const input = JSON.parse(payload_json) as Payloads['attachments'];
    if (input.hasFiles === false) return true;
    const current = await env.DB.prepare('SELECT description FROM issues WHERE id=?').bind(issueId).first<{ description: string | null }>();
    if (!current) return true;
    await claimInlineAttachments(env.DB, { ...input, text: current.description ?? '', issueId });
    return true;
  }
  if (effect === 'notify') {
    const { actor, projectId, activityId, origin, plan, explicit } = JSON.parse(payload_json) as Payloads['notify'];
    const outcomes = await notifyNewIssue(env, null, actor, projectId, issueId, activityId, origin, plan, explicit, beforeDelivery);
    return outcomes.every((r) => 'skipped' in r || r.sent);
  }
  const { actor, projectId, issueKey, summary, description } = JSON.parse(payload_json) as Payloads['webhook'];
  const outcomes = await deliverProjectWebhooks(
    env,
    {
      actor,
      projectId,
      event: 'issue.created',
      requireHttps: true,
      payload: { issue_id: issueId, issue_key: issueKey, summary, description },
    },
    beforeDelivery
  );
  return outcomes.every((r) => r.ok);
}

/**
 * The initial request, an ACK retry and the existing hourly maintenance tick can race.
 * Local upserts have a reclaimable lease. A sender marks the result uncertain *before* sending:
 * a provider may accept the message even if the Worker dies before recording completion.
 */
export async function runDiagramIssueEffects(env: Env, eventId: string | null = null): Promise<void> {
  const db = env.DB;
  const pending = await db
    .prepare(
      `SELECT event_id, effect FROM diagram_effects
     WHERE state='pending' AND (retry_after IS NULL OR retry_after<=datetime('now'))
       AND ${eventId ? 'event_id=?' : `event_id LIKE 'diagram.issue:%'`}
       ORDER BY retry_after, rowid LIMIT 32`
    )
    .bind(...(eventId ? [eventId] : []))
    .all<Pick<Job, 'event_id' | 'effect'>>();
  for (const row of pending.results) {
    const claimed = await db
      .prepare(
        `UPDATE diagram_effects SET attempts=attempts+1, retry_after=datetime('now', CASE WHEN attempts<2 THEN '+5 minutes'
          WHEN attempts<5 THEN '+1 hour' WHEN attempts<9 THEN '+6 hours' ELSE '+1 day' END)
       WHERE event_id=? AND effect=? AND state='pending' AND (retry_after IS NULL OR retry_after<=datetime('now'))
       RETURNING event_id,issue_id,effect,attempts,payload_json`
      )
      .bind(row.event_id, row.effect)
      .first<Job>();
    if (!claimed) continue;
    try {
      const confirmed = await applyEffect(env, claimed);
      await db
        .prepare(
          `UPDATE diagram_effects SET state=?,retry_after=NULL,payload_json=NULL
         WHERE event_id=? AND effect=? AND attempts=?`
        )
        .bind(confirmed ? 'done' : 'uncertain', claimed.event_id, claimed.effect, claimed.attempts)
        .run();
    } catch (err) {
      // Leave idempotent operations eligible for recovery, and ambiguous sends out of the retry queue.
      console.error(
        'Diagram issue effect did not complete:',
        claimed.issue_id,
        claimed.effect,
        claimed.attempts,
        err instanceof Error ? err.name : 'unknown'
      );
    }
  }
}
