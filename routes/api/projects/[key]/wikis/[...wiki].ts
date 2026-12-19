import { refreshDiagramMentions } from '#server/diagrams/mentions.ts';
import { and, count, desc, eq, getTableColumns, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import type { CloudContext } from 'void';
import { apiContext, apiNotFound, rawParam } from '#server/context.ts';
import { recordActivity } from '#server/db.ts';
import { claimInlineAttachments, deleteWithFiles } from '#server/files.ts';
import { asText, conflict, error, json, nextUpdatedAt, nowSql, parseBody, safeJsonParse } from '#server/http.ts';
import { deleteSearchIndex, upsertSearchIndex } from '#server/jp-search.ts';
import { finishProtectWikiMemories, protectWikiMemoryStatements } from '#server/memory.ts';
import { orm } from '#server/orm.ts';
import { listedFiles } from '#server/project-share.ts';
import {
  connectorWriteWhere,
  featureDisabled,
  hidesInternal,
  isGuestRole,
  parseBoolFlag,
  requireProject,
  wikiNameProblem,
} from '#server/projects.ts';
import { activities, attachments as attachmentsTable, recentlyViewed, stars, users, wikiRevisions, wikis } from '#server/schema.ts';
import { dispatchProjectWebhooks } from '#server/webhooks.ts';
import type { AuthUser, ProjectRow, UserRole, WikiRow } from '#server/types.ts';

type WikiGuard =
  | { denied: Response; user: null; project: null; role: null; wiki: null }
  | { denied: null; user: AuthUser; project: ProjectRow; role: UserRole; wiki: WikiRow };

/** The checks every request for one wiki page passes first: sign-in, the project, then the page by id or name. */
async function requireWiki(c: CloudContext): Promise<WikiGuard> {
  const { env } = apiContext(c);
  const guard = await requireProject(c);
  if (guard.denied) return { ...guard, wiki: null };
  const off = featureDisabled(guard.project, 'wiki');
  if (off) return { denied: off, user: null, project: null, role: null, wiki: null };

  let wikiParam: string;
  try {
    wikiParam = decodeURIComponent(rawParam(c, 'wiki'));
  } catch {
    return { denied: error('Wikiページが見つかりません', 404), user: null, project: null, role: null, wiki: null };
  }
  // A page is named first; a number that names no page is taken as a page id.
  // Connector tools take stable IDs, even if a different page has a numeric name.
  const byName = guard.user.connector
    ? null
    : await env.DB.prepare('SELECT * FROM wikis WHERE project_id = ? AND name = ?').bind(guard.project.id, wikiParam).first<WikiRow>();
  const wiki =
    byName ??
    (/^\d+$/.test(wikiParam)
      ? await env.DB.prepare('SELECT * FROM wikis WHERE project_id = ? AND id = ?')
          .bind(guard.project.id, Number(wikiParam))
          .first<WikiRow>()
      : null);
  if (!wiki || (wiki.is_internal === 1 && hidesInternal(guard.user, guard.role))) {
    return { denied: error('Wikiページが見つかりません', 404), user: null, project: null, role: null, wiki: null };
  }
  return { ...guard, wiki };
}

export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, project, role, wiki } = await requireWiki(c);
  if (denied) return denied;

  const db = orm(env.DB);
  const page = { ...wiki, tags: safeJsonParse(wiki.tags_json, []) };
  const author = (id: number | null) => sql<string>`coalesce((SELECT name FROM ${users} WHERE id = ${id}), '')`;
  const metadata = db
    .select({
      star_count: count(),
      created_by_name: author(wiki.created_by).as('created_by_name'),
      updated_by_name: author(wiki.updated_by).as('updated_by_name'),
    })
    .from(stars)
    .where(and(eq(stars.target_type, 'wiki'), eq(stars.target_id, wiki.id)));
  if (user.connector) return json({ wiki: { ...page, ...(await metadata.get()) } });

  const { content_json } = activities;
  // A guest does not see the versions saved while the page was internal.
  const internalVersions = db
    .select({ version: sql`COALESCE(json_extract(${content_json}, '$.version'), 1)` })
    .from(activities)
    .where(
      and(
        eq(activities.project_id, project.id),
        eq(activities.wiki_id, wiki.id),
        inArray(activities.type, [5, 6]),
        sql`CASE WHEN json_valid(${content_json}) THEN json_extract(${content_json}, '$.is_internal') END = 1`
      )
    );
  const visit = db
    .insert(recentlyViewed)
    .values({ user_id: user.id, target_type: 'wiki', target_id: wiki.id, viewed_at: nowSql() })
    .onConflictDoUpdate({
      target: [recentlyViewed.user_id, recentlyViewed.target_type, recentlyViewed.target_id],
      set: { viewed_at: sql`excluded.viewed_at` },
      setWhere: sql`${recentlyViewed.viewed_at} <> excluded.viewed_at`,
    });
  const [[info], revs, attachments] = await db.batch([
    metadata,
    db
      .select({ ...getTableColumns(wikiRevisions), updated_by_name: sql<string | null>`${users.name}`.as('updated_by_name') })
      .from(wikiRevisions)
      .leftJoin(users, eq(users.id, wikiRevisions.updated_by))
      .where(
        and(eq(wikiRevisions.wiki_id, wiki.id), isGuestRole(user, role) ? notInArray(wikiRevisions.version, internalVersions) : undefined)
      )
      .orderBy(desc(wikiRevisions.version))
      .limit(user.link ? 0 : 30),
    db.select().from(attachmentsTable).where(eq(attachmentsTable.wiki_id, wiki.id)).orderBy(desc(attachmentsTable.created_at)),
    ...(user.link ? [] : [visit]),
  ]);
  return json({
    wiki: { ...page, ...info },
    revisions: revs,
    attachments: listedFiles(c, attachments, wiki.content),
  });
});

async function loadWikiConflictSnapshot(db: D1Database, wikiId: number, fallback: WikiRow) {
  const row = await db
    .prepare(
      `SELECT w.*, u.name as updated_by_name
       FROM wikis w LEFT JOIN users u ON u.id = w.updated_by
       WHERE w.id = ?`
    )
    .bind(wikiId)
    .first<WikiRow & { updated_by_name: string | null }>();
  const base = row ?? { ...fallback, updated_by_name: null };
  return {
    ...base,
    tags: safeJsonParse(base.tags_json, []),
  };
}

export const PATCH = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, project, role, wiki } = await requireWiki(c);
  if (denied) return denied;

  const db = orm(env.DB);
  const body = await parseBody(request);
  const nextIsInternal = body.is_internal !== undefined ? (parseBoolFlag(body.is_internal) ? 1 : 0) : wiki.is_internal;
  if (nextIsInternal === 1 && hidesInternal(user, role)) {
    return error('ゲストユーザーは社内限定Wikiを設定できません', 403, 'FORBIDDEN');
  }
  const hasExpectedVersion = body.expected_version !== undefined && body.expected_version !== null && body.expected_version !== '';
  const expectedVersion = hasExpectedVersion ? Number(body.expected_version) : null;
  const expectedUpdatedAt =
    typeof body.expected_updated_at === 'string' && body.expected_updated_at.length > 0 ? body.expected_updated_at : null;
  const versionMismatch = expectedVersion !== null && (!Number.isFinite(expectedVersion) || expectedVersion !== wiki.version);
  const updatedAtMismatch = expectedUpdatedAt !== null && wiki.updated_at !== expectedUpdatedAt;
  if (versionMismatch || updatedAtMismatch) {
    return conflict(await loadWikiConflictSnapshot(env.DB, wiki.id, wiki));
  }
  const nextName = body.name !== undefined ? String(body.name).trim() || wiki.name : wiki.name;
  if (nextName !== wiki.name) {
    const problem = wikiNameProblem(nextName, isGuestRole(user, role));
    if (problem) return error(problem, 400);
    const dup = await db
      .select({ 1: sql`1` })
      .from(wikis)
      .where(and(eq(wikis.project_id, project.id), eq(wikis.name, nextName), ne(wikis.id, wiki.id)))
      .get();
    if (dup) return error('同じ名前のWikiページが既にあります', 409);
  }
  const nextContent = body.content !== undefined ? String(body.content) : wiki.content;
  const nextTags: string[] =
    body.tags !== undefined
      ? Array.isArray(body.tags)
        ? body.tags.map((t: unknown) => String(t).trim()).filter(Boolean)
        : String(body.tags || '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
      : safeJsonParse(wiki.tags_json, []);
  const nextVersion = (wiki.version || 1) + 1;
  const now = nextUpdatedAt(wiki.updated_at);
  const turningInternal = !wiki.is_internal && nextIsInternal === 1;
  const wikiWhere = and(
    eq(wikis.id, wiki.id),
    connectorWriteWhere(user, wiki.project_id),
    expectedVersion !== null ? eq(wikis.version, expectedVersion) : undefined,
    expectedUpdatedAt !== null ? eq(wikis.updated_at, expectedUpdatedAt) : undefined
  );
  const updateStmt = db
    .update(wikis)
    .set({
      name: nextName,
      content: nextContent,
      tags_json: JSON.stringify(nextTags),
      version: nextVersion,
      // Bound even when undefined (a DB without the column), so it fails as before instead of Drizzle dropping the column.
      is_internal: sql`${sql.param(nextIsInternal, wikis.is_internal)}`,
      updated_by: user.id,
      updated_at: now,
    })
    .where(wikiWhere)
    .returning();

  let updated;
  if (turningInternal) {
    // Commit Wiki update and memory internal-protection atomically so a 409 conflict never mutates related memories.
    const { sql: updateSql, params: updateParams } = updateStmt.toSQL();
    const protectStmts = protectWikiMemoryStatements(
      env.DB,
      project.id,
      wiki.id,
      sql`EXISTS (SELECT 1 FROM wikis w WHERE w.id = ${wiki.id} AND w.version = ${nextVersion} AND w.updated_at = ${now} AND w.is_internal = 1)`
    );
    const batchResults = await env.DB.batch([env.DB.prepare(updateSql).bind(...updateParams), ...protectStmts]);
    updated = (batchResults[0].results as (typeof wiki)[]).at(0);
    if (!updated) return conflict(await loadWikiConflictSnapshot(env.DB, wiki.id, wiki));
    await finishProtectWikiMemories(env, batchResults.slice(1));
  } else {
    updated = (await updateStmt).at(0);
    if (!updated) {
      return conflict(await loadWikiConflictSnapshot(env.DB, wiki.id, wiki));
    }
  }

  await db
    .insert(wikiRevisions)
    .values({ wiki_id: wiki.id, version: nextVersion, name: nextName, content: nextContent, updated_by: user.id, created_at: now })
    .run();
  if (body.content !== undefined) {
    await claimInlineAttachments(env.DB, { projectId: project.id, userId: user.id, text: String(body.content), wikiId: wiki.id });
  }

  await recordActivity(env.DB, {
    projectId: project.id,
    type: 6,
    wikiId: wiki.id,
    content: nextIsInternal === 1 ? { name: nextName, version: nextVersion, is_internal: 1 } : { name: nextName, version: nextVersion },
    userId: user.id,
  });
  if (nextIsInternal === 0) {
    dispatchProjectWebhooks(env, ctx, {
      projectId: project.id,
      event: 'wiki.updated',
      actor: user,
      payload: { wiki_id: wiki.id, wiki_name: nextName, version: nextVersion },
    });
  }

  await upsertSearchIndex(env.DB, {
    entityType: 'wiki',
    entityId: wiki.id,
    projectId: project.id,
    entityKey: nextName,
    title: nextName,
    body: nextContent ?? '',
    updatedAt: now,
    isInternal: updated.is_internal ? 1 : 0,
  });
  if (body.content !== undefined)
    await refreshDiagramMentions(env, 'wiki', updated.id, user.id, new URL(request.url).origin, updated.content ?? '');
  return json({ wiki: { ...updated, tags: nextTags } });
});

export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, wiki } = await requireWiki(c);
  if (denied) return denied;

  const target = and(
    eq(wikis.version, wiki.version),
    eq(wikis.is_internal, wiki.is_internal),
    user.connector ? eq(wikis.name, asText((await parseBody(c.req.raw)).confirm)) : undefined,
    connectorWriteWhere(user, wiki.project_id)
  );
  if (!(await deleteWithFiles(env, 'wiki_id', wiki.id, target)))
    return error('Wikiページが変更されました。再度確認してください。', 409, 'CONFLICT');
  await deleteSearchIndex(env.DB, 'wiki', wiki.id);
  return json({ ok: true });
});

// Other methods answer the wiki 404 for a missing page and the generic API 404 for an existing one.
const otherMethod = defineHandler(async (c) => {
  const { denied } = await requireWiki(c);
  if (denied) return denied;
  return apiNotFound(c);
});

export const POST = otherMethod;
export const PUT = otherMethod;
