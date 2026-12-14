import { and, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { savedFilters } from '#server/schema.ts';

export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  await orm(c.env.DB)
    .delete(savedFilters)
    .where(and(eq(savedFilters.id, Number(id)), eq(savedFilters.user_id, user.id)));
  return json({ ok: true });
});
