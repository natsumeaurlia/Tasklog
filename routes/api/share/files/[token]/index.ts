import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { isUnlocked, linkFiles, openFileShare } from '#server/file-share.ts';
import { attachmentContentType, isShownInline, servedType } from '#server/files.ts';
import { json } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { attachments, fileShareLinkItems } from '#server/schema.ts';

export const GET = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { refused, open } = await openFileShare(env.DB, request, rawParam(c, 'token'));
  if (refused) return refused;
  if (!(await isUnlocked(request, open))) return json({ locked: true });
  const { id, filename, size_bytes, content_type } = attachments;
  const results = await orm(env.DB)
    .select({ id, filename, size_bytes, content_type })
    .from(fileShareLinkItems)
    .innerJoin(attachments, eq(id, fileShareLinkItems.attachment_id))
    .where(linkFiles(open.link))
    .orderBy(filename, id);
  const files = results.map((file) => {
    const contentType = servedType(attachmentContentType(file.content_type, file.filename));
    return { ...file, content_type: contentType, previewable: isShownInline(contentType) };
  });
  return json({ files });
});
