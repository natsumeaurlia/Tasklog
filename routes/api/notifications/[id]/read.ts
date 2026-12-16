import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import { visibleNotifications } from '#server/projects.ts';

export const POST = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const visible = visibleNotifications(user);
  const res = await c.env.DB.prepare(`UPDATE notifications AS n SET is_read=1 WHERE n.id=? AND ${visible.sql}`)
    .bind(Number(id), ...visible.params)
    .run();
  if (!res.meta.changes) return error('お知らせが見つかりません', 404, 'NOT_FOUND');
  return json({ ok: true });
});
