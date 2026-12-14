import { asc, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAdmin, requireAuth } from '#server/auth.ts';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { teamMembers, teams, users } from '#server/schema.ts';
import { activeUserIds } from '#server/teams.ts';

export const GET = defineHandler(async (c) => {
  const { denied } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const db = orm(c.env.DB);
  const list = await db.select().from(teams).orderBy(asc(teams.name));
  const { id, name, email, avatar_color } = users;
  const members = await db
    .select({ team_id: teamMembers.team_id, id, name, email, avatar_color })
    .from(teamMembers)
    .innerJoin(users, eq(id, teamMembers.user_id))
    .orderBy(asc(name));
  const byTeam: Partial<Record<number, typeof members>> = {};
  for (const m of members) (byTeam[m.team_id] ??= []).push(m);
  return json({ teams: list.map((t) => ({ ...t, members: byTeam[t.id] || [] })) });
});

export const POST = defineHandler(async (c) => {
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(c.req.raw);
  const name = String(body.name || '').trim();
  if (!name) return error('チーム名を入力してください', 400);
  const db = orm(c.env.DB);
  if (await db.select({ id: teams.id }).from(teams).where(eq(teams.name, name)).get()) {
    return error(`チーム「${name}」は既にあります`, 409, 'TEAM_EXISTS');
  }
  const memberIds = await activeUserIds(c.env.DB, Array.isArray(body.member_ids) ? body.member_ids : []);
  const res = await db.insert(teams).values({ name, description: String(body.description || '') });
  const teamId = res.meta.last_row_id;
  for (const uid of memberIds) {
    await db.insert(teamMembers).values({ team_id: teamId, user_id: uid }).onConflictDoNothing();
  }
  return json({ team: { id: teamId, name, description: String(body.description || '') } }, 201);
});
