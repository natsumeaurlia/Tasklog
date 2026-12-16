import { and, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { randomHex } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { recordActivity } from '#server/db.ts';
import { discardRejectedUpload, normalizeFolder } from '#server/files.ts';
import { json, error, parseBody, nowSql } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { featureDisabled, isGuestRole, requireProject } from '#server/projects.ts';
import { attachments, issues, wikis } from '#server/schema.ts';
import { dispatchProjectWebhooks } from '#server/webhooks.ts';

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_REQUEST_BYTES = 36 * 1024 * 1024;

// Upload file (shared file, issue attachment, or wiki attachment)
export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;

  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > MAX_REQUEST_BYTES) {
    return error('ファイルサイズは25MB以下にしてください', 413);
  }

  const ct = request.headers.get('Content-Type') || '';
  let filename = 'file.bin';
  let contentType = 'application/octet-stream';
  let dataBuffer: ArrayBuffer;
  let folder = '/';
  let issueId: number | null = null;
  let wikiId: number | null = null;
  let inline = false;

  if (ct.includes('multipart/form-data')) {
    const fd = await request.formData();
    const file = fd.get('file');
    if (!file || typeof file === 'string') return error('ファイルを選択してください', 400);
    if (file.size > MAX_FILE_BYTES) return error('ファイルサイズは25MB以下にしてください', 413);
    filename = file.name || 'upload.bin';
    contentType = file.type || 'application/octet-stream';
    dataBuffer = await file.arrayBuffer();
    const rawFolder = fd.get('folder');
    if (rawFolder !== null && typeof rawFolder !== 'string') {
      return error('フォルダパスは文字列で指定してください', 400);
    }
    folder = normalizeFolder(rawFolder);
    issueId = fd.get('issue_id') ? Number(fd.get('issue_id')) : null;
    wikiId = fd.get('wiki_id') ? Number(fd.get('wiki_id')) : null;
    inline = fd.get('inline') === '1';
  } else {
    const body = await parseBody(request);
    if (!body.filename || !body.content_base64) return error('filename と content_base64 が必要です', 400);
    const b64 = String(body.content_base64);
    if (Math.floor((b64.replace(/=+$/, '').length * 3) / 4) > MAX_FILE_BYTES) {
      return error('ファイルサイズは25MB以下にしてください', 413);
    }
    let bin: string;
    try {
      bin = atob(b64);
    } catch {
      return error('content_base64 の形式が正しくありません', 400);
    }
    filename = String(body.filename);
    contentType = String(body.content_type || 'application/octet-stream');
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    dataBuffer = arr.buffer;
    if (body.folder !== undefined && body.folder !== null && typeof body.folder !== 'string') {
      return error('フォルダパスは文字列で指定してください', 400);
    }
    folder = normalizeFolder(body.folder);
    issueId = body.issue_id ? Number(body.issue_id) : null;
    wikiId = body.wiki_id ? Number(body.wiki_id) : null;
    inline = body.inline === true || body.inline === '1';
  }

  // An attachment of an issue or a wiki page, or an image pasted into an editor before its page exists,
  // is not a shared file. The issue or page must be one of this project.
  const isShared = issueId === null && wikiId === null && !inline ? 1 : 0;
  if (issueId !== null) {
    const owner = await orm(env.DB)
      .select({ 1: sql`1` })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.project_id, project.id)))
      .get();
    if (!owner) return error('添付先の課題がこのプロジェクトにありません', 400);
  }
  if (wikiId !== null) {
    // Qualified, so a DB without the column fails as before instead of SQLite reading the name as a string.
    const owner = await orm(env.DB)
      .select({ is_internal: sql`${wikis}.${wikis.is_internal}`.mapWith(wikis.is_internal) })
      .from(wikis)
      .where(and(eq(wikis.id, wikiId), eq(wikis.project_id, project.id)))
      .get();
    if (!owner || (owner.is_internal === 1 && isGuestRole(user, role))) {
      return error('添付先のWikiページがこのプロジェクトにありません', 400);
    }
  }
  if (isShared) {
    const off = featureDisabled(project, 'files');
    if (off) return off;
  }

  if (dataBuffer.byteLength > 25 * 1024 * 1024) {
    return error('ファイルサイズは25MB以下にしてください', 413);
  }

  const r2Key = `${project.project_key}/${Date.now()}-${randomHex(6)}-${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  await env.STORAGE.put(r2Key, dataBuffer, { httpMetadata: { contentType } });

  const insert = orm(env.DB).insert(attachments).values({
    project_id: project.id,
    issue_id: issueId,
    wiki_id: wikiId,
    folder_path: folder,
    is_shared_file: isShared,
    filename,
    content_type: contentType,
    size_bytes: dataBuffer.byteLength,
    r2_key: r2Key,
    uploaded_by: user.id,
    created_at: nowSql(),
  });
  const res = await insert.catch(async (cause: unknown) => {
    await discardRejectedUpload(env, r2Key, cause);
    throw cause;
  });

  if (isShared) {
    await recordActivity(env.DB, {
      projectId: project.id,
      type: 8,
      content: { filename, folder },
      userId: user.id,
    });
    dispatchProjectWebhooks(env, ctx, {
      projectId: project.id,
      event: 'file.uploaded',
      actor: user,
      payload: { filename, folder, size_bytes: dataBuffer.byteLength },
    });
  }

  const created = (await orm(env.DB).select().from(attachments).where(eq(attachments.id, res.meta.last_row_id)).get()) ?? null;
  return json({ attachment: created }, 201);
});
