import { defineHandler } from 'void';
import { categoryRemovalStatements } from '#server/categories.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { json, nowSql } from '#server/http.ts';
import { requireProjectAdmin } from '#server/projects.ts';

export const DELETE = defineHandler(async (c) => {
  const { denied, user, project } = await requireProjectAdmin(c, 'NOT_FOUND');
  if (denied) return denied;
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  await c.env.DB.batch([
    ...categoryRemovalStatements(c.env.DB, project.id, Number(id), user.id, nowSql()),
    c.env.DB.prepare('DELETE FROM categories WHERE id = ? AND project_id = ?').bind(Number(id), project.id),
  ]);
  return json({ ok: true });
});
