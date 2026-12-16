import { defineHandler } from 'void';
import {
  ASSIGNED_ISSUE_IDS,
  FROM_ISSUES,
  FROM_PROJECTS,
  PROJECT_PEOPLE,
  selectIssueRows,
  type IssueQuery,
} from '#server/issue-selection.ts';
import { hydrateIssuesWithPeople } from '#server/assignees.ts';
import { ANY_CATEGORY_SQL, CATEGORIES_JSON_COLUMN } from '#server/categories.ts';
import { requireAuth } from '#server/auth.ts';
import { CHECKLIST_COUNT_COLUMNS, CHECKLIST_COUNTS_JOIN } from '#server/checklists.ts';
import { apiContext } from '#server/context.ts';
import { csvEscape, error, json } from '#server/http.ts';
import { PRIORITY_MAP, RESOLUTION_MAP } from '#server/issues.ts';
import { buildFtsQuery, containsLikePattern, ensureSearchIndexBackfilled } from '#server/jp-search.ts';
import { visibleInternalSql, visibleJoinedProject } from '#server/projects.ts';
import type { AuthUser, IssueRow } from '#server/types.ts';

type SqlValue = string | number;

type ParseResult<T> = { value: T; problem: null } | { value: null; problem: string };

type SearchHit = Pick<
  IssueRow,
  | 'id'
  | 'project_id'
  | 'key_id'
  | 'issue_key'
  | 'parent_issue_id'
  | 'summary'
  | 'status_id'
  | 'priority_id'
  | 'resolution_id'
  | 'assignee_id'
  | 'category_id'
  | 'milestone_id'
  | 'start_date'
  | 'due_date'
  | 'start_time'
  | 'due_time'
  | 'estimated_hours'
  | 'actual_hours'
  | 'created_by'
  | 'created_at'
  | 'updated_at'
> & {
  project_key: string;
  project_name: string;
  status_name: string | null;
  status_color: string | null;
  is_closed: number | null;
  issue_type_name: string | null;
  issue_type_color: string | null;
  assignee_name: string | null;
  assignee_color: string | null;
  created_user_name: string | null;
  created_user_color: string | null;
  category_name: string | null;
  categories_json?: string | null;
  milestone_name: string | null;
  parent_issue_key: string | null;
  child_count: number;
  child_closed_count: number;
  attachment_count: number;
  checklist_total?: number;
  checklist_done?: number;
};

interface CommentLine {
  issue_id: number;
  content: string;
  created_at: string;
  author: string | null;
}

/** In an id list, `none` stands for 未設定: the issue has no value in that field. */
const NONE = 'none';

/** Repeatable id parameters and the issue column each narrows. */
const ID_PARAMS: { param: string; column: string; allowsNone: boolean }[] = [
  { param: 'projectId', column: 'i.project_id', allowsNone: false },
  { param: 'issueTypeId', column: 'i.issue_type_id', allowsNone: false },
  { param: 'categoryId', column: 'i.category_id', allowsNone: true },
  { param: 'milestoneId', column: 'i.milestone_id', allowsNone: true },
  { param: 'priorityId', column: 'i.priority_id', allowsNone: false },
  { param: 'createdUserId', column: 'i.created_by', allowsNone: false },
  { param: 'resolutionId', column: 'i.resolution_id', allowsNone: true },
  { param: 'parentIssueId', column: 'i.parent_issue_id', allowsNone: false },
];

/** Parameters that take `true` and the condition each adds. */
const FLAG_PARAMS: Record<string, string> = {
  attachment: 'EXISTS (SELECT 1 FROM attachments a WHERE a.issue_id = i.id)',
  parent: 'EXISTS (SELECT 1 FROM issues ch WHERE ch.parent_issue_id = i.id)',
  notChild: 'i.parent_issue_id IS NULL',
  startDateUnset: "COALESCE(i.start_date, '') = ''",
  dueDateUnset: "COALESCE(i.due_date, '') = ''",
};

/**
 * Inclusive date ranges. Timestamps compare by their date part, the part the screen shows.
 * A range and the 未設定 flag of the same date contradict each other, so asking for both is an error.
 */
const DATE_RANGES: { label: string; since: string; until: string; column: string; unsetFlag: string | null }[] = [
  { label: '登録日', since: 'createdSince', until: 'createdUntil', column: 'substr(i.created_at, 1, 10)', unsetFlag: null },
  { label: '更新日', since: 'updatedSince', until: 'updatedUntil', column: 'substr(i.updated_at, 1, 10)', unsetFlag: null },
  { label: '開始日', since: 'startDateSince', until: 'startDateUntil', column: "COALESCE(i.start_date, '')", unsetFlag: 'startDateUnset' },
  { label: '期限日', since: 'dueDateSince', until: 'dueDateUntil', column: "COALESCE(i.due_date, '')", unsetFlag: 'dueDateUnset' },
];

/** Sort keys and the expressions they order by. Empty nullable values sort last. */
const SORTS: Record<string, { expr: string; nullable: boolean }[]> = {
  issueType: [{ expr: 'it.name', nullable: true }],
  key: [
    { expr: 'p.project_key', nullable: false },
    { expr: 'i.key_id', nullable: false },
  ],
  project: [{ expr: 'p.name', nullable: false }],
  summary: [{ expr: 'i.summary', nullable: false }],
  assignee: [{ expr: 'u.name', nullable: true }],
  status: [{ expr: 'st.display_order', nullable: true }],
  category: [{ expr: 'c.name', nullable: true }],
  // Priority ids run 2 (高) to 4 (低), so negating them makes ascending mean 低 to 高.
  priority: [{ expr: '-i.priority_id', nullable: false }],
  milestone: [{ expr: 'm.name', nullable: true }],
  created: [{ expr: 'i.created_at', nullable: false }],
  startDate: [
    { expr: "NULLIF(i.start_date, '')", nullable: true },
    { expr: 'i.start_time', nullable: false },
  ],
  dueDate: [
    { expr: "NULLIF(i.due_date, '')", nullable: true },
    { expr: "NULLIF(i.due_time, '')", nullable: true },
  ],
  estimatedHours: [{ expr: 'i.estimated_hours', nullable: true }],
  actualHours: [{ expr: 'i.actual_hours', nullable: true }],
  updated: [{ expr: 'i.updated_at', nullable: false }],
  createdUser: [{ expr: 'cu.name', nullable: true }],
  attachment: [{ expr: '(SELECT COUNT(*) FROM attachments a WHERE a.issue_id = i.id)', nullable: false }],
};

const COUNT_MAX = 100;
const COUNT_DEFAULT = 20;

const FROM = `FROM issues i
  JOIN projects p ON p.id = i.project_id
  LEFT JOIN statuses st ON st.id = i.status_id`;

const DETAIL_JOINS = `LEFT JOIN issue_types it ON it.id = i.issue_type_id
  LEFT JOIN users u ON u.id = i.assignee_id
  LEFT JOIN users cu ON cu.id = i.created_by
  LEFT JOIN categories c ON c.id = i.category_id
  LEFT JOIN milestones m ON m.id = i.milestone_id
  LEFT JOIN issues pi ON pi.id = i.parent_issue_id`;

const HIT_BASE_COLUMNS = `i.id, i.project_id, i.key_id, i.issue_key, i.parent_issue_id, i.summary, i.status_id, i.priority_id,
  i.resolution_id, i.assignee_id, i.category_id, i.milestone_id, i.start_date, i.due_date, i.start_time, i.due_time, i.estimated_hours,
  i.actual_hours, i.created_by, i.created_at, i.updated_at,
  p.project_key, p.name AS project_name,
  st.name AS status_name, st.color AS status_color, st.is_closed,
  it.name AS issue_type_name, it.color AS issue_type_color,
  u.name AS assignee_name, u.avatar_color AS assignee_color,
  cu.name AS created_user_name, cu.avatar_color AS created_user_color,
  c.name AS category_name, ${CATEGORIES_JSON_COLUMN}, m.name AS milestone_name, pi.issue_key AS parent_issue_key`;

const CHILD_COUNTS_JOIN = `LEFT JOIN (
  SELECT ch.parent_issue_id,
         COUNT(*) AS child_count,
         SUM(CASE WHEN cst.is_closed = 1 THEN 1 ELSE 0 END) AS child_closed_count
    FROM issues ch
    LEFT JOIN statuses cst ON cst.id = ch.status_id
    WHERE ch.parent_issue_id IN (SELECT id FROM page)
    GROUP BY ch.parent_issue_id
) chc ON chc.parent_issue_id = i.id`;

const ATTACHMENT_COUNTS_JOIN = `LEFT JOIN (
  SELECT a.issue_id, COUNT(*) AS attachment_count
    FROM attachments a
    WHERE a.issue_id IN (SELECT id FROM page)
    GROUP BY a.issue_id
) att ON att.issue_id = i.id`;

interface SearchOrder {
  sort: string;
  orderBy: string;
  offset: number;
  count: number;
}

interface SearchFilter {
  where: string;
  params: SqlValue[];
  hasStatusFilter: boolean;
  projectFirst: boolean;
  candidates?: IssueQuery;
  needsSearchIndex: boolean;
}

function nextDayYmd(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/**
 * `column IN (...)` for any number of values behind one bound parameter. D1 allows 100 bound parameters a
 * statement, and a user may select more rows than that across the condition lists.
 */
const IN_JSON_LIST = 'IN (SELECT value FROM json_each(?))';

/** `YYYY-MM-DD` for a calendar date written `YYYY-MM-DD` or `YYYY/MM/DD`, or null. */
function parseDate(raw: string): string | null {
  const m = /^(\d{4})[-/](\d{2})[-/](\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  return date.toISOString().slice(0, 10) === iso ? iso : null;
}

/** Reads the search conditions of `sp` and narrows them to the projects `user` may see. */
function parseFilter(sp: URLSearchParams, user: AuthUser): ParseResult<SearchFilter> {
  const visible = visibleJoinedProject(user);
  const where = ['p.archived = 0', visible.sql];
  const params: SqlValue[] = [...visible.params];

  for (const { param, column, allowsNone } of ID_PARAMS) {
    const values = sp.getAll(param);
    if (values.length === 0) continue;
    const ids = values.filter((v) => v !== NONE);
    if (ids.some((v) => !/^\d+$/.test(v)) || (!allowsNone && ids.length < values.length)) {
      return { value: null, problem: `${param} には${allowsNone ? '数値か none' : '数値'}を指定してください` };
    }
    const isCategory = param === 'categoryId';
    const terms = ids.length ? [isCategory ? ANY_CATEGORY_SQL : `${column} ${IN_JSON_LIST}`] : [];
    if (ids.length < values.length) terms.push(`${column} IS NULL`);
    where.push(`(${terms.join(' OR ')})`);
    if (ids.length) params.push(...Array<string>(isCategory ? 2 : 1).fill(JSON.stringify(ids.map(Number))));
  }

  const projectFirst =
    (user.role !== 'admin' || !!user.link || sp.has('projectId')) &&
    (sp.has('assigneeId') || sp.has('reviewerId') || sp.has('ballHolderId'));
  let candidates: SearchFilter['candidates'];
  const assigneeValues = sp.getAll('assigneeId');
  if (assigneeValues.length > 0) {
    const ids = assigneeValues.filter((v) => v !== NONE);
    if (ids.some((v) => !/^\d+$/.test(v))) {
      return { value: null, problem: 'assigneeId には数値か none を指定してください' };
    }
    const terms: string[] = [];
    if (ids.length) {
      const jsonIds = JSON.stringify(ids.map(Number));
      terms.push(PROJECT_PEOPLE.assignee);
      if (ids.length === assigneeValues.length) candidates = { sql: ASSIGNED_ISSUE_IDS, params: [jsonIds, jsonIds] };
      params.push(jsonIds, jsonIds);
    }
    if (ids.length < assigneeValues.length) {
      terms.push(
        "(i.assignee_id IS NULL AND NOT EXISTS (SELECT 1 FROM issue_assignees ia WHERE ia.issue_id = i.id AND ia.role = 'assignee'))"
      );
    }
    where.push(`(${terms.join(' OR ')})`);
  }

  const reviewerValues = sp.getAll('reviewerId');
  if (reviewerValues.length > 0) {
    if (reviewerValues.some((v) => !/^\d+$/.test(v))) {
      return { value: null, problem: 'reviewerId には数値を指定してください' };
    }
    const jsonIds = JSON.stringify(reviewerValues.map(Number));
    where.push(PROJECT_PEOPLE.reviewer);
    candidates ??= { sql: `SELECT issue_id FROM issue_assignees WHERE role = 'reviewer' AND user_id ${IN_JSON_LIST}`, params: [jsonIds] };
    params.push(jsonIds);
  }

  const ballValues = sp.getAll('ballHolderId');
  if (ballValues.length > 0) {
    const ids = ballValues.filter((v) => v !== NONE);
    if (ids.some((v) => !/^\d+$/.test(v))) {
      return { value: null, problem: 'ballHolderId には数値か none を指定してください' };
    }
    const terms: string[] = [];
    if (ids.length) {
      const jsonIds = JSON.stringify(ids.map(Number));
      terms.push(PROJECT_PEOPLE.ballHolder);
      if (ids.length === ballValues.length)
        candidates ??= { sql: `SELECT issue_id FROM issue_ball_holders WHERE user_id ${IN_JSON_LIST}`, params: [jsonIds] };
      params.push(jsonIds);
    }
    if (ids.length < ballValues.length) {
      terms.push('NOT EXISTS (SELECT 1 FROM issue_ball_holders ib WHERE ib.issue_id = i.id AND ib.user_id IS NOT NULL)');
    }
    where.push(`(${terms.join(' OR ')})`);
  }

  const statuses = sp.getAll('status').filter((s) => s !== '');
  if (statuses.length) {
    where.push(`st.name ${IN_JSON_LIST}`);
    params.push(JSON.stringify(statuses));
  }

  for (const [param, condition] of Object.entries(FLAG_PARAMS)) {
    const value = sp.get(param);
    if (value === null || value === 'false') continue;
    if (value !== 'true') return { value: null, problem: `${param} には true か false を指定してください` };
    where.push(condition);
  }

  for (const range of DATE_RANGES) {
    const isTimestamp = range.since === 'createdSince' || range.since === 'updatedSince';
    const col = isTimestamp
      ? range.since === 'createdSince'
        ? 'i.created_at'
        : 'i.updated_at'
      : range.unsetFlag === 'startDateUnset'
        ? 'i.start_date'
        : 'i.due_date';
    for (const [raw, isUntil] of [
      [sp.get(range.since), false],
      [sp.get(range.until), true],
    ] as const) {
      if (!raw) continue;
      const date = parseDate(raw);
      if (!date) return { value: null, problem: `${range.label}は YYYY/MM/DD の形式で入力してください` };
      if (range.unsetFlag && sp.get(range.unsetFlag) === 'true') {
        return { value: null, problem: `${range.label}の範囲と未設定は同時に指定できません` };
      }
      if (isUntil) {
        where.push(isTimestamp ? `${col} < ?` : `${col} > '' AND ${col} <= ?`);
        params.push(isTimestamp ? nextDayYmd(date) : date);
      } else {
        where.push(`${col} >= ?`);
        params.push(date);
      }
    }
  }

  const keyword = (sp.get('keyword') || '').trim();
  let needsSearchIndex = false;
  if (keyword) {
    const ftsQuery = buildFtsQuery(keyword, { prefix: true, prefixPhrase: false });
    if (ftsQuery !== null) {
      needsSearchIndex = true;
      where.push(
        `i.id IN (
          SELECT m.entity_id
            FROM search_index_fts
            JOIN search_index_meta m ON m.id = search_index_fts.rowid
           WHERE search_index_fts MATCH ? AND m.entity_type = 'issue'
        )`
      );
      params.push(ftsQuery);
    } else {
      const pattern = containsLikePattern(keyword);
      const commentVis = visibleInternalSql(user, 'i.project_id', 'kc.is_internal');
      where.push(
        `(i.issue_key LIKE ? ESCAPE '\\' OR i.summary LIKE ? ESCAPE '\\' OR i.description LIKE ? ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM issue_comments kc WHERE kc.issue_id = i.id AND ${commentVis.sql} AND kc.content LIKE ? ESCAPE '\\'))`
      );
      params.push(pattern, pattern, pattern, ...commentVis.params, pattern);
    }
  }

  if (user.link || sp.has('projectId') || needsSearchIndex) candidates = undefined;
  return {
    value: { where: where.join(' AND '), params, projectFirst, candidates, hasStatusFilter: statuses.length > 0, needsSearchIndex },
    problem: null,
  };
}

function parseOrder(sp: URLSearchParams): ParseResult<SearchOrder> {
  const sort = sp.get('sort') || 'updated';
  const expressions = Object.hasOwn(SORTS, sort) ? SORTS[sort] : null;
  if (!expressions) return { value: null, problem: `sort には ${Object.keys(SORTS).join(', ')} のいずれかを指定してください` };
  const order = sp.get('order') || 'desc';
  if (order !== 'asc' && order !== 'desc') return { value: null, problem: 'order には asc か desc を指定してください' };
  const direction = order.toUpperCase();
  const offsetRaw = sp.get('offset') || '0';
  const countRaw = sp.get('count') || String(COUNT_DEFAULT);
  if (!/^\d+$/.test(offsetRaw)) return { value: null, problem: 'offset には 0 以上の整数を指定してください' };
  const count = /^\d+$/.test(countRaw) ? Number(countRaw) : 0;
  if (count < 1 || count > COUNT_MAX) return { value: null, problem: `count には 1 から ${COUNT_MAX} の整数を指定してください` };
  const keys = expressions.map(({ expr, nullable }) => (nullable ? `(${expr}) IS NULL, ${expr} ${direction}` : `${expr} ${direction}`));
  return { value: { sort, orderBy: `${keys.join(', ')}, i.id ${direction}`, offset: Number(offsetRaw), count }, problem: null };
}

const SORT_JOINS: Record<string, string> = {
  issueType: 'LEFT JOIN issue_types it ON it.id = i.issue_type_id',
  assignee: 'LEFT JOIN users u ON u.id = i.assignee_id',
  category: 'LEFT JOIN categories c ON c.id = i.category_id',
  milestone: 'LEFT JOIN milestones m ON m.id = i.milestone_id',
  createdUser: 'LEFT JOIN users cu ON cu.id = i.created_by',
};

function pageSortJoins(filter: SearchFilter, sort: string): string {
  const joins: string[] = [];
  if (filter.hasStatusFilter || sort === 'status') joins.push('LEFT JOIN statuses st ON st.id = i.status_id');
  if (SORT_JOINS[sort]) joins.push(SORT_JOINS[sort]);
  return joins.join('\n  ');
}

function csvDate(value: string | null): string {
  return (value || '').slice(0, 10).replace(/-/g, '/');
}

/** Every matching issue as CSV, with one column per comment when `withComments` is set. */
async function csvResponse(
  db: D1Database,
  user: AuthUser,
  filter: SearchFilter,
  order: SearchOrder,
  withComments: boolean
): Promise<Response> {
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(`SELECT ${HIT_BASE_COLUMNS}, i.description ${FROM} ${DETAIL_JOINS} WHERE ${filter.where} ORDER BY ${order.orderBy}`)
      .bind(...filter.params),
  ];
  if (withComments) {
    const commentVis = visibleInternalSql(user, 'i.project_id', 'cm.is_internal');
    // Joined through the same conditions: an id list of every hit would pass D1's limit on bound parameters.
    stmts.push(
      db
        .prepare(
          `SELECT cm.issue_id, cm.content, cm.created_at, cmu.name AS author
             FROM issue_comments cm
             JOIN issues i ON i.id = cm.issue_id
             JOIN projects p ON p.id = i.project_id
             LEFT JOIN statuses st ON st.id = i.status_id
             LEFT JOIN users cmu ON cmu.id = cm.created_by
             WHERE ${filter.where} AND ${commentVis.sql} AND cm.content != ''
             ORDER BY cm.created_at ASC, cm.id ASC`
        )
        .bind(...filter.params, ...commentVis.params)
    );
  }
  const batchRes = await db.batch(stmts);
  const issues = batchRes[0].results as (SearchHit & Pick<IssueRow, 'description'>)[];

  const commentsByIssue = new Map<number, string[]>();
  if (withComments) {
    for (const cm of batchRes[1].results as CommentLine[]) {
      const lines = commentsByIssue.get(cm.issue_id) ?? [];
      lines.push(`${cm.created_at.replace(/-/g, '/')} ${cm.author ?? ''}\n${cm.content}`);
      commentsByIssue.set(cm.issue_id, lines);
    }
  }
  const commentColumns = Math.max(0, ...[...commentsByIssue.values()].map((lines) => lines.length));

  const header = [
    'キー',
    'プロジェクト名',
    '種別',
    '件名',
    '詳細',
    '状態',
    '優先度',
    '完了理由',
    '担当者',
    '登録者',
    'カテゴリー',
    'マイルストーン',
    '開始日',
    '期限日',
    '予定時間',
    '実績時間',
    '登録日',
    '更新日',
    '親課題',
    ...Array.from({ length: commentColumns }, (_, n) => `コメント${n + 1}`),
    '開始時刻',
    '期限時刻',
  ];
  const rows = issues.map((r) => {
    const comments = commentsByIssue.get(r.id) ?? [];
    return [
      r.issue_key,
      r.project_name,
      r.issue_type_name ?? '',
      r.summary,
      r.description ?? '',
      r.status_name ?? '',
      PRIORITY_MAP[r.priority_id] ?? '',
      r.resolution_id === null ? '' : (RESOLUTION_MAP[r.resolution_id] ?? ''),
      r.assignee_name ?? '',
      r.created_user_name ?? '',
      r.category_name ?? '',
      r.milestone_name ?? '',
      csvDate(r.start_date),
      csvDate(r.due_date),
      r.estimated_hours ?? '',
      r.actual_hours ?? '',
      csvDate(r.created_at),
      csvDate(r.updated_at),
      r.parent_issue_key ?? '',
      ...Array.from({ length: commentColumns }, (_, n) => comments[n] ?? ''),
      r.start_time,
      r.due_time,
    ];
  });
  const body = [header, ...rows].map((cells) => cells.map(csvEscape).join(',')).join('\r\n');
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return new Response(`﻿${body}`, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="tasklog-issues-${stamp}${withComments ? '-comments' : ''}.csv"`,
      'Cache-Control': 'no-store',
    },
  });
}

function issueSelection(filter: SearchFilter, page?: SearchOrder) {
  const { candidates, where, params, projectFirst } = filter;
  const fields = page ? 'i.id' : 'COUNT(*) AS total';
  const joins = pageSortJoins(filter, page?.sort ?? '');
  const byProject = projectFirst || (!page && !!candidates) || (page?.sort === 'attachment' && !params.length);
  return selectIssueRows({
    select: (ids) => {
      const from = byProject && !ids ? FROM_PROJECTS : FROM_ISSUES;
      return `SELECT ${fields} ${from} ${joins} WHERE ${where} ${ids} ${page ? 'ORDER BY ' + page.orderBy : ''}`;
    },
    params,
    candidates,
    limit: page?.count,
    offset: page?.offset,
  });
}

/**
 * Cross-project issue search over the projects the caller belongs to (every project for a space admin).
 * The conditions are repeatable query parameters; `format=csv` answers every match as CSV instead of one page.
 */
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;

  const sp = url.searchParams;
  const filter = parseFilter(sp, user);
  if (filter.problem !== null) return error(filter.problem, 400, 'INVALID_PARAMETER');
  const order = parseOrder(sp);
  if (order.problem !== null) return error(order.problem, 400, 'INVALID_PARAMETER');
  if (filter.value.needsSearchIndex) await ensureSearchIndexBackfilled(env.DB);

  if (sp.get('format') === 'csv') return csvResponse(env.DB, user, filter.value, order.value, sp.get('comments') === 'true');

  const count = issueSelection(filter.value);
  const page = issueSelection(filter.value, order.value);
  const [totalRes, issuesRes] = await env.DB.batch([
    env.DB.prepare(count.sql).bind(...count.params),
    env.DB.prepare(
      `WITH page AS MATERIALIZED (${page.sql})
       SELECT ${HIT_BASE_COLUMNS},
              COALESCE(chc.child_count, 0) AS child_count,
              COALESCE(chc.child_closed_count, 0) AS child_closed_count,
              COALESCE(att.attachment_count, 0) AS attachment_count,
              ${CHECKLIST_COUNT_COLUMNS}
         FROM page
         -- Keep the limited page first, even when the outer ORDER BY matches a global issues index.
         CROSS JOIN issues i ON i.id = page.id
         JOIN projects p ON p.id = i.project_id
         LEFT JOIN statuses st ON st.id = i.status_id
         ${DETAIL_JOINS}
         ${CHILD_COUNTS_JOIN}
         ${ATTACHMENT_COUNTS_JOIN}
         ${CHECKLIST_COUNTS_JOIN}
         ORDER BY ${order.value.orderBy}`
    ).bind(...page.params),
  ]);

  const totalRow = totalRes.results[0] as { total: number } | undefined;
  const issues = await hydrateIssuesWithPeople(env.DB, issuesRes.results as SearchHit[]);
  return json({
    issues,
    total: totalRow?.total ?? 0,
    offset: order.value.offset,
    count: order.value.count,
  });
});
