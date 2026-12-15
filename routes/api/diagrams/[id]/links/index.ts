import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { diagramsEnabled } from '#server/diagrams/access.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { linkDiagramIssue, searchDiagramIssues } from '#server/diagrams/links.ts';
import { error, json } from '#server/http.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireAuth(c.get('currentUser')), searchDiagramIssues));

export const POST = defineHandler(async (c) => {
  const { env, request } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  if (!diagramsEnabled(env) || user.link) return error('図が見つかりません', 404);
  const key = request.headers.get('Idempotency-Key') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(key)) return error('操作IDが必要です', 422);
  const body: unknown = await request.json().catch(() => null);
  if (
    !body ||
    typeof body !== 'object' ||
    !('anchor_id' in body) ||
    typeof body.anchor_id !== 'string' ||
    !('issue_id' in body) ||
    typeof body.issue_id !== 'number' ||
    !Number.isSafeInteger(body.issue_id) ||
    !('role' in body) ||
    typeof body.role !== 'string'
  )
    return error('関連付けの入力を確認してください', 422);
  const link = await linkDiagramIssue(env.DB, rawParam(c, 'id'), user, {
    anchor: body.anchor_id,
    issue_id: body.issue_id,
    role: body.role,
  });
  return link ? json({ link }, link.created ? 201 : 200) : error('図または課題が見つかりません', 404);
});
