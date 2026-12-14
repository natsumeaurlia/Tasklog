import { and, eq, gt, notExists, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { notifications, notificationSnoozes } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const db = orm(c.env.DB);
  const snoozed = db
    .select({ one: sql`1` })
    .from(notificationSnoozes)
    .where(
      and(
        eq(notificationSnoozes.notification_id, notifications.id),
        eq(notificationSnoozes.user_id, notifications.user_id),
        gt(notificationSnoozes.snoozed_until, sql`datetime('now')`)
      )
    );
  await db
    .update(notifications)
    .set({ is_read: 1 })
    .where(and(eq(notifications.user_id, user.id), eq(notifications.is_read, 0), notExists(snoozed)));
  return json({ ok: true });
});
