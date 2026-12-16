import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { error, json } from '#server/http.ts';
import { visibleNotifications } from '#server/projects.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (c.req.query('project') !== undefined || c.req.query('filter') !== undefined)
    return error('対象を絞るときは read-filtered を使用してください', 400, 'INVALID_QUERY');
  const visible = visibleNotifications(user);
  await c.env.DB.prepare(
    `UPDATE notifications AS n SET is_read=1
     WHERE n.is_read=0 AND ${visible.sql} AND NOT EXISTS(
       SELECT 1 FROM notification_snoozes ns WHERE ns.notification_id=n.id AND ns.user_id=n.user_id
       AND ns.snoozed_until>datetime('now'))`
  )
    .bind(...visible.params)
    .run();
  return json({ ok: true });
});
