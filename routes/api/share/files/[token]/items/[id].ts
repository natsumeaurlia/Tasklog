import { defineHandler } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { handlePublicFileShareItem } from '#server/file-share.ts';

// GET /api/share/files/:token/items/:id
export const GET = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  return handlePublicFileShareItem(env, request, url, rawParam(c, 'token'), rawParam(c, 'id'));
});
