import { and, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { error, json, nowSql, parseBody } from '#server/http.ts';
import { resolveSnoozeTarget, setNotificationSnooze } from '#server/notification-prefs.ts';
import { orm } from '#server/orm.ts';
import { notifications } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;

  const notificationId = Number(id);
  const owned = await orm(c.env.DB)
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.id, notificationId), eq(notifications.user_id, user.id)))
    .get();
  if (!owned) return error('お知らせが見つかりません', 404, 'NOT_FOUND');

  const body = await parseBody(c.req.raw);
  const target = resolveSnoozeTarget(body);
  if (!target.ok) return error(target.message, 400, 'INVALID_BODY');

  await setNotificationSnooze(c.env.DB, notificationId, user.id, target.snoozedUntil);
  return json({
    id: notificationId,
    is_snoozed: target.snoozedUntil !== null && target.snoozedUntil > nowSql(),
    snoozed_until: target.snoozedUntil,
  });
});
