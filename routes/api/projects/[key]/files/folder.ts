import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { normalizeFolder } from '#server/files.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import { featureDisabled, requireProject } from '#server/projects.ts';

// Create folder
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;
  const off = featureDisabled(project, 'files');
  if (off) return off;

  const body = await parseBody(request);
  if (body.name !== undefined && typeof body.name !== 'string') {
    return error('フォルダ名は文字列で指定してください', 400);
  }
  if (body.folder !== undefined && body.folder !== null && typeof body.folder !== 'string') {
    return error('フォルダパスは文字列で指定してください', 400);
  }
  const name = (body.name || '').trim().replace(/[\\/]/g, '');
  if (!name) return error('フォルダ名を入力してください', 400);
  const parent = normalizeFolder(body.folder);
  const res = await env.DB.prepare(
    `INSERT INTO attachments (project_id, folder_path, is_shared_file, is_folder, filename, uploaded_by, created_at)
       VALUES (?, ?, 1, 1, ?, ?, ?)`
  )
    .bind(project.id, parent, name, user.id, nowSql())
    .run();
  return json({ folder: { id: res.meta.last_row_id, filename: name, is_folder: 1, folder_path: parent } }, 201);
});
