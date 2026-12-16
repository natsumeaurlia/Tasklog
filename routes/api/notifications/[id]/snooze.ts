import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, nowSql, parseBody } from '#server/http.ts';
import { resolveSnoozeTarget } from '#server/notification-prefs.ts';
import { visibleNotifications } from '#server/projects.ts';

export const POST = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;

  const notificationId = Number(id);
  const visible = visibleNotifications(user);
  const body = await parseBody(c.req.raw);
  const target = resolveSnoozeTarget(body);
  if (!target.ok) return error(target.message, 400, 'INVALID_BODY');

  const db = c.env.DB;
  const scope = `SELECT n.id FROM notifications n WHERE n.id=? AND ${visible.sql}`;
  const args = [notificationId, ...visible.params];
  let allowed: boolean;
  if (target.snoozedUntil === null) {
    // Clearing an already empty snooze is a valid operation for a visible row.
    const [owned] = await db.batch([
      db.prepare(scope).bind(...args),
      db.prepare(`DELETE FROM notification_snoozes WHERE user_id=? AND notification_id IN (${scope})`).bind(user.id, ...args),
    ]);
    allowed = owned.results.length === 1;
  } else {
    const result = await db
      .prepare(
        `INSERT INTO notification_snoozes(notification_id,user_id,snoozed_until,created_at)
       SELECT n.id,n.user_id,?,? FROM notifications n WHERE n.id=? AND ${visible.sql}
       ON CONFLICT(notification_id) DO UPDATE SET snoozed_until=excluded.snoozed_until,created_at=excluded.created_at`
      )
      .bind(target.snoozedUntil, nowSql(), ...args)
      .run();
    allowed = result.meta.changes === 1;
  }
  if (!allowed) return error('お知らせが見つかりません', 404, 'NOT_FOUND');
  return json({
    id: notificationId,
    is_snoozed: target.snoozedUntil !== null && target.snoozedUntil > nowSql(),
    snoozed_until: target.snoozedUntil,
  });
});
