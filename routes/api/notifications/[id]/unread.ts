import { and, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { notifications } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const result = await orm(c.env.DB)
    .update(notifications)
    .set({ is_read: 0 })
    .where(and(eq(notifications.id, Number(id)), eq(notifications.user_id, user.id)));
  if (!result.meta.changes) return error('お知らせが見つかりません', 404, 'NOT_FOUND');
  return json({ ok: true });
});
