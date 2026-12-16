import { refreshDiagramMentions } from '#server/diagrams/mentions.ts';
import { and, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { recordActivity } from '#server/db.ts';
import { json, error, parseBody, nowSql, safeJsonParse } from '#server/http.ts';
import { claimInlineAttachments } from '#server/files.ts';
import { buildFtsQuery, containsLikePattern, ensureSearchIndexBackfilled, upsertSearchIndex } from '#server/jp-search.ts';
import { orm } from '#server/orm.ts';
import { featureDisabled, hidesInternal, parseBoolFlag, requireProject, wikiNameProblem } from '#server/projects.ts';
import { wikiRevisions, wikis } from '#server/schema.ts';
import { dispatchProjectWebhooks } from '#server/webhooks.ts';
import type { WikiRow } from '#server/types.ts';

type WikiListItem = Pick<WikiRow, 'id' | 'project_id' | 'name' | 'tags_json' | 'version' | 'is_internal' | 'created_at' | 'updated_at'> & {
  updated_by_name: string | null;
  star_count: number;
};

// List wikis
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  const off = featureDisabled(project, 'wiki');
  if (off) return off;

  const publicFilter = hidesInternal(user, role) ? 'AND w.is_internal = 0' : '';
  const q = (url.searchParams.get('q') || '').trim();
  const tag = (url.searchParams.get('tag') || '').trim();

  let sql = `SELECT w.id, w.project_id, w.name, w.tags_json, w.version, w.is_internal, w.created_at, w.updated_at,
                      u.name as updated_by_name,
                      COALESCE(sc.star_count, 0) as star_count
               FROM wikis w
               LEFT JOIN users u ON u.id = w.updated_by
               LEFT JOIN (
                 SELECT target_id, COUNT(*) as star_count
                   FROM stars
                   WHERE target_type = 'wiki' AND target_id IN (SELECT id FROM wikis WHERE project_id = ?)
                   GROUP BY target_id
               ) sc ON sc.target_id = w.id
               WHERE w.project_id = ? ${publicFilter}`;
  const params: (string | number)[] = [project.id, project.id];
  if (q) {
    // Filling the index writes, and a link writes nothing, so it searches the pages themselves.
    if (!user.link) await ensureSearchIndexBackfilled(env.DB);
    const ftsQuery = buildFtsQuery(q);
    if (ftsQuery !== null && !user.link) {
      sql +=
        " AND w.id IN (SELECT m.entity_id FROM search_index_fts JOIN search_index_meta m ON m.id = search_index_fts.rowid WHERE search_index_fts MATCH ? AND m.entity_type = 'wiki' AND m.project_id = ?)";
      params.push(ftsQuery, project.id);
    } else {
      const pattern = containsLikePattern(q);
      sql += " AND (w.name LIKE ? ESCAPE '\\' OR w.content LIKE ? ESCAPE '\\')";
      params.push(pattern, pattern);
    }
  }
  if (tag) {
    sql += ' AND w.tags_json LIKE ?';
    params.push(`%"${tag}"%`);
  }
  // char(1) for `/` sorts a page's descendants before siblings such as `a-b` and `a b`.
  sql += " ORDER BY CASE WHEN w.name = 'Home' OR w.name GLOB 'Home/*' THEN 0 ELSE 1 END, replace(w.name, '/', char(1)) ASC";
  // Tags follow plain page-name order with Home first, not the nested order of the list.
  const tagOrder = q || tag ? '' : " ORDER BY CASE WHEN name = 'Home' THEN 0 ELSE 1 END, name";

  const [list, tagRows] = await env.DB.batch([
    env.DB.prepare(sql).bind(...params),
    env.DB.prepare(`SELECT w.tags_json FROM wikis w WHERE w.project_id = ? ${publicFilter}${tagOrder}`).bind(project.id),
  ]);
  const allWikis = (list.results as WikiListItem[]).map((w) => ({ ...w, tags: safeJsonParse(w.tags_json, []) }));

  const tagCounts: Record<string, number> = {};
  for (const r of tagRows.results as Pick<WikiRow, 'tags_json'>[]) {
    for (const t of safeJsonParse(r.tags_json, [])) {
      tagCounts[t] = (tagCounts[t] || 0) + 1;
    }
  }
  return json({
    wikis: allWikis,
    tags: Object.entries(tagCounts).map(([name, count]) => ({ name, count })),
  });
});

// Create wiki
export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  const off = featureDisabled(project, 'wiki');
  if (off) return off;

  const body = await parseBody(request);
  const isInternal = parseBoolFlag(body.is_internal);
  const publicOnly = hidesInternal(user, role);
  if (isInternal && publicOnly) {
    return error('ゲストユーザーは社内限定Wikiを作成できません', 403, 'FORBIDDEN');
  }
  const name = String(body.name || '').trim();
  if (!name) return error('Wikiページ名を入力してください', 400);
  const problem = wikiNameProblem(name, publicOnly);
  if (problem) return error(problem, 400);

  const db = orm(env.DB);
  const exists = await db
    .select({ id: wikis.id })
    .from(wikis)
    .where(and(eq(wikis.project_id, project.id), eq(wikis.name, name)))
    .get();
  if (exists) return error('同名のWikiページが既に存在します', 409);

  const tags: string[] = Array.isArray(body.tags)
    ? body.tags.map((t: unknown) => String(t).trim()).filter(Boolean)
    : String(body.tags || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
  const now = nowSql();
  const res = await db
    .insert(wikis)
    .values({
      project_id: project.id,
      name,
      content: String(body.content || ''),
      tags_json: JSON.stringify(tags),
      version: 1,
      is_internal: isInternal ? 1 : 0,
      created_by: user.id,
      updated_by: user.id,
      created_at: now,
      updated_at: now,
    })
    .run();

  const wikiId = res.meta.last_row_id;
  await upsertSearchIndex(env.DB, {
    entityType: 'wiki',
    entityId: wikiId,
    projectId: project.id,
    entityKey: name,
    title: name,
    body: String(body.content || ''),
    updatedAt: now,
    isInternal: isInternal ? 1 : 0,
  });
  await claimInlineAttachments(env.DB, { projectId: project.id, userId: user.id, text: String(body.content || ''), wikiId });
  const [, [created]] = await db.batch([
    db
      .insert(wikiRevisions)
      .values({ wiki_id: wikiId, version: 1, name, content: String(body.content || ''), updated_by: user.id, created_at: now }),
    db.select().from(wikis).where(eq(wikis.id, wikiId)),
  ]);

  await recordActivity(env.DB, {
    projectId: project.id,
    type: 5,
    wikiId,
    content: isInternal ? { name, is_internal: 1 } : { name },
    userId: user.id,
  });
  if (!isInternal) {
    dispatchProjectWebhooks(env, ctx, {
      projectId: project.id,
      event: 'wiki.created',
      actor: user,
      payload: { wiki_id: wikiId, wiki_name: name },
    });
  }

  await refreshDiagramMentions(env, 'wiki', wikiId, user.id, new URL(request.url).origin, String(body.content || ''));
  return json({ wiki: { ...created, tags } }, 201);
});

// Every other method needs a wiki and the path names none, so after the sign-in and project checks
// these answer the wiki 404.
const missingWiki = defineHandler(async (c) => {
  const { denied } = await requireProject(c);
  if (denied) return denied;
  return error('Wikiページが見つかりません', 404);
});

export const PUT = missingWiki;
export const PATCH = missingWiki;
export const DELETE = missingWiki;
