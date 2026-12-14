import { defineHandler } from 'void';
import { requireSession } from '#server/auth.ts';
import { authorization, availableProjects, configured, grantAccess, RESOURCE_PATH, unavailable } from '#server/connector/oauth.ts';
import { error, json } from '#server/http.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireSession(c.get('currentUser'), c.req.raw);
  if (denied) return denied;
  const url = new URL(c.req.url);
  const enabled = configured(c.env);
  if (url.search) {
    if (!enabled) return unavailable();
    const client = await authorization(c.env, url);
    if (!client) return error('接続リクエストが無効です。連携元でやり直してください。');
    return json({
      client: client.name,
      scope: client.scope,
      projects: await availableProjects(c.env.DB, user),
      userId: user.id,
      account: user.name,
    });
  }
  const now = Date.now();
  const { results } = await c.env.DB.prepare(
    `SELECT g.id,g.client_name,g.project_ids,g.scope,g.expires_at,
    (SELECT json_group_array(json_object('project_id',s.project_id,'name',s.name))
     FROM mcp_subscriptions s WHERE s.grant_id=g.id AND s.expires_at>?) watches
    FROM mcp_grants g WHERE g.user_id=? AND g.expires_at>? AND g.code_hash IS NULL ORDER BY g.id DESC`
  )
    .bind(now, user.id, now)
    .all<{ id: number; client_name: string; scope: string; project_ids: string; expires_at: number; watches: string }>();
  const projects = await availableProjects(c.env.DB, user);
  const grants = results.map(({ project_ids, watches, ...row }) => {
    const ids = new Set<number>(JSON.parse(project_ids));
    const shared = projects.filter((p) => ids.has(p.id));
    const subscriptions: { project_id: number; name: string }[] = JSON.parse(watches);
    const active = subscriptions.filter((s) => shared.some((p) => p.id === s.project_id));
    return { ...row, projects: shared, watches: active };
  });
  return json({ enabled, userId: user.id, account: user.name, projects, endpoint: url.origin + RESOURCE_PATH, grants });
});

export const POST = defineHandler((c) => {
  const { denied, user } = requireSession(c.get('currentUser'), c.req.raw);
  return denied ?? grantAccess(c.env, c.req.raw, user);
});
