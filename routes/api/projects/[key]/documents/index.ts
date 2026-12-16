import { refreshDiagramMentions } from '#server/diagrams/mentions.ts';
import { asc, eq, getTableColumns } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { parentProblem } from '#server/documents.ts';
import { error, json, parseBody, nowSql } from '#server/http.ts';
import { upsertSearchIndex } from '#server/jp-search.ts';
import { orm } from '#server/orm.ts';
import { requireProject } from '#server/projects.ts';
import { documents, users } from '#server/schema.ts';

// Hierarchical Documents API
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, project } = await requireProject(c);
  if (denied) return denied;

  const { content: _content, ...summary } = getTableColumns(documents);
  const results = await orm(env.DB)
    .select({ ...(url.searchParams.get('summary') === '1' ? summary : getTableColumns(documents)), updated_by_name: users.name })
    .from(documents)
    .leftJoin(users, eq(users.id, documents.updated_by))
    .where(eq(documents.project_id, project.id))
    .orderBy(asc(documents.id));
  return json({ documents: results });
});

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;

  const body = await parseBody(request);
  const title = String(body.title || '').trim() || '無題のドキュメント';
  const parentId = body.parent_id ? Number(body.parent_id) : null;
  const problem = parentId === null ? null : await parentProblem(env.DB, project.id, parentId);
  if (problem) return error(problem, 400);
  const now = nowSql();
  const res = await orm(env.DB)
    .insert(documents)
    .values({
      project_id: project.id,
      parent_id: parentId,
      title,
      content: String(body.content || ''),
      icon: String(body.icon || 'file'),
      created_by: user.id,
      updated_by: user.id,
      created_at: now,
      updated_at: now,
    });
  const created = (await orm(env.DB).select().from(documents).where(eq(documents.id, res.meta.last_row_id)).get()) ?? null;
  if (created) {
    await upsertSearchIndex(env.DB, {
      entityType: 'document',
      entityId: created.id,
      projectId: project.id,
      title: created.title,
      body: created.content || '',
      updatedAt: created.updated_at,
    });
  }
  if (created) await refreshDiagramMentions(env, 'document', created.id, user.id, new URL(request.url).origin, String(body.content || ''));
  return json({ document: created }, 201);
});
