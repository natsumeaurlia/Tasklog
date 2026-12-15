import { defineHandler } from 'void';
import { requireSession } from '#server/auth.ts';
import { selectedProjects } from '#server/connector/oauth.ts';
import { digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';

export const DELETE = defineHandler(async (c) => {
  const { denied, user } = requireSession(c.get('currentUser'), c.req.raw);
  if (denied) return denied;
  const id = digitsParam(c, 'id');
  const removed = id && (await c.env.DB.prepare('DELETE FROM mcp_grants WHERE id=? AND user_id=? RETURNING id').bind(id, user.id).first());
  return removed ? json({ ok: true }) : error('接続が見つかりません。', 404);
});

export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireSession(c.get('currentUser'), c.req.raw);
  if (denied) return denied;
  const id = digitsParam(c, 'id');
  const { projects: ids, userId } = await parseBody(c.req.raw);
  if (!id || userId !== user.id) return error('対象を選び直してください。');
  const db = c.env.DB;
  const projects = await selectedProjects(db, user, ids);
  if (!projects) return error('プロジェクトを共有できません。', 403);
  const [updated] = await db.batch([
    db
      .prepare('UPDATE mcp_grants SET project_ids=? WHERE id=? AND user_id=? AND code_hash IS NULL AND expires_at>?')
      .bind(projects, id, user.id, Date.now()),
    db
      .prepare(
        `DELETE FROM mcp_subscriptions WHERE grant_id=? AND project_id NOT IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM mcp_grants WHERE id=? AND user_id=?)`
      )
      .bind(id, projects, id, user.id),
  ]);
  return updated.meta.changes ? json({ ok: true }) : error('接続が見つかりません。', 404);
});
