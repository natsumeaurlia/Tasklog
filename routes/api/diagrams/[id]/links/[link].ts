import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { DIAGRAM_ISSUE_SCOPE, diagramAccess, diagramsEnabled } from '#server/diagrams/access.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { reassignLink } from '#server/diagrams/writes.ts';
import { error } from '#server/http.ts';

export const PATCH = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), reassignLink));

export const DELETE = defineHandler(async (c) => {
  const { env, request } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (!diagramsEnabled(env) || user.link) return error('図が見つかりません', 404);
  if (!/^[0-9a-f-]{36}$/i.test(request.headers.get('Idempotency-Key') ?? '')) return error('操作IDが必要です', 422);
  const id = rawParam(c, 'id');
  const access = await diagramAccess(env.DB, id, user.id);
  if (!access?.canEdit || access.archived_at) return error('図が見つかりません', 404);
  await env.DB.prepare(
    `DELETE FROM diagram_issue_links WHERE diagram_id=? AND id=? AND EXISTS (
      SELECT 1 FROM (${DIAGRAM_ISSUE_SCOPE}) scope JOIN issues i ON i.project_id=scope.project_id
      WHERE scope.diagram_id=diagram_issue_links.diagram_id AND i.id=diagram_issue_links.issue_id AND scope.role IN ('owner','editor'))`
  )
    .bind(id, rawParam(c, 'link'), user.id, user.id)
    .run();
  return new Response(null, { status: 204 });
});
