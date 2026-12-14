import { and, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { json, error } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { teamMembers } from '#server/schema.ts';

export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  const userId = digitsParam(c, 'userId');
  if (id === null || userId === null) return apiNotFound(c);
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const res = await orm(c.env.DB)
    .delete(teamMembers)
    .where(and(eq(teamMembers.team_id, Number(id)), eq(teamMembers.user_id, Number(userId))));
  if (!res.meta.changes) return error('このユーザーはチームのメンバーではありません', 404, 'NOT_FOUND');
  return json({ ok: true });
});
