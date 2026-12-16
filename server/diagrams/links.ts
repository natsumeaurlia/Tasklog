import { parseAnchorTarget } from '../../spec/diagrams/anchor.ts';
import { checkRevisionTarget, type Revision } from './revisions.ts';
import { visibleCommentsSql } from '../issues.ts';
import { visibleInternalSql, visibleJoinedProject } from '../projects.ts';
import type { AuthUser, UserRole } from '../types.ts';
import { json } from '../http.ts';
import { DIAGRAM_ISSUE_SCOPE, READABLE_ISSUE_SCOPE, VISIBLE_SPACES } from './access.ts';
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
  const match = q ? 'AND (instr(lower(i.issue_key),lower(?))>0 OR instr(lower(i.summary),lower(?))>0)' : '';
  const priority = q ? '(i.issue_key=? COLLATE NOCASE) DESC,' : '';
  const rows = await env.DB.prepare(
    `SELECT i.id,i.issue_key,i.summary,st.name AS status_name,scope.project_name
     FROM (${DIAGRAM_ISSUE_SCOPE}) scope JOIN issues i ON i.project_id=scope.project_id
     LEFT JOIN statuses st ON st.id=i.status_id AND st.project_id=i.project_id
     WHERE scope.diagram_id=? AND scope.role IN ('owner','editor')
       ${match}
     ORDER BY ${priority}i.updated_at DESC,i.id DESC LIMIT ? OFFSET ?`
  )
    .bind(user.id, user.id, id, ...(q ? [q, q, q] : []), limit + 1, offset)
    .all();
  return json({ items: rows.results.slice(0, limit), next_offset: rows.results.length > limit ? offset + limit : null }, 200, {
    'Cache-Control': 'private, no-store',
  });
}

// A small diagram already has all visible links on the first page. Multiple
// anchors may refer to the same issue, so count each issue only once.
function progressCounts(rows: { issue_id: number; is_closed: number | null }[]) {
  const issues = new Map(rows.map((row) => [row.issue_id, row.is_closed]));
  const counts = { total: issues.size, closed: 0, open: 0, unknown: 0 };
  for (const status of issues.values()) {
    if (status === 1) counts.closed++;
    else if (status === 0) counts.open++;
    else if (status === null) counts.unknown++;
  }
  return counts;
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
    .all<{
      id: string;
      issue_id: number;
      is_closed: number | null;
      assignee_id: number | null;
      assignee_name: string | null;
      secondary_json: string;
    }>();
  const count =
    !start && rs.results.length <= 100
      ? progressCounts(rs.results)
      : await db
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
  { DB: db, STORAGE: storage }: Pick<DiagramContext['env'], 'DB' | 'STORAGE'>,
  diagramId: string,
  actor: AuthUser,
  input: { anchor: string; issue_id: number; role: string }
): Promise<{ id: string; created: boolean } | null> {
  if (!roles.includes(input.role as LinkRole)) return null;
  let checkedHead: number | null = null;
  if (input.anchor !== 'whole') {
    const row = await db
      .prepare(
        `SELECT r.*,a.target_json,a.created_rev
       FROM (${DIAGRAM_ISSUE_SCOPE}) scope JOIN issues i ON i.project_id=scope.project_id
       JOIN diagram_anchors a ON a.diagram_id=scope.diagram_id AND a.id=?
       JOIN diagram_revisions r ON r.diagram_id=scope.diagram_id AND r.rev=scope.head
       WHERE scope.diagram_id=? AND i.id=? AND scope.role IN ('owner','editor')`
      )
      .bind(actor.id, actor.id, input.anchor, diagramId, input.issue_id)
      .first<Revision & { target_json: string; created_rev: number }>();
    if (!row || row.created_rev > row.rev) return null;
    if (row.created_rev !== row.rev) await checkRevisionTarget(storage, row, parseAnchorTarget(JSON.parse(row.target_json)));
    checkedHead = row.rev;
  }
  const id = 'l_' + crypto.randomUUID();
  const insert = db
    .prepare(
      `INSERT INTO diagram_issue_links(id,diagram_id,anchor_id,issue_id,role,created_by)
     SELECT ?,scope.diagram_id,anchor.id,i.id,?,?
     FROM (${DIAGRAM_ISSUE_SCOPE}) scope JOIN issues i ON i.project_id=scope.project_id
     JOIN diagram_anchors anchor ON anchor.diagram_id=scope.diagram_id AND anchor.id=?
     WHERE scope.diagram_id=? AND i.id=? AND scope.role IN ('owner','editor')
       AND (? IS NULL OR scope.head=?)
     ON CONFLICT(diagram_id,anchor_id,issue_id,role) DO NOTHING`
    )
    .bind(id, input.role, actor.id, actor.id, actor.id, input.anchor, diagramId, input.issue_id, checkedHead, checkedHead);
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
  const refs = db
    .prepare(
      `WITH refs AS (
      SELECT m.diagram_id, m.anchor_id, m.pinned_rev, m.source_type, m.source_id, m.occurrence
      FROM diagram_mentions m WHERE m.body_hash<>'' AND ((m.source_type='issue' AND m.source_id=?)
      OR (m.source_type='comment' AND m.source_id IN (SELECT cm.id FROM issue_comments cm WHERE cm.issue_id=? ${visibleCommentsSql(actor, role)})))
    )
    SELECT refs.*,d.title FROM refs
    JOIN diagrams d ON d.id=refs.diagram_id AND d.archived_at IS NULL
    JOIN (${VISIBLE_SPACES}) s ON s.id=d.space_id
    ORDER BY refs.source_type,refs.source_id,refs.occurrence LIMIT 100`
    )
    .bind(issueId, issueId, actor.id);
  const links = db
    .prepare(
      `SELECT l.diagram_id,l.anchor_id,l.id,l.role,scope.title FROM diagram_issue_links l
     JOIN issues i ON i.id=l.issue_id JOIN (${READABLE_ISSUE_SCOPE}) scope ON scope.diagram_id=l.diagram_id AND scope.project_id=i.project_id WHERE l.issue_id=? ORDER BY l.id LIMIT 100`
    )
    .bind(actor.id, actor.id, issueId);
  const [mentions, explicit] = await db.batch([refs, links]);
  return { mentions: mentions.results, explicit: explicit.results };
}

export async function readDiagramBacklinks(db: D1Database, id: string, actor: AuthUser, anchor: string | null, after: number) {
  const visibility = visibleJoinedProject(actor);
  const internal = visibleInternalSql(actor, 'a.project_id', 'a.internal');
  const rs = await db
    .prepare(
      `
    WITH a AS (
      SELECT m.rowid AS cursor,m.source_type,m.source_id,m.occurrence,m.body_hash,m.pinned_rev,m.embedded,m.anchor_id,
             COALESCE(i.issue_key,w.name,doc.title) AS label,
             COALESCE(i.project_id,w.project_id,doc.project_id) AS project_id,
             COALESCE(cm.is_internal,w.is_internal,0) AS internal
      FROM diagram_mentions m
      LEFT JOIN issue_comments cm ON m.source_type='comment' AND cm.id=m.source_id
      LEFT JOIN issues i ON i.id=CASE m.source_type WHEN 'issue' THEN m.source_id WHEN 'comment' THEN cm.issue_id END
      LEFT JOIN wikis w ON m.source_type='wiki' AND w.id=m.source_id
      LEFT JOIN documents doc ON m.source_type='document' AND doc.id=m.source_id
      WHERE m.body_hash<>'' AND m.diagram_id=? AND (? IS NULL OR m.anchor_id=?) AND m.rowid>?
    )
    SELECT a.cursor,a.source_type,a.source_id,a.occurrence,a.body_hash,a.pinned_rev,a.embedded,a.anchor_id,a.label,a.project_id
    FROM a JOIN projects p ON p.id=a.project_id AND p.archived=0
    WHERE ${visibility.sql} AND ${internal.sql}
    ORDER BY a.cursor LIMIT 101
  `
    )
    .bind(id, anchor, anchor, after, ...visibility.params, ...internal.params)
    .all<{ cursor: number }>();
  return { items: rs.results.slice(0, 100), next_cursor: rs.results.length > 100 ? rs.results[99].cursor : null };
}
