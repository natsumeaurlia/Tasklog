import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { deleteFileShareLink, getFileShareLinkDetail, shareManagersOnly, updateFileShareLink } from '#server/file-share.ts';
import { parseBody } from '#server/http.ts';
import { requireProject } from '#server/projects.ts';

/** Verifies project membership and numeric `:id` for a share link route before hitting the link table. */
async function requireLinkTarget(
  c: CloudContext
): Promise<{ denied: Response; projectId: null; linkId: null } | { denied: null; projectId: number; linkId: number }> {
  const { denied, project } = shareManagersOnly(await requireProject(c));
  if (denied) return { denied, projectId: null, linkId: null };
  const id = digitsParam(c, 'id');
  if (id === null) return { denied: apiNotFound(c), projectId: null, linkId: null };
  return { denied: null, projectId: project.id, linkId: Number(id) };
}

// GET /api/projects/:key/files/shares/:id
export const GET = defineHandler(async (c) => {
  const { denied, projectId, linkId } = await requireLinkTarget(c);
  if (denied) return denied;
  return getFileShareLinkDetail(apiContext(c).env.DB, projectId, linkId);
});

// PATCH /api/projects/:key/files/shares/:id
export const PATCH = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const { denied, projectId, linkId } = await requireLinkTarget(c);
  if (denied) return denied;
  return updateFileShareLink(env.DB, projectId, linkId, await parseBody(request), url.origin);
});

// DELETE /api/projects/:key/files/shares/:id
export const DELETE = defineHandler(async (c) => {
  const { denied, projectId, linkId } = await requireLinkTarget(c);
  if (denied) return denied;
  return deleteFileShareLink(apiContext(c).env.DB, projectId, linkId);
});
