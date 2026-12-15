import { and, eq, ne, or, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { deleteStorageKeys, deleteWithFiles, joinFolder, normalizeFolder, requireAttachment } from '#server/files.ts';
import { asText, json, error, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { connectorWriteWhere } from '#server/projects.ts';
import { attachments } from '#server/schema.ts';

const inFolder = (projectId: number, path: string) =>
  and(
    eq(attachments.project_id, projectId),
    eq(attachments.is_shared_file, 1),
    or(eq(attachments.folder_path, path), sql`substr(${attachments.folder_path}, 1, length(${`${path}/`})) = ${`${path}/`}`)
  );

// Update / Rename / Move attachment; a folder takes its contents along.
export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  const db = orm(env.DB);
  const body = await parseBody(request);
  if (body.filename !== undefined && typeof body.filename !== 'string') {
    return error('ファイル名は文字列で指定してください', 400);
  }
  if (body.folder_path !== undefined && body.folder_path !== null && typeof body.folder_path !== 'string') {
    return error('フォルダパスは文字列で指定してください', 400);
  }
  const nextName = body.filename !== undefined ? body.filename.trim().replace(/[\\/]/g, '') || att.filename : att.filename;
  const nextFolder = body.folder_path !== undefined ? normalizeFolder(body.folder_path) : normalizeFolder(att.folder_path);

  if (att.is_folder) {
    const oldPath = joinFolder(att.folder_path, att.filename);
    const newPath = joinFolder(nextFolder, nextName);
    if (nextFolder === oldPath || nextFolder.startsWith(`${oldPath}/`)) return error('フォルダを自分自身の中には移動できません', 400);
    if (newPath !== oldPath) {
      const taken = await db
        .select({ 1: sql`1` })
        .from(attachments)
        .where(
          and(
            eq(attachments.project_id, att.project_id),
            eq(attachments.is_shared_file, 1),
            eq(attachments.is_folder, 1),
            eq(attachments.folder_path, nextFolder),
            eq(attachments.filename, nextName),
            ne(attachments.id, att.id)
          )
        )
        .get();
      if (taken) return error('同じ名前のフォルダが既にあります', 409);
      await db
        .update(attachments)
        .set({ folder_path: sql`${newPath} || substr(${attachments.folder_path}, length(${oldPath}) + 1)` })
        .where(inFolder(att.project_id, oldPath))
        .run();
    }
  }
  const user = c.get('currentUser');
  const { meta } = await db
    .update(attachments)
    .set({ filename: nextName, folder_path: nextFolder })
    .where(and(eq(attachments.id, att.id), user ? connectorWriteWhere(user, att.project_id) : undefined))
    .run();
  if (!meta.changes) return error('ファイルが見つかりません', 404);
  const updated = (await db.select().from(attachments).where(eq(attachments.id, att.id)).get()) ?? null;
  return json({ attachment: updated });
});

// Delete attachment; a folder goes with everything in it.
export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  const user = c.get('currentUser');
  if (user?.connector) {
    const guard = and(
      eq(attachments.project_id, att.project_id),
      eq(attachments.is_shared_file, 1),
      eq(attachments.is_folder, 0),
      eq(attachments.filename, asText((await parseBody(c.req.raw)).confirm)),
      connectorWriteWhere(user, att.project_id)
    );
    if (!(await deleteWithFiles(env, 'id', att.id, guard)))
      return error('ファイルが変更されました。再度確認してください。', 409, 'CONFLICT');
    return json({ ok: true, deleted: 1 });
  }
  const db = orm(env.DB);
  const removed = [att];
  const folderPath = att.is_folder ? joinFolder(att.folder_path, att.filename) : null;
  if (folderPath) {
    removed.push(...(await db.select().from(attachments).where(inFolder(att.project_id, folderPath))));
  }
  await deleteStorageKeys(
    env,
    removed.map((a) => a.r2_key).filter((key): key is string => !!key)
  );
  if (folderPath) await db.delete(attachments).where(inFolder(att.project_id, folderPath)).run();
  await db.delete(attachments).where(eq(attachments.id, att.id)).run();
  return json({ ok: true, deleted: removed.length });
});
