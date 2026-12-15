import { visibleCommentsSql } from '../issues.ts';
import { visibleInternalSql, visibleProjects } from '../projects.ts';
import type { AuthUser, UserRole } from '../types.ts';
import { json } from '../http.ts';
import { DIAGRAM_ISSUE_SCOPE, diagramAccess } from './access.ts';
import { numberParam, visibleDiagram, type DiagramContext } from './api.ts';
import { forbidden, invalid } from './errors.ts';

const roles = ['work', 'bug', 'review', 'test'] as const;
type LinkRole = (typeof roles)[number];

const linkScope = `JOIN (${DIAGRAM_ISSUE_SCOPE}) scope ON scope.diagram_id=l.diagram_id AND scope.project_id=i.project_id`;

export async function searchDiagramIssues(ctx: DiagramContext) {
  const { env, url, user, id } = ctx;
  if (!(await visibleDiagram(ctx)).canEdit) return forbidden();
  const q = url.searchParams.get('q')?.trim() ?? '';
  if (q.length > 200) return invalid('検索は200文字以内で入力してください');
  const offset = numberParam(url.searchParams.get('offset') ?? 0, true);
  const limit = 8;
  const rows = await env.DB.prepare(
    `SELECT i.id,i.issue_key,i.summary,st.name AS status_name,scope.project_name
     FROM (${DIAGRAM_ISSUE_SCOPE}) scope JOIN issues i ON i.project_id=scope.project_id
     LEFT JOIN statuses st ON st.id=i.status_id AND st.project_id=i.project_id
     WHERE scope.diagram_id=? AND scope.role IN ('owner','editor')
       AND (instr(lower(i.issue_key),lower(?))>0 OR instr(lower(i.summary),lower(?))>0)
     ORDER BY (i.issue_key=? COLLATE NOCASE) DESC,i.updated_at DESC,i.id DESC LIMIT ? OFFSET ?`
  )
    .bind(user.id, user.id, id, q, q, q, limit + 1, offset)
    .all();
  return json({ items: rows.results.slice(0, limit), next_offset: rows.results.length > limit ? offset + limit : null }, 200, {
    'Cache-Control': 'private, no-store',
  });
}

export async function diagramLinks(
  db: D1Database,
  diagramId: string,
  actorId: number,
  params: URLSearchParams = new URLSearchParams()
): Promise<unknown> {
  const anchor = params.get('anchor_id');
  const status = params.get('status_id');
  const assignee = params.get('assignee_id');
  const start = params.get('cursor') ?? '';
  const filters = `(? IS NULL OR l.anchor_id=?) AND (? IS NULL OR i.status_id=?)
       AND (? IS NULL OR i.assignee_id=? OR EXISTS (
         SELECT 1 FROM issue_assignees ia WHERE ia.issue_id=i.id AND ia.user_id=? AND ia.role='assignee'
       ))`;
  const args = [anchor, anchor, status, status, assignee, assignee, assignee];
  const rs = await db
    .prepare(
      `SELECT l.id,l.anchor_id,l.role, i.id AS issue_id,i.issue_key,i.summary,i.status_id,i.due_date,
       s.name AS status_name,s.is_closed, i.assignee_id,u.name AS assignee_name,
       (SELECT json_group_array(json_object('id',au.id,'name',au.name))
        FROM issue_assignees ia JOIN users au ON au.id=ia.user_id
        WHERE ia.issue_id=i.id AND ia.role='assignee' AND ia.user_id IS NOT i.assignee_id) AS secondary_json
     FROM diagram_issue_links l JOIN issues i ON l.issue_id=i.id
       ${linkScope}
       LEFT JOIN statuses s ON s.id=i.status_id AND s.project_id=i.project_id
       LEFT JOIN users u ON u.id=i.assignee_id
     WHERE l.diagram_id=? AND l.id>?
       AND ${filters}
     ORDER BY l.id LIMIT 101`
    )
    .bind(actorId, actorId, diagramId, start, ...args)
    .all<{ id: string; assignee_id: number | null; assignee_name: string | null; secondary_json: string }>();
  const count = await db
    .prepare(
      `SELECT COUNT(DISTINCT i.id) AS total,
      COUNT(DISTINCT CASE WHEN s.is_closed=1 THEN i.id END) AS closed,
      COUNT(DISTINCT CASE WHEN s.is_closed=0 THEN i.id END) AS open,
      COUNT(DISTINCT CASE WHEN s.is_closed IS NULL THEN i.id END) AS unknown
     FROM diagram_issue_links l JOIN issues i ON l.issue_id=i.id
       ${linkScope}
       LEFT JOIN statuses s ON s.id=i.status_id AND s.project_id=i.project_id
     WHERE l.diagram_id=?
       AND ${filters}`
    )
    .bind(actorId, actorId, diagramId, ...args)
    .first();
  const items = rs.results.slice(0, 100).map(({ secondary_json, ...row }) => {
    const assignees: { id: number; name: string }[] = JSON.parse(secondary_json);
    if (row.assignee_id !== null && row.assignee_name !== null) assignees.unshift({ id: row.assignee_id, name: row.assignee_name });
    return { ...row, assignees };
  });
  return { items, next_cursor: rs.results.length > 100 ? rs.results[99].id : null, counts: count };
}

export async function linkDiagramIssue(
  db: D1Database,
  diagramId: string,
  actor: AuthUser,
  input: { anchor: string; issue_id: number; role: string }
): Promise<{ id: string; created: boolean } | null> {
  if (!roles.includes(input.role as LinkRole)) return null;
  const id = 'l_' + crypto.randomUUID();
  const insert = db
    .prepare(
      `INSERT INTO diagram_issue_links(id,diagram_id,anchor_id,issue_id,role,created_by)
     SELECT ?,scope.diagram_id,anchor.id,i.id,?,?
     FROM (${DIAGRAM_ISSUE_SCOPE}) scope JOIN issues i ON i.project_id=scope.project_id
     JOIN diagram_anchors anchor ON anchor.diagram_id=scope.diagram_id AND anchor.id=?
     WHERE scope.diagram_id=? AND i.id=? AND scope.role IN ('owner','editor')
     ON CONFLICT(diagram_id,anchor_id,issue_id,role) DO NOTHING`
    )
    .bind(id, input.role, actor.id, actor.id, actor.id, input.anchor, diagramId, input.issue_id);
  const read = db
    .prepare(
      `SELECT l.id FROM diagram_issue_links l JOIN issues i ON i.id=l.issue_id ${linkScope}
     WHERE l.diagram_id=? AND l.anchor_id=? AND l.issue_id=? AND l.role=? AND scope.role IN ('owner','editor')`
    )
    .bind(actor.id, actor.id, diagramId, input.anchor, input.issue_id, input.role);
  const [, result] = await db.batch<{ id: string }>([insert, read]);
  const row = result.results.at(0);
  return row ? { id: row.id, created: row.id === id } : null;
}

export async function readIssueDiagrams(db: D1Database, issueId: number, actor: AuthUser, role: UserRole) {
  const refs = await db
    .prepare(
      `SELECT m.diagram_id, m.anchor_id, m.pinned_rev, m.source_type, m.source_id, m.occurrence
      FROM diagram_mentions m WHERE (m.source_type='issue' AND m.source_id=?)
      OR (m.source_type='comment' AND m.source_id IN (SELECT cm.id FROM issue_comments cm WHERE cm.issue_id=? ${visibleCommentsSql(actor, role)}))
      ORDER BY m.source_type, m.source_id, m.occurrence LIMIT 100`
    )
    .bind(issueId, issueId)
    .all<{ diagram_id: string; anchor_id: string | null }>();
  const explicit = await db
    .prepare(
      `SELECT l.diagram_id,l.anchor_id,l.id,l.role FROM diagram_issue_links l
      JOIN issues i ON i.id=l.issue_id ${linkScope} WHERE l.issue_id=? ORDER BY l.id LIMIT 100`
    )
    .bind(actor.id, actor.id, issueId)
    .all<{ diagram_id: string; anchor_id: string }>();
  const allow = new Map<string, string>();
  const checked = new Set<string>();
  for (const row of [...refs.results, ...explicit.results]) {
    if (checked.has(row.diagram_id)) continue;
    checked.add(row.diagram_id);
    const access = await diagramAccess(db, row.diagram_id, actor.id);
    if (access && !access.archived_at) allow.set(row.diagram_id, access.title);
  }
  const visible = <T extends { diagram_id: string }>(rows: T[]) =>
    rows.flatMap((row) => (allow.has(row.diagram_id) ? [{ ...row, title: allow.get(row.diagram_id) }] : []));
  return { mentions: visible(refs.results), explicit: visible(explicit.results) };
}

export async function readDiagramBacklinks(db: D1Database, id: string, actor: AuthUser, anchor: string | null, after: number) {
  const visibility = visibleProjects(actor, 'a.project_id');
  const internal = visibleInternalSql(actor, 'a.project_id', 'a.internal');
  const rs = await db
    .prepare(
      `
    WITH a AS (
      SELECT 'issue' AS type,id,project_id,issue_key AS label,0 AS internal FROM issues
      UNION ALL SELECT 'comment',cm.id,i.project_id,i.issue_key,cm.is_internal FROM issue_comments cm JOIN issues i ON i.id=cm.issue_id
      UNION ALL SELECT 'wiki',id,project_id,name,is_internal FROM wikis
      UNION ALL SELECT 'document',id,project_id,title,0 FROM documents
    )
    SELECT m.rowid AS cursor,m.source_type,m.source_id,m.occurrence,m.body_hash,m.pinned_rev,m.embedded,m.anchor_id,a.label,a.project_id
    FROM diagram_mentions m JOIN a ON a.type=m.source_type AND a.id=m.source_id
      JOIN projects p ON p.id=a.project_id AND p.archived=0
    WHERE m.diagram_id=? AND (? IS NULL OR m.anchor_id=?) AND m.rowid>?
      AND ${visibility.sql}
      AND ${internal.sql}
    ORDER BY m.rowid LIMIT 101
  `
    )
    .bind(id, anchor, anchor, after, ...visibility.params, ...internal.params)
    .all<{ cursor: number }>();
  return { items: rs.results.slice(0, 100), next_cursor: rs.results.length > 100 ? rs.results[99].cursor : null };
}
