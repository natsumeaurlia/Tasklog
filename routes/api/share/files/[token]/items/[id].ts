import { eq, getTableColumns } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext, apiNotFound, digitsParam, rawParam } from '#server/context.ts';
import { isUnlocked, linkFiles, openFileShare } from '#server/file-share.ts';
import { serveAttachment } from '#server/files.ts';
import { error } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { attachments, fileShareLinkItems } from '#server/schema.ts';

export const GET = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { refused, open } = await openFileShare(env.DB, request, rawParam(c, 'token'));
  if (refused) return refused;
  if (!(await isUnlocked(request, open))) return error('パスワードを入力してください', 401, 'PASSWORD_REQUIRED');
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const att = await orm(env.DB)
    .select(getTableColumns(attachments))
    .from(fileShareLinkItems)
    .innerJoin(attachments, eq(attachments.id, fileShareLinkItems.attachment_id))
    .where(linkFiles(open.link, Number(id)))
    .get();
  if (!att) return error('ファイルが見つかりません', 404);
  return serveAttachment(env, att, request, url.searchParams.get('download') === '1');
});
