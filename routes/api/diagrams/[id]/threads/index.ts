import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { CAN_COMMENT, reviewAccess, reviewBundle, reviewKey, reviewText } from '#server/diagrams/reviews.ts';
import { error, json } from '#server/http.ts';

export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const id = rawParam(c, 'id');
  const gate = await reviewAccess(env, user, id);
  if (gate.denied) return gate.denied;
  const result = await reviewBundle(
    env.DB,
    id,
    user.id,
    url.searchParams.get('anchor_id'),
    url.searchParams.get('unresolved') === '1',
    url.searchParams.get('before_message')
  );
  return json(result, 200, { 'Cache-Control': 'private, no-store' });
});

export const POST = defineHandler(async (c) => {
  const { env, request } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const id = rawParam(c, 'id');
  const gate = await reviewAccess(env, user, id, true);
  if (gate.denied) return gate.denied;
  const key = reviewKey(request);
  const body: unknown = await request.json().catch(() => null);
  if (
    !key ||
    !body ||
    typeof body !== 'object' ||
    !('body' in body) ||
    !('rev' in body) ||
    typeof body.rev !== 'number' ||
    !Number.isSafeInteger(body.rev) ||
    body.rev <= 0 ||
    !('anchor_id' in body) ||
    typeof body.anchor_id !== 'string'
  )
    return error('指摘の入力を確認してください', 422);
  const text = reviewText(body.body);
  if (!text) return error('指摘は1〜10000文字で指定してください', 422);
  const thread = 't_' + user.id + '_' + key;
  const first = 'm_' + thread;
  const existing = await env.DB.prepare(
    'SELECT t.diagram_id,t.anchor_id,t.rev,m.body FROM diagram_threads t JOIN diagram_messages m ON m.thread_id=t.id AND m.id=? WHERE t.id=?'
  )
    .bind(first, thread)
    .first<{ diagram_id: string; anchor_id: string; rev: number; body: string }>();
  if (existing)
    return existing.diagram_id === id && existing.anchor_id === body.anchor_id && existing.rev === body.rev && existing.body === text
      ? json({ thread_id: thread }, 200)
      : error('異なる内容に同じ操作IDを使えません', 409);
  const db = env.DB;
  const [insert, reply] = await db.batch([
    db
      .prepare(
        `INSERT INTO diagram_threads(id,diagram_id,anchor_id,rev)
      SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM diagram_revisions WHERE diagram_id=? AND rev=?)
      AND ${CAN_COMMENT}
      AND EXISTS(SELECT 1 FROM diagram_anchors WHERE diagram_id=? AND id=? AND created_rev<=?)
      ON CONFLICT(id) DO NOTHING`
      )
      .bind(thread, id, body.anchor_id, body.rev, id, body.rev, id, user.id, id, body.anchor_id, body.rev),
    db
      .prepare(
        `INSERT INTO diagram_messages(id,thread_id,author_id,body)
      SELECT ?,?,?,? WHERE ${CAN_COMMENT} AND EXISTS(SELECT 1 FROM diagram_threads WHERE id=? AND diagram_id=? AND anchor_id=? AND rev=?)
      ON CONFLICT(id) DO NOTHING`
      )
      .bind(first, thread, user.id, text, id, user.id, thread, id, body.anchor_id, body.rev),
  ]);
  if (!insert.meta.changes || !reply.meta.changes) {
    const match = await db
      .prepare(
        'SELECT 1 FROM diagram_threads t JOIN diagram_messages m ON m.thread_id=t.id WHERE t.id=? AND t.diagram_id=? AND t.anchor_id=? AND t.rev=? AND m.id=? AND m.body=?'
      )
      .bind(thread, id, body.anchor_id, body.rev, first, text)
      .first();
    return match ? json({ thread_id: thread }) : error('指定された版や対象を確認できません', 409);
  }
  return json({ thread_id: thread }, 201);
});
