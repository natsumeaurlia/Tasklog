import { defineHandler } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { shareManagersOnly } from '#server/file-share.ts';
import { error, json } from '#server/http.ts';
import { requireProject } from '#server/projects.ts';

export const DELETE = defineHandler(async (c) => {
  const { denied, project } = shareManagersOnly(await requireProject(c));
  if (denied) return denied;
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const res = await apiContext(c)
    .env.DB.prepare('DELETE FROM file_share_links WHERE id = ? AND project_id = ?')
    .bind(Number(id), project.id)
    .run();
  return res.meta.changes ? json({ ok: true }) : error('共有リンクが見つかりません', 404);
});
