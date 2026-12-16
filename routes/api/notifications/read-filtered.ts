import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiNotFound } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import { inboxSelection } from '#server/notification-inbox.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (user.link || user.connector) return apiNotFound(c);
  const project = c.req.query('project');
  const filter = c.req.query('filter') ?? 'unread';
  const scoped = filter === 'attention' || (filter === 'unread' && project);
  if (!scoped || project === '') return error('通知の対象を確認してください', 400, 'INVALID_QUERY');
  const { from, scope, params, attention } = inboxSelection(user, project);
  await c.env.DB.prepare(
    `UPDATE notifications SET is_read=1 WHERE id IN (
    SELECT n.id ${from} WHERE ${scope} AND n.is_read=0 ${filter === 'attention' ? `AND ${attention}` : ''}
  )`
  )
    .bind(...params)
    .run();
  return json({ ok: true });
});
