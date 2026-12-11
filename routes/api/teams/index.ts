import { defineHandler } from 'void';
import { requireAdmin, requireAuth } from '#server/auth.ts';
import { json, error, parseBody } from '#server/http.ts';
import { activeUserIds } from '#server/teams.ts';
import type { TeamMemberRow, TeamRow, UserRow } from '#server/types.ts';

type TeamMemberItem = Pick<TeamMemberRow, 'team_id'> & Pick<UserRow, 'id' | 'name' | 'email' | 'avatar_color'>;

export const GET = defineHandler(async (c) => {
  const { denied } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const { results: teams } = await c.env.DB.prepare('SELECT * FROM teams ORDER BY name ASC').all<TeamRow>();
  const { results: members } = await c.env.DB.prepare(
    `SELECT tm.team_id, u.id, u.name, u.email, u.avatar_color
       FROM team_members tm JOIN users u ON u.id = tm.user_id ORDER BY u.name ASC`
  ).all<TeamMemberItem>();
  const byTeam: Partial<Record<number, TeamMemberItem[]>> = {};
  for (const m of members) (byTeam[m.team_id] ??= []).push(m);
  return json({ teams: teams.map((t) => ({ ...t, members: byTeam[t.id] || [] })) });
});

export const POST = defineHandler(async (c) => {
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(c.req.raw);
  const name = String(body.name || '').trim();
  if (!name) return error('チーム名を入力してください', 400);
  if (await c.env.DB.prepare('SELECT id FROM teams WHERE name = ?').bind(name).first()) {
    return error(`チーム「${name}」は既にあります`, 409, 'TEAM_EXISTS');
  }
  const memberIds = await activeUserIds(c.env.DB, Array.isArray(body.member_ids) ? body.member_ids : []);
  const res = await c.env.DB.prepare('INSERT INTO teams (name, description) VALUES (?, ?)')
    .bind(name, String(body.description || ''))
    .run();
  const teamId = res.meta.last_row_id;
  for (const uid of memberIds) {
    await c.env.DB.prepare('INSERT OR IGNORE INTO team_members (team_id, user_id) VALUES (?, ?)').bind(teamId, uid).run();
  }
  return json({ team: { id: teamId, name, description: String(body.description || '') } }, 201);
});
