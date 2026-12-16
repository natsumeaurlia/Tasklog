import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { CAN_COMMENT, reviewAccess, reviewKey, reviewText } from '#server/diagrams/reviews.ts';
import { error, json } from '#server/http.ts';

export const POST = defineHandler(async (c) => {
  const { env, request } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const id = rawParam(c, 'id');
  const thread = rawParam(c, 'thread');
  const gate = await reviewAccess(env, user, id, true);
  if (gate.denied) return gate.denied;
  const key = reviewKey(request);
  const body: unknown = await request.json().catch(() => null);
  const text = body && typeof body === 'object' && 'body' in body && reviewText(body.body);
  if (!key || !text) return error('返信を確認してください', 422);
  const mid = 'm_' + user.id + '_' + key;
  const db = env.DB;
  const result = await db
    .prepare(
      `INSERT INTO diagram_messages(id,thread_id,author_id,body)
    SELECT ?,?,?,? WHERE ${CAN_COMMENT} AND EXISTS(SELECT 1 FROM diagram_threads WHERE id=? AND diagram_id=? AND resolved_at IS NULL)
    ON CONFLICT(id) DO NOTHING`
    )
    .bind(mid, thread, user.id, text, id, user.id, thread, id)
    .run();
  if (result.meta.changes) return json({ message_id: mid }, 201);
  const row = await db
    .prepare('SELECT 1 FROM diagram_messages WHERE id=? AND thread_id=? AND author_id=? AND body=?')
    .bind(mid, thread, user.id, text)
    .first();
  return row ? json({ message_id: mid }) : error('指摘が解決済み、存在しないか、操作IDが再利用されました', 409);
});
