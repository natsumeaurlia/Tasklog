import { defineHandler } from 'void';
import { requireSession } from '#server/auth.ts';
import { selectedProjects } from '#server/connector/oauth.ts';
import { digitsParam } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { flushKeys, grantMemoryChanges } from '#server/memory.ts';

export const DELETE = defineHandler(async (c) => {
  const { denied, user } = requireSession(c.get('currentUser'), c.req.raw);
  if (denied) return denied;
  const id = digitsParam(c, 'id');
  if (!id) return error('接続が見つかりません。', 404);
  const db = c.env.DB;
  // The memories of the connection are withdrawn from cloud storage and their current revision closed in the same batch.
  const memoryStmts = grantMemoryChanges(db, Number(id), user.id, null);
  const results = await db.batch([
    ...memoryStmts,
    db.prepare('DELETE FROM mcp_grants WHERE id=? AND user_id=? RETURNING id').bind(id, user.id),
  ]);
  await flushKeys(c.env, results);
  return results[memoryStmts.length].results.length ? json({ ok: true }) : error('接続が見つかりません。', 404);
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
  const memoryStmts = grantMemoryChanges(db, Number(id), user.id, projects);
  const results = await db.batch([
    ...memoryStmts,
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
  await flushKeys(c.env, results);
  return results[memoryStmts.length].meta.changes ? json({ ok: true }) : error('接続が見つかりません。', 404);
});
