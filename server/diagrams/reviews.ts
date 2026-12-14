import { error } from '../http.ts';
import type { AuthUser, Env } from '../types.ts';
import { diagramAccess, diagramsEnabled } from './access.ts';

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

export async function reviewBundle(db: D1Database, id: string, anchor: string | null, unresolved: boolean): Promise<unknown> {
  const [threads, messages] = await db.batch([
    db
      .prepare(
        `SELECT id,anchor_id,rev,resolved_at FROM diagram_threads WHERE diagram_id=? AND (? IS NULL OR anchor_id=?)
      AND (?=0 OR resolved_at IS NULL) ORDER BY rev DESC,id LIMIT 100`
      )
      .bind(id, anchor, anchor, Number(unresolved)),
    db
      .prepare(
        `SELECT m.id,m.thread_id,m.body,m.created_at,u.name AS author FROM diagram_messages m
        JOIN diagram_threads t ON t.id=m.thread_id LEFT JOIN users u ON u.id=m.author_id
        WHERE t.diagram_id=? AND (? IS NULL OR t.anchor_id=?) AND (?=0 OR t.resolved_at IS NULL)
        ORDER BY m.created_at DESC,m.id LIMIT 500`
      )
      .bind(id, anchor, anchor, Number(unresolved)),
  ]);
  return { items: threads.results, messages: messages.results };
}
