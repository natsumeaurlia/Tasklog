import { fromDiagram } from '#server/diagrams/create-issue.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { diagramAccess, diagramsEnabled } from '#server/diagrams/access.ts';
import { diagramLinks } from '#server/diagrams/links.ts';
import { error, json } from '#server/http.ts';

export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (!diagramsEnabled(env) || user.link) return error('図が見つかりません', 404);
  const id = rawParam(c, 'id');
  const access = await diagramAccess(env.DB, id, user.id);
  if (!access || access.archived_at) return error('図が見つかりません', 404);
  if (access.project_id == null) return json({ items: [], counts: { total: 0, closed: 0, open: 0, unknown: 0 } });
  return json(await diagramLinks(env.DB, id, access.project_id, url.searchParams), 200, { 'Cache-Control': 'private, no-store' });
});

export const POST = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), fromDiagram));
