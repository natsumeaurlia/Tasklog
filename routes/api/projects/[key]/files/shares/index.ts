import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { createFileShareLink, listFileShareLinks, shareManagersOnly } from '#server/file-share.ts';
import { parseBody } from '#server/http.ts';
import { requireProject } from '#server/projects.ts';

// GET /api/projects/:key/files/shares
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, project } = shareManagersOnly(await requireProject(c));
  if (denied) return denied;
  return listFileShareLinks(env.DB, project.id);
});

// POST /api/projects/:key/files/shares
export const POST = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { denied, project, user } = shareManagersOnly(await requireProject(c));
  if (denied) return denied;
  return createFileShareLink(env.DB, project.id, user, await parseBody(request), url.origin);
});
