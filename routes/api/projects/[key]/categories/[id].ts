import { defineHandler } from 'void';
import { promoteNextCategoryStatement } from '#server/categories.ts';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { json } from '#server/http.ts';
import { requireProject, requireProjectAdmin, updateProjectResource } from '#server/projects.ts';

export const PATCH = defineHandler(async (c) =>
  updateProjectResource(c, await requireProject(c, 'NOT_FOUND'), {
    table: 'categories',
    key: 'category',
    fields: ['name', 'color', 'display_order'],
    emptyNameError: 'カテゴリー名を入力してください',
    allowNoColor: true,
  })
);

export const DELETE = defineHandler(async (c) => {
  const { denied, project } = await requireProjectAdmin(c, 'NOT_FOUND');
  if (denied) return denied;
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  // An issue whose primary category goes keeps its next category as the primary one.
  await c.env.DB.batch([
    promoteNextCategoryStatement(c.env.DB, project.id, Number(id)),
    c.env.DB.prepare('DELETE FROM categories WHERE id = ? AND project_id = ?').bind(Number(id), project.id),
  ]);
  return json({ ok: true });
});
