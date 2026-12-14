import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { json, error } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { teams } from '#server/schema.ts';

export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const res = await orm(c.env.DB)
    .delete(teams)
    .where(eq(teams.id, Number(id)));
  if (!res.meta.changes) return error('チームが見つかりません', 404, 'NOT_FOUND');
  return json({ ok: true });
});
