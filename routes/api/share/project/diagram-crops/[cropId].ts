import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { rawParam } from '#server/context.ts';
import { cropUnavailable, servePublicCrop } from '#server/diagrams/public-crop.ts';

export const GET = defineHandler((c) => {
  const { user } = requireAuth(c.get('currentUser'));
  const link = user?.link;
  if (!link) return cropUnavailable();
  return servePublicCrop(c.env, c.req.raw, rawParam(c, 'cropId'), { kind: 'project', id: link.id, projectId: link.project_id });
});
