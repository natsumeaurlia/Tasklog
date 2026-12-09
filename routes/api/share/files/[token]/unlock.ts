import { defineHandler } from 'void';
import { apiContext, rawParam } from '#server/context.ts';
import { handlePublicFileShareUnlock } from '#server/file-share.ts';
import { parseBody } from '#server/http.ts';

// POST /api/share/files/:token/unlock
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  return handlePublicFileShareUnlock(env, request, rawParam(c, 'token'), await parseBody(request));
});
