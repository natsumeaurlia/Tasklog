import { desc, eq, getTableColumns } from 'drizzle-orm';
import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody, safeJsonParse } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { projectRole } from '#server/projects.ts';
import { projects, savedFilters } from '#server/schema.ts';

export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const filters = await orm(env.DB)
    .select({ ...getTableColumns(savedFilters), project_key: projects.project_key, project_name: projects.name })
    .from(savedFilters)
    .leftJoin(projects, eq(projects.id, savedFilters.project_id))
    .where(eq(savedFilters.user_id, user.id))
    .orderBy(desc(savedFilters.created_at));
  return json({
    filters: filters.map((f) => ({ ...f, query: safeJsonParse(f.query_json, {}) })),
  });
});

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  if (!body.name) return error('フィルタ名を入力してください', 400);
  const projectId = body.project_id ? Number(body.project_id) : null;
  if (projectId !== null && !(await projectRole(env.DB, user, projectId))) return error('プロジェクトが見つかりません', 404, 'NOT_FOUND');
  const [{ id }] = await orm(env.DB)
    .insert(savedFilters)
    .values({ user_id: user.id, project_id: projectId, name: String(body.name).trim(), query_json: JSON.stringify(body.query || {}) })
    .returning({ id: savedFilters.id });
  return json({ id, name: body.name, query: body.query || {} }, 201);
});
