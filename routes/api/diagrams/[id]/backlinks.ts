import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { diagramAccess, diagramsEnabled } from '#server/diagrams/access.ts';
import { readDiagramBacklinks } from '#server/diagrams/links.ts';
import { error, json } from '#server/http.ts';

export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (!diagramsEnabled(env) || user.link) return error('図が見つかりません', 404);
  const id = rawParam(c, 'id');
  const access = await diagramAccess(env.DB, id, user.id);
  if (!access || access.archived_at) return error('図が見つかりません', 404);
  const raw = Number(url.searchParams.get('cursor') ?? 0);
  return json(
    await readDiagramBacklinks(env.DB, id, user, url.searchParams.get('anchor_id'), Number.isSafeInteger(raw) && raw > 0 ? raw : 0),
    200,
    { 'Cache-Control': 'private, no-store' }
  );
});
