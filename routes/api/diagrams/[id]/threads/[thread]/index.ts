import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { CAN_COMMENT, reviewAccess, reviewKey } from '#server/diagrams/reviews.ts';
import { error, json } from '#server/http.ts';

export const PATCH = defineHandler(async (c) => {
  const { env, request } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const id = rawParam(c, 'id');
  const thread = rawParam(c, 'thread');
  const gate = await reviewAccess(env, user, id, true);
  if (gate.denied) return gate.denied;
  const body: unknown = await request.json().catch(() => null);
  if (!reviewKey(request) || !body || typeof body !== 'object' || !('resolved' in body) || typeof body.resolved !== 'boolean') {
    return error('指摘の状態を確認してください', 422);
  }
  const row = await env.DB.prepare(
    `UPDATE diagram_threads
    SET resolved_at=CASE WHEN ?=1 THEN COALESCE(resolved_at,CURRENT_TIMESTAMP) ELSE NULL END
    WHERE diagram_id=? AND id=? AND ${CAN_COMMENT} RETURNING id,resolved_at`
  )
    .bind(Number(body.resolved), id, thread, id, user.id)
    .first();
  return row ? json({ thread: row }) : error('指摘が見つかりません', 404);
});
