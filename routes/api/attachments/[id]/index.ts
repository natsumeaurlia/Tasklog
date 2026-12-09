import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { deleteStorageKeys, IN_FOLDER, inFolderBinds, joinFolder, normalizeFolder, requireAttachment } from '#server/files.ts';
import { json, error, parseBody } from '#server/http.ts';
import type { AttachmentRow } from '#server/types.ts';

// Update / Rename / Move attachment; a folder takes its contents along.
export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  const body = await parseBody(request);
  const nextName = body.filename !== undefined ? String(body.filename).trim().replace(/[\\/]/g, '') || att.filename : att.filename;
  const nextFolder = body.folder_path !== undefined ? normalizeFolder(body.folder_path) : normalizeFolder(att.folder_path);

  const writes: D1PreparedStatement[] = [];
  if (att.is_folder) {
    const oldPath = joinFolder(att.folder_path, att.filename);
    const newPath = joinFolder(nextFolder, nextName);
    if (nextFolder === oldPath || nextFolder.startsWith(`${oldPath}/`)) return error('フォルダを自分自身の中には移動できません', 400);
    if (newPath !== oldPath) {
      const taken = await env.DB.prepare(
        'SELECT 1 FROM attachments WHERE project_id = ? AND is_shared_file = 1 AND is_folder = 1 AND folder_path = ? AND filename = ? AND id != ?'
      )
        .bind(att.project_id, nextFolder, nextName, att.id)
        .first();
      if (taken) return error('同じ名前のフォルダが既にあります', 409);
      // Cut the old path off by bytes: text `length` and `substr` stop at a NUL, which a folder name may hold.
      // Moved in the same batch as the folder, so nothing reads the folder in one place and its contents in another.
      writes.push(
        env.DB.prepare(
          `UPDATE attachments SET folder_path = ? || CAST(substr(CAST(folder_path AS BLOB), length(CAST(? AS BLOB)) + 1) AS TEXT) WHERE ${IN_FOLDER}`
        ).bind(newPath, oldPath, ...inFolderBinds(att.project_id, oldPath))
      );
    }
  }
  writes.push(env.DB.prepare('UPDATE attachments SET filename = ?, folder_path = ? WHERE id = ?').bind(nextName, nextFolder, att.id));
  await env.DB.batch(writes);
  const updated = await env.DB.prepare('SELECT * FROM attachments WHERE id = ?').bind(att.id).first<AttachmentRow>();
  return json({ attachment: updated });
});

// Delete attachment; a folder goes with everything in it.
export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  const removed = [att];
  const folderPath = att.is_folder ? joinFolder(att.folder_path, att.filename) : null;
  if (folderPath) {
    const { results } = await env.DB.prepare(`SELECT * FROM attachments WHERE ${IN_FOLDER}`)
      .bind(...inFolderBinds(att.project_id, folderPath))
      .all<AttachmentRow>();
    removed.push(...results);
  }
  await deleteStorageKeys(
    env,
    removed.map((a) => a.r2_key).filter((key): key is string => !!key)
  );
  if (folderPath) {
    await env.DB.prepare(`DELETE FROM attachments WHERE ${IN_FOLDER}`)
      .bind(...inFolderBinds(att.project_id, folderPath))
      .run();
  }
  await env.DB.prepare('DELETE FROM attachments WHERE id = ?').bind(att.id).run();
  return json({ ok: true, deleted: removed.length });
});
