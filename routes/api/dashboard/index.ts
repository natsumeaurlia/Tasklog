import { defineHandler } from 'void';
import { ASSIGNED_TO_USER, FROM_ISSUES, FROM_PROJECTS, assignmentCandidates, selectIssueRows } from '#server/issue-selection.ts';
import { hydrateIssuesWithPeople } from '#server/assignees.ts';
import { requireAuth } from '#server/auth.ts';
import { CATEGORIES_JSON_COLUMN } from '#server/categories.ts';
import { apiContext } from '#server/context.ts';
import { addDaysYmd, buildActivityTypeClause } from '#server/dashboard.ts';
import type { ActivityFeedRow } from '#server/dashboard.ts';
import { error, json, safeJsonParse } from '#server/http.ts';
import { visibleInternalSql, visibleJoinedProject, visibleProjects } from '#server/projects.ts';
import { dueTimeOrderSql } from '#server/time-of-day.ts';
import type { IssueRow, ProjectRow } from '#server/types.ts';
import { DASHBOARD_PAGE_SIZE, dashboardIssueMatcher } from '../../../spec/dashboard.ts';

type DashboardProject = ProjectRow & { pinned: number | null };
type MyIssueItem = Pick<
  IssueRow,
  'id' | 'issue_key' | 'summary' | 'priority_id' | 'due_date' | 'start_date' | 'start_time' | 'due_time' | 'assignee_id' | 'category_id'
> & {
  project_key: string;
  project_name: string;
  status_id: number | null;
  status_name: string | null;
  status_color: string | null;
  is_closed: number | null;
  issue_type_name: string | null;
  issue_type_color: string | null;
  categories_json?: string | null;
};

type PillDueRow = {
  c: number;
  due4days?: number | null;
  dueToday?: number | null;
  overdue?: number | null;
};

export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;

  const rawMyFilter = url.searchParams.get('myFilter') || 'assigned';
  const myFilter =
    rawMyFilter === 'created' || rawMyFilter === 'watching' || rawMyFilter === 'reviewing' || rawMyFilter === 'ball_holder'
      ? rawMyFilter
      : 'assigned';
  const dueFilter = url.searchParams.get('dueFilter') || 'all'; // all | 4days | today | overdue
  const activityFilter = url.searchParams.get('activityFilter') || 'all';

  const q = url.searchParams.get('q')?.trim();
  const limit = Number(url.searchParams.get('limit') ?? DASHBOARD_PAGE_SIZE);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit >= Number.MAX_SAFE_INTEGER) return error('取得件数が正しくありません');
  // Date#getTimezoneOffset is negative east of UTC. Clients without an offset use Japan time.
  const tz = Number(url.searchParams.get('tz') ?? -540);
  if (!Number.isInteger(tz) || Math.abs(tz) > 14 * 60) return error('タイムゾーンの指定が正しくありません');
  const todayStr = new Date(Date.now() - tz * 60_000).toISOString().slice(0, 10);
  const plus4Str = addDaysYmd(todayStr, 4);
  const visibleIssue = visibleProjects(user, 'i.project_id');
  // Admins can usually fill the feed from recent activities. Members may have
  // no recent entries, so keep the project index usable for those viewers.
  const visibleAct =
    user.role === 'admin' && !user.link
      ? { sql: 'EXISTS (SELECT 1 FROM projects p WHERE p.id=a.project_id AND p.importing=0)', params: [] }
      : visibleProjects(user, 'a.project_id');
  const actTypeClause = buildActivityTypeClause(activityFilter);

  const dueAggSelect = `COUNT(*) as c,
    SUM(CASE WHEN i.due_date != '' AND i.due_date >= ? AND i.due_date <= ? THEN 1 ELSE 0 END) as due4days,
    SUM(CASE WHEN i.due_date = ? THEN 1 ELSE 0 END) as dueToday,
    SUM(CASE WHEN i.due_date != '' AND i.due_date < ? THEN 1 ELSE 0 END) as overdue`;
  const dueAggParams: (string | number)[] = [todayStr, plus4Str, todayStr, todayStr];

  const projectsStmt = env.DB.prepare(
    user.role === 'admin'
      ? `SELECT p.*, COALESCE(pm.pinned, 0) as pinned
           FROM projects p
           LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
           WHERE p.archived = 0 AND p.importing = 0
           ORDER BY pinned DESC, p.created_at ASC`
      : `SELECT p.*, pm.pinned
           FROM projects p
           JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
           WHERE p.archived = 0 AND p.importing = 0
           ORDER BY pm.pinned DESC, p.created_at ASC`
  ).bind(user.id);

  const candidates = assignmentCandidates(user);
  const joined = visibleJoinedProject(user);
  const assigned = selectIssueRows({
    select: (ids) => `SELECT ${myFilter === 'assigned' ? dueAggSelect : 'COUNT(*) as c'}
       ${ids ? FROM_ISSUES : FROM_PROJECTS} LEFT JOIN statuses st ON st.id = i.status_id
       WHERE COALESCE(st.is_closed, 0) = 0 AND ${joined.sql} AND ${ASSIGNED_TO_USER} ${ids}`,
    params: [...(myFilter === 'assigned' ? dueAggParams : []), ...joined.params, user.id, user.id],
    candidates,
  });
  const assignedStmt = env.DB.prepare(assigned.sql).bind(...assigned.params);

  const reviewingStmt = env.DB.prepare(
    `SELECT ${myFilter === 'reviewing' ? dueAggSelect : 'COUNT(*) as c'}
       FROM issue_assignees ia
       JOIN issues i ON i.id = ia.issue_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE ia.user_id = ? AND ia.role = 'reviewer' AND COALESCE(st.is_closed, 0) = 0 AND ${visibleIssue.sql}`
  ).bind(...(myFilter === 'reviewing' ? dueAggParams : []), user.id, ...visibleIssue.params);

  const ballHolderStmt = env.DB.prepare(
    `SELECT ${myFilter === 'ball_holder' ? dueAggSelect : 'COUNT(*) as c'}
       FROM issue_ball_holders ib
       JOIN issues i ON i.id = ib.issue_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE ib.user_id = ? AND COALESCE(st.is_closed, 0) = 0 AND ${visibleIssue.sql}`
  ).bind(...(myFilter === 'ball_holder' ? dueAggParams : []), user.id, ...visibleIssue.params);

  const createdStmt = env.DB.prepare(
    `SELECT ${myFilter === 'created' ? dueAggSelect : 'COUNT(*) as c'}
       FROM issues i LEFT JOIN statuses st ON st.id = i.status_id
       WHERE COALESCE(st.is_closed, 0) = 0 AND ${visibleIssue.sql} AND i.created_by = ?`
  ).bind(...(myFilter === 'created' ? dueAggParams : []), ...visibleIssue.params, user.id);

  const watchingStmt = env.DB.prepare(
    `SELECT ${myFilter === 'watching' ? dueAggSelect : 'COUNT(*) as c'}
       FROM issue_watchers w
       JOIN issues i ON i.id = w.issue_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE w.user_id = ? AND COALESCE(st.is_closed, 0) = 0 AND ${visibleIssue.sql}`
  ).bind(...(myFilter === 'watching' ? dueAggParams : []), user.id, ...visibleIssue.params);

  const issueWhere = [`COALESCE(st.is_closed, 0) = 0`, joined.sql];
  const issueParams: (string | number)[] = [];
  let myFrom = 'FROM issues i';
  if (myFilter === 'assigned') {
    issueWhere.push(ASSIGNED_TO_USER);
    issueParams.push(...joined.params, user.id, user.id);
  } else if (myFilter === 'reviewing') {
    myFrom = 'FROM issue_assignees ia JOIN issues i ON i.id = ia.issue_id';
    issueWhere.unshift("ia.user_id = ? AND ia.role = 'reviewer'");
    issueParams.push(user.id, ...joined.params);
  } else if (myFilter === 'ball_holder') {
    myFrom = 'FROM issue_ball_holders ib JOIN issues i ON i.id = ib.issue_id';
    issueWhere.unshift('ib.user_id = ?');
    issueParams.push(user.id, ...joined.params);
  } else if (myFilter === 'created') {
    issueWhere.push('i.created_by = ?');
    issueParams.push(...joined.params, user.id);
  } else {
    myFrom = 'FROM issue_watchers w JOIN issues i ON i.id = w.issue_id';
    issueWhere.unshift('w.user_id = ?');
    issueParams.push(user.id, ...joined.params);
  }

  if (dueFilter === 'today') {
    issueWhere.push('i.due_date = ?');
    issueParams.push(todayStr);
  } else if (dueFilter === '4days') {
    issueWhere.push("i.due_date != '' AND i.due_date >= ? AND i.due_date <= ?");
    issueParams.push(todayStr, plus4Str);
  } else if (dueFilter === 'overdue') {
    issueWhere.push("i.due_date != '' AND i.due_date < ?");
    issueParams.push(todayStr);
  }

  const issueFrom = (ids: string) => `${myFilter === 'assigned' && !ids ? FROM_PROJECTS : myFrom + ' JOIN projects p ON p.id=i.project_id'}
       LEFT JOIN statuses st ON st.id = i.status_id`;
  const myCandidates = myFilter === 'assigned' ? candidates : undefined;
  if (q) {
    // SQLite lower() only folds ASCII. Scan just the visible keys and summaries in bounded batches.
    // An immutable ID cursor keeps an edit to due_date or updated_at from moving a row between batches.
    const matches = dashboardIssueMatcher(q);
    const matched: number[] = [];
    const batchSize = 500;
    let before: number | undefined;
    for (;;) {
      const scan = selectIssueRows({
        select: (ids) => `SELECT i.id, i.issue_key, i.summary ${issueFrom(ids)}
          WHERE ${issueWhere.join(' AND ')} ${before === undefined ? '' : 'AND i.id < ?'} ${ids}`,
        pageOrder: 'i.id DESC',
        params: before === undefined ? issueParams : [...issueParams, before],
        candidates: myCandidates,
        limit: batchSize,
      });
      const { results } = await env.DB.prepare(scan.sql)
        .bind(...scan.params)
        .all<Pick<IssueRow, 'id' | 'issue_key' | 'summary'>>();
      for (const row of results) if (matches(row.issue_key, row.summary)) matched.push(row.id);
      if (results.length < batchSize) break;
      before = results[results.length - 1].id;
    }
    issueWhere.push('i.id IN (SELECT value FROM json_each(?))');
    issueParams.push(JSON.stringify(matched));
  }
  const mine = selectIssueRows({
    select: (ids) => `SELECT i.id, i.issue_key, i.summary, i.priority_id, i.due_date, i.start_date, i.start_time, i.updated_at,
              i.due_time, i.assignee_id, i.category_id,
              ${CATEGORIES_JSON_COLUMN},
              p.project_key, p.name as project_name,
              st.id as status_id, st.name as status_name, st.color as status_color, st.is_closed,
              it.name as issue_type_name, it.color as issue_type_color
       ${issueFrom(ids)}
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       WHERE ${issueWhere.join(' AND ')} ${ids}`,
    pageOrder: `CASE WHEN i.due_date = '' THEN 1 ELSE 0 END, i.due_date ASC, ${dueTimeOrderSql('ASC')}, i.updated_at DESC, i.id DESC`,
    params: issueParams,
    candidates: myCandidates,
    limit: limit + 1,
  });
  const myIssuesStmt = env.DB.prepare(mine.sql).bind(...mine.params);

  const visibleInternalAct = visibleInternalSql(
    user,
    'a.project_id',
    "COALESCE(CASE WHEN json_valid(a.content_json) THEN json_extract(a.content_json, '$.is_internal') END, cm_vis.is_internal, w_vis.is_internal, 0)"
  );
  const internalActJoin =
    user.role === 'admin'
      ? ''
      : 'LEFT JOIN issue_comments cm_vis ON cm_vis.id = a.comment_id LEFT JOIN wikis w_vis ON w_vis.id = a.wiki_id';
  const internalActWhere = user.role === 'admin' ? '' : `AND ${visibleInternalAct.sql}`;

  const activitiesStmt = env.DB.prepare(
    `WITH page AS MATERIALIZED (
       SELECT a.*
         FROM activities a
         ${internalActJoin}
         WHERE (a.project_id IS NULL OR ${visibleAct.sql}) ${actTypeClause ? `AND ${actTypeClause}` : ''} ${internalActWhere}
         ORDER BY a.created_at DESC
         LIMIT 50
     )
     SELECT a.*, p.project_key, p.name as project_name,
              u.name as user_name, u.user_id as user_handle, u.avatar_color as user_color,
              i.issue_key, i.summary as issue_summary,
              w.name as wiki_name,
              COALESCE(sc.star_count, 0) as star_count
       FROM page a
       LEFT JOIN projects p ON p.id = a.project_id
       LEFT JOIN users u ON u.id = a.created_by
       LEFT JOIN issues i ON i.id = a.issue_id
       LEFT JOIN wikis w ON w.id = a.wiki_id
       LEFT JOIN (
         SELECT target_id, COUNT(*) AS star_count
           FROM stars
           WHERE target_type = 'activity' AND target_id IN (SELECT id FROM page)
           GROUP BY target_id
       ) sc ON sc.target_id = a.id
       ORDER BY a.created_at DESC`
  ).bind(...visibleAct.params, ...visibleInternalAct.params);

  const [projectsRes, assignedRes, reviewingRes, ballHolderRes, createdRes, watchingRes, myIssuesRes, activitiesRes] = await env.DB.batch([
    projectsStmt,
    assignedStmt,
    reviewingStmt,
    ballHolderStmt,
    createdStmt,
    watchingStmt,
    myIssuesStmt,
    activitiesStmt,
  ]);

  const assignedCnt = (assignedRes.results[0] as PillDueRow | undefined) ?? { c: 0 };
  const reviewingCnt = (reviewingRes.results[0] as PillDueRow | undefined) ?? { c: 0 };
  const ballHolderCnt = (ballHolderRes.results[0] as PillDueRow | undefined) ?? { c: 0 };
  const createdCnt = (createdRes.results[0] as PillDueRow | undefined) ?? { c: 0 };
  const watchingCnt = (watchingRes.results[0] as PillDueRow | undefined) ?? { c: 0 };
  const activeDue: PillDueRow =
    myFilter === 'assigned'
      ? assignedCnt
      : myFilter === 'reviewing'
        ? reviewingCnt
        : myFilter === 'ball_holder'
          ? ballHolderCnt
          : myFilter === 'created'
            ? createdCnt
            : watchingCnt;

  const page = myIssuesRes.results as (MyIssueItem & { updated_at: string })[];
  const myIssues = await hydrateIssuesWithPeople(
    env.DB,
    page.slice(0, limit).map(({ updated_at: _sort, ...issue }) => issue)
  );
  const reviewCount = reviewingCnt.c || 0;
  const ballCount = ballHolderCnt.c || 0;

  return json({
    projects: projectsRes.results as DashboardProject[],
    myIssues,
    myIssuesHasMore: page.length > limit,
    reviewCount,
    ballCount,
    counts: {
      assigned: assignedCnt.c || 0,
      reviewing: reviewCount,
      ball_holder: ballCount,
      created: createdCnt.c || 0,
      watching: watchingCnt.c || 0,
      due4days: Number(activeDue.due4days || 0),
      dueToday: Number(activeDue.dueToday || 0),
      overdue: Number(activeDue.overdue || 0),
    },
    activities: (activitiesRes.results as ActivityFeedRow[]).map((a) => ({
      ...a,
      content: safeJsonParse(a.content_json, {}),
    })),
  });
});
