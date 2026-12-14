import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { teamMembers } from '#server/schema.ts';
import { activeUserIds, teamExists } from '#server/teams.ts';

// Adds an active user to a team: POST /api/teams/:id/members { user_id }
export const POST = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  if (!(await teamExists(c.env.DB, Number(id)))) return error('チームが見つかりません', 404, 'NOT_FOUND');
  const body = await parseBody(c.req.raw);
  const found = await activeUserIds(c.env.DB, [body.user_id]);
  if (found.length === 0) return error('追加するユーザーが見つかりません', 400);
  await orm(c.env.DB)
    .insert(teamMembers)
    .values({ team_id: Number(id), user_id: found[0] })
    .onConflictDoNothing();
  return json({ ok: true }, 201);
});
