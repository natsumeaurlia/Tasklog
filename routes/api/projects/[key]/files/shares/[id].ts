import { and, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiNotFound, digitsParam } from '#server/context.ts';
import { shareManagersOnly } from '#server/file-share.ts';
import { error, json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { requireProject } from '#server/projects.ts';
import { fileShareLinks } from '#server/schema.ts';

export const DELETE = defineHandler(async (c) => {
  const { denied, project } = shareManagersOnly(await requireProject(c));
  if (denied) return denied;
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const res = await orm(c.env.DB)
    .delete(fileShareLinks)
    .where(and(eq(fileShareLinks.id, Number(id)), eq(fileShareLinks.project_id, project.id)));
  return res.meta.changes ? json({ ok: true }) : error('共有リンクが見つかりません', 404);
});
