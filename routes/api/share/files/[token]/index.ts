import { defineHandler } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { handlePublicFileShareGet } from '#server/file-share.ts';

// GET /api/share/files/:token
export const GET = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  return handlePublicFileShareGet(env, ctx, request, rawParam(c, 'token'));
});
