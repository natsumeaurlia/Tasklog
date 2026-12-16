import { error } from '../http.ts';
import type { AuthUser, Env } from '../types.ts';
import { diagramAccess, diagramsEnabled, spacePermission, VISIBLE_SPACES } from './access.ts';

export interface ReviewThread {
  id: string;
  anchor_id: string;
  rev: number;
  resolved_at: string | null;
}

export function reviewText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length > 0 && text.length <= 10000 ? text : null;
}

export function reviewKey(request: Request): string | null {
  const key = request.headers.get('Idempotency-Key')?.toLowerCase();
  return key && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key) ? key : null;
}

export async function reviewAccess(env: Env, user: AuthUser, id: string, write = false) {
  if (!diagramsEnabled(env) || user.link) return { denied: error('図が見つかりません', 404), access: null };
  const access = await diagramAccess(env.DB, id, user.id);
  if (!access || access.archived_at) return { denied: error('図が見つかりません', 404), access: null };
  if (write && !access.canComment) return { denied: error('この図には指摘を付けられません', 403), access: null };
  return { denied: null, access };
}

export const CAN_COMMENT = `EXISTS(SELECT 1 FROM diagrams d WHERE d.id=? AND d.archived_at IS NULL AND ${spacePermission('comment', 'd.space_id')})`;

export async function reviewBundle(
  db: D1Database,
  id: string,
  user: number,
  anchor: string | null,
  unresolved: boolean,
  before: string | null
): Promise<unknown> {
  const selected = `SELECT t.id,t.anchor_id,t.rev,t.resolved_at FROM diagram_threads t
    JOIN diagrams d ON d.id=t.diagram_id AND d.archived_at IS NULL
    JOIN (${VISIBLE_SPACES}) spaces ON spaces.id=d.space_id
    WHERE t.diagram_id=? AND (? IS NULL OR t.anchor_id=?) AND (?=0 OR t.resolved_at IS NULL)
    AND EXISTS(SELECT 1 FROM diagram_messages original WHERE original.id='m_'||t.id AND original.thread_id=t.id)
    ORDER BY t.rev DESC,t.id LIMIT 100`;
  const bindings = [user, id, anchor, anchor, Number(unresolved)];
  // Originals come first on the initial page. A tied created_at is common,
  // so subsequent pages use both columns of the reply ordering.
  const cursor = before
    ? `WHERE m.id<>'m_'||m.thread_id AND (m.created_at,m.id)<(
    SELECT created_at,id FROM diagram_messages WHERE id=? AND thread_id IN (SELECT id FROM selected))`
    : '';
  const [threads, messages] = await db.batch<{ id: string }>([
    db.prepare(selected).bind(...bindings),
    db
      .prepare(
        `WITH selected AS MATERIALIZED (${selected}), page AS MATERIALIZED (
      SELECT m.id,m.created_at,(m.id='m_'||m.thread_id) AS original
      FROM selected t JOIN diagram_messages m ON m.thread_id=t.id ${cursor}
      ORDER BY original DESC,m.created_at DESC,m.id DESC LIMIT 501)
      SELECT m.id,m.thread_id,m.body,m.created_at,u.name AS author FROM page
      JOIN diagram_messages m ON m.id=page.id LEFT JOIN users u ON u.id=m.author_id
      ORDER BY page.original DESC,page.created_at DESC,page.id DESC`
      )
      .bind(...bindings, ...(before ? [before] : [])),
  ]);
  const rows = messages.results.slice(0, 500);
  return {
    items: threads.results,
    messages: rows,
    next_before_message: messages.results.length > rows.length ? rows.at(-1)?.id : undefined,
  };
}
