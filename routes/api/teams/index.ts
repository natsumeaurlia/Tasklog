import { asc, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAdmin, requireAuth } from '#server/auth.ts';
import { json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { teamMembers, teams, users } from '#server/schema.ts';
import { teamMemberIds } from '#server/teams.ts';

export const GET = defineHandler(async (c) => {
  const { denied } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const db = orm(c.env.DB);
  const { id, name, email, avatar_color } = users;
  const [list, members] = await db.batch([
    db.select().from(teams).orderBy(asc(teams.name)),
    db
      .select({ team_id: teamMembers.team_id, id, name, email, avatar_color })
      .from(teamMembers)
      .innerJoin(users, eq(id, teamMembers.user_id))
      .orderBy(asc(name)),
  ]);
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
  const description = String(body.description || '');
  const created = await db
    .insert(teams)
    .values({ name, description })
    .onConflictDoNothing({ target: teams.name })
    .returning({ id: teams.id });
  if (!created.length) {
    return error(`チーム「${name}」は既にあります`, 409, 'TEAM_EXISTS');
  }
  const memberIds = teamMemberIds(Array.isArray(body.member_ids) ? body.member_ids : []);
  const teamId = created[0].id;
  if (memberIds.length) {
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO team_members(team_id,user_id)
       SELECT ?,id FROM users WHERE status='active' AND id IN (SELECT value FROM json_each(?))`
    )
      .bind(teamId, JSON.stringify(memberIds))
      .run();
  }
  return json({ team: { id: teamId, name, description } }, 201);
});
