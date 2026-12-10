import { defineHandler } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { isUnlocked, LINK_FILES, openFileShare } from '#server/file-share.ts';
import { attachmentContentType, isShownInline, servedType } from '#server/files.ts';
import { json } from '#server/http.ts';
import type { AttachmentRow } from '#server/types.ts';

export const GET = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { refused, open } = await openFileShare(env.DB, request, rawParam(c, 'token'));
  if (refused) return refused;
  if (!(await isUnlocked(request, open))) return json({ locked: true });
  const { results } = await env.DB.prepare(`SELECT a.id, a.filename, a.size_bytes, a.content_type ${LINK_FILES} ORDER BY a.filename, a.id`)
    .bind(open.link.id, open.link.project_id)
    .all<Pick<AttachmentRow, 'id' | 'filename' | 'size_bytes' | 'content_type'>>();
  const files = results.map((file) => {
    const contentType = servedType(attachmentContentType(file.content_type, file.filename));
    return { ...file, content_type: contentType, previewable: isShownInline(contentType) };
  });
  return json({ files });
});
