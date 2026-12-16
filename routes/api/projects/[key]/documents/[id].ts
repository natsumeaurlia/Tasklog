import { and, eq, getTableColumns, notExists } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { refreshDiagramMentions } from '#server/diagrams/mentions.ts';
import { deleteAsGuest, parentProblem } from '#server/documents.ts';
import { asText, conflict, error, json, nextUpdatedAt, parseBody } from '#server/http.ts';
import { pruneProjectDocumentSearchIndex, upsertSearchIndex } from '#server/jp-search.ts';
import { orm } from '#server/orm.ts';
import { connectorWriteWhere, projectFallback, requireProject } from '#server/projects.ts';
import { documents, users } from '#server/schema.ts';
import type { DocumentRow } from '#server/types.ts';

const findDocument = (db: D1Database, id: number, projectId: number) =>
  orm(db)
    .select()
    .from(documents)
    .where(and(eq(documents.id, id), eq(documents.project_id, projectId)))
    .get();

// One document with its content. Sign-in and the project are checked before the document id.
export const GET = defineHandler(async (c) => {
  const { denied, project } = await requireProject(c, 'NOT_FOUND');
  if (denied) return denied;
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);

  const document = await findDocument(apiContext(c).env.DB, Number(id), project.id);
  if (!document) return error('ドキュメントが見つかりません', 404, 'NOT_FOUND');
  return json({ document });
});

async function loadDocumentConflictSnapshot(db: D1Database, docId: number, fallback: DocumentRow) {
  const row = await orm(db)
    .select({ ...getTableColumns(documents), updated_by_name: users.name })
    .from(documents)
    .leftJoin(users, eq(users.id, documents.updated_by))
    .where(eq(documents.id, docId))
    .get();
  return row ?? { ...fallback, updated_by_name: null };
}

// Id 0 is not a document: PATCH and DELETE answer it with the generic API 404.
export const PATCH = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return projectFallback(c);
  const { request, env } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;
  const docId = Number(id);
  if (!docId) return apiNotFound(c);

  const body = await parseBody(request);
  const existing = await findDocument(env.DB, docId, project.id);
  if (!existing) return error('ドキュメントが見つかりません', 404);
  const expectedUpdatedAt =
    typeof body.expected_updated_at === 'string' && body.expected_updated_at.length > 0 ? body.expected_updated_at : null;
  if (expectedUpdatedAt !== null && existing.updated_at !== expectedUpdatedAt) {
    return conflict(await loadDocumentConflictSnapshot(env.DB, docId, existing));
  }

  const parentId = body.parent_id !== undefined ? (body.parent_id ? Number(body.parent_id) : null) : existing.parent_id;
  if (parentId !== existing.parent_id) {
    // Where a document sits decides what deleting the one above takes with it.
    if (user.role === 'guest' && existing.created_by !== user.id) {
      return error('ゲストは他のメンバーが作成したドキュメントを移動できません', 403);
    }
    const problem = parentId === null ? null : await parentProblem(env.DB, project.id, parentId, docId);
    if (problem) return error(problem, 400);
  }

  const now = nextUpdatedAt(existing.updated_at);
  const [updated = null] = await orm(env.DB)
    .update(documents)
    .set({
      title: body.title !== undefined ? String(body.title).trim() || existing.title : existing.title,
      content: body.content !== undefined ? String(body.content) : existing.content,
      icon: body.icon !== undefined ? String(body.icon) : existing.icon,
      parent_id: parentId,
      updated_by: user.id,
      updated_at: now,
    })
    .where(
      and(
        eq(documents.id, docId),
        connectorWriteWhere(user, project.id),
        expectedUpdatedAt !== null ? eq(documents.updated_at, expectedUpdatedAt) : undefined
      )
    )
    .returning();
  if (!updated) {
    return conflict(await loadDocumentConflictSnapshot(env.DB, docId, existing));
  }
  await upsertSearchIndex(env.DB, {
    entityType: 'document',
    entityId: updated.id,
    projectId: project.id,
    title: updated.title,
    body: updated.content || '',
    updatedAt: updated.updated_at,
  });
  if (body.content !== undefined)
    await refreshDiagramMentions(env, 'document', docId, user.id, new URL(request.url).origin, updated.content ?? '');
  return json({ document: updated });
});

export const DELETE = defineHandler(async (c) => {
  const id = digitsParam(c, 'id');
  if (id === null) return projectFallback(c);
  const { env } = apiContext(c);
  const { denied, user, project } = await requireProject(c);
  if (denied) return denied;
  const docId = Number(id);
  if (!docId) return apiNotFound(c);

  const db = orm(env.DB);
  const target = and(
    eq(documents.id, docId),
    eq(documents.project_id, project.id),
    user.connector ? eq(documents.title, asText((await parseBody(c.req.raw)).confirm)) : undefined,
    connectorWriteWhere(user, project.id)
  );
  const existing = await db.select({ id: documents.id, created_by: documents.created_by }).from(documents).where(target).get();
  if (!existing) return error('ドキュメントが見つかりません', 404);
  if (user.role === 'guest' && existing.created_by !== user.id) {
    return error('ゲストは他のメンバーが作成したドキュメントを削除できません', 403);
  }
  if (user.connector) {
    // Check in the DELETE itself so a concurrent move cannot turn one deletion into a subtree deletion.
    const children = db.select({ id: documents.id }).from(documents).where(eq(documents.parent_id, docId));
    const { meta } = await db
      .delete(documents)
      .where(and(target, notExists(children)))
      .run();
    if (!meta.changes) return error('ドキュメントが変更されたか、子ドキュメントがあるため削除できません。', 409);
  } else if (user.role !== 'guest') {
    await db.delete(documents).where(target);
  } else if (!(await deleteAsGuest(env.DB, docId, user.id))) {
    return error('配下に他のメンバーが作成したドキュメントがあるため、ゲストは削除できません', 403);
  }
  await pruneProjectDocumentSearchIndex(env.DB, project.id);
  return json({ ok: true });
});
