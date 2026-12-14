import { and, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { error, json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { requireProjectAdmin, withProjectBody } from '#server/projects.ts';
import { projectMembers, teamMembers, teams, users } from '#server/schema.ts';
import type { UserRow } from '#server/types.ts';

/**
 * Adds one user to the project with `{ user_id, role? }`, or with `{ team_id }` every active member a team has
 * right now, as project members. A team is not linked: people who join the team later are not added.
 */
export const POST = defineHandler(async (c) =>
  withProjectBody(c, await requireProjectAdmin(c, 'NOT_FOUND'), async ({ env, project, user, body }) => {
    if (body.team_id !== undefined) {
      const team = await orm(env.DB)
        .select({ id: teams.id, name: teams.name })
        .from(teams)
        .where(eq(teams.id, Number(body.team_id)))
        .get();
      if (!team) return error('チームが見つかりません', 404, 'NOT_FOUND');
      const res = await orm(env.DB)
        .insert(projectMembers)
        .select((qb) =>
          qb
            // An INSERT ... SELECT names every column in table order, so the two defaults come from the declaration.
            .select({
              project_id: sql`${project.id}`.as('project_id'),
              user_id: teamMembers.user_id,
              role: sql`'member'`.as('role'),
              pinned: sql`${projectMembers.pinned.default}`.as('pinned'),
              created_at: sql`${projectMembers.created_at.default}`.as('created_at'),
            })
            .from(teamMembers)
            .innerJoin(users, eq(users.id, teamMembers.user_id))
            .where(and(eq(teamMembers.team_id, team.id), eq(users.status, 'active')))
        )
        .onConflictDoNothing();
      return json({ ok: true, added: res.meta.changes, team: team.name }, 201);
    }

    const targetUserId = Number(body.user_id);
    if (!targetUserId) return error('ユーザーを指定してください', 400);
    // A project has administrators and members; a space guest joins a project as a member.
    const role = body.role === undefined ? 'member' : body.role;
    if (role !== 'admin' && role !== 'member') return error('権限は「メンバー」か「プロジェクト管理者」を指定してください', 400);
    // Only space admins can see accounts that are not active, so anyone else gets the 404 of an unknown id.
    const activeOnly = user.role === 'admin' ? '' : "AND status = 'active'";
    // One statement checks the guest rule and writes, so a user who is made a guest at the same moment is never stored as an administrator.
    const res = await env.DB.prepare(
      `INSERT INTO project_members (project_id, user_id, role)
         SELECT ?, id, ? FROM users WHERE id = ? AND import_staging = 0 AND (role != 'guest' OR ? = 'member') ${activeOnly}
         ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`
    )
      .bind(project.id, role, targetUserId, role)
      .run();
    if (!res.meta.changes) {
      const target = await env.DB.prepare(`SELECT id FROM users WHERE id = ? AND import_staging = 0 ${activeOnly}`)
        .bind(targetUserId)
        .first<Pick<UserRow, 'id'>>();
      return target ? error('ゲストはプロジェクト管理者にできません', 400) : error('ユーザーが見つかりません', 404, 'NOT_FOUND');
    }
    return json({ ok: true }, 201);
  })
);
