import { and, count, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { buildActivityTypeClause } from '#server/dashboard.ts';
import type { ActivityFeedRow } from '#server/dashboard.ts';
import { diagramsEnabled } from '#server/diagrams/access.ts';
import { publicCropIds } from '#server/diagrams/public-crop.ts';
import { json, safeJsonParse } from '#server/http.ts';
import { orm, rawBatchItem } from '#server/orm.ts';
import { isGuestRole, requireProject } from '#server/projects.ts';
import { issueCategories, issues } from '#server/schema.ts';
import type { CategoryRow, MilestoneRow, ProjectMemberRow, StatusRow, UserRow } from '#server/types.ts';

type StatusStat = Pick<StatusRow, 'id' | 'name' | 'color' | 'is_closed'> & { count: number };
type MilestoneStat = Pick<MilestoneRow, 'id' | 'name' | 'start_date' | 'release_due_date'> & {
  total_count: number;
  closed_count: number | null;
};
type CategoryStat = Pick<CategoryRow, 'id' | 'name'> & { total_count: number; closed_count: number | null };
type Counts = { total_count: number; closed_count: number };
type HomeMember = Pick<UserRow, 'id' | 'name' | 'avatar_color'> & Pick<ProjectMemberRow, 'role'>;
type Burndown = {
  milestone: MilestoneStat;
  total: number;
  remaining: number;
  closed: number;
  /** Open issues of the milestone at the end of each day from its start (two years back at most) up to today, from the recorded status changes. */
  series: { date: string; remaining: number }[];
};

const DAY_MS = 24 * 60 * 60 * 1000;
// A start date imported or stored before dates were checked can lie any number of years back.
const MAX_BURNDOWN_DAYS = 730;

/**
 * The burndown of the milestone in progress: the first one with a start and a release date that is not over,
 * or else the last one that ended. An issue counts from the day it was added until the day a status change
 * closed it; an issue without status changes stays in the state it has now.
 */
async function buildBurndown(
  db: D1Database,
  statuses: Pick<StatusRow, 'id' | 'name' | 'color' | 'is_closed'>[],
  milestones: MilestoneStat[],
  guest: boolean
): Promise<Burndown | null> {
  const today = new Date().toISOString().slice(0, 10);
  const dated = milestones.filter((m) => m.start_date && m.release_due_date && m.start_date <= m.release_due_date);
  const milestone = dated.find((m) => m.release_due_date! >= today) ?? dated.at(-1);
  if (!milestone || Number(milestone.total_count) === 0) return null;

  const { results: issues } = await db
    .prepare(
      'SELECT i.id, i.created_at, COALESCE(s.is_closed, 0) AS is_closed FROM issues i LEFT JOIN statuses s ON s.id = i.status_id WHERE i.milestone_id = ?'
    )
    .bind(milestone.id)
    .all<{ id: number; created_at: string; is_closed: number }>();
  if (issues.length === 0) return null;

  const closedById = new Map(statuses.map((st) => [st.id, st.is_closed === 1]));
  const closedByName = new Map(statuses.map((st) => [st.name, st.is_closed === 1]));
  const isClosedEntry = (id: unknown, name: unknown): boolean =>
    typeof id === 'number' && closedById.has(id) ? closedById.get(id)! : (closedByName.get(String(name)) ?? false);
  const { results: logs } = await db
    .prepare(
      `SELECT issue_id, created_at, change_log_json FROM issue_comments
       WHERE issue_id IN (SELECT value FROM json_each(?)) AND change_log_json LIKE '%"status_id"%' ${guest ? 'AND is_internal = 0' : ''}
       ORDER BY created_at ASC, id ASC`
    )
    .bind(JSON.stringify(issues.map((i) => i.id)))
    .all<{ issue_id: number; created_at: string; change_log_json: string }>();

  // Each issue's closed state over time: the state before its first status change, then the state after each one.
  const timelines = new Map<number, { initiallyClosed: boolean; changes: { day: string; closed: boolean }[] }>();
  for (const issue of issues) timelines.set(issue.id, { initiallyClosed: issue.is_closed === 1, changes: [] });
  for (const log of logs) {
    const timeline = timelines.get(log.issue_id);
    const entry = (
      safeJsonParse(log.change_log_json, []) as {
        field?: string;
        old?: unknown;
        new?: unknown;
        old_id?: unknown;
        new_id?: unknown;
      }[]
    ).find((e) => e.field === 'status_id');
    if (!timeline || !entry) continue;
    if (timeline.changes.length === 0) timeline.initiallyClosed = isClosedEntry(entry.old_id, entry.old);
    timeline.changes.push({ day: log.created_at.slice(0, 10), closed: isClosedEntry(entry.new_id, entry.new) });
  }

  const last = milestone.release_due_date! < today ? milestone.release_due_date! : today;
  const end = Date.parse(last);
  const days: string[] = [];
  for (let t = Math.max(Date.parse(milestone.start_date!), end - MAX_BURNDOWN_DAYS * DAY_MS); t <= end; t += DAY_MS) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  // Every check compares the days as strings, and a day past year 9999 or before year 0 is out of string order.
  const sorted = days.toSorted();
  const dayIndex = (day: string) => {
    let [lo, hi] = [0, sorted.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < day) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const delta = Array.from({ length: sorted.length + 1 }, () => 0);
  for (const issue of issues) {
    const created = dayIndex(issue.created_at.slice(0, 10));
    const { initiallyClosed, changes } = timelines.get(issue.id)!;
    // A day takes the state of the last listed change made by then, so a change holds until a later-listed one applies.
    let until = sorted.length;
    for (const change of [{ day: '', closed: initiallyClosed }, ...changes].reverse()) {
      const from = Math.max(dayIndex(change.day), created);
      if (!change.closed && from < until) {
        delta[from]++;
        delta[until]--;
      }
      until = Math.min(until, from);
    }
  }
  let remaining = 0;
  const remainingOn = new Map(sorted.map((day, index) => [day, (remaining += delta[index])]));
  const series = days.map((date) => ({ date, remaining: remainingOn.get(date)! }));

  const total = issues.length;
  const closed = issues.filter((i) => i.is_closed === 1).length;
  return { milestone, total, remaining: total - closed, closed, series };
}

// Project Home summary
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  const guest = isGuestRole(user, role);
  const guestActJoin = guest
    ? 'LEFT JOIN issue_comments cm_vis ON cm_vis.id = a.comment_id LEFT JOIN wikis w_vis ON w_vis.id = a.wiki_id'
    : '';
  // The flag recorded with an activity wins: the text it copied stays internal after the note is deleted or the page made public.
  // SQLite raises on JSON nested deeper than it reads, so such an activity is judged by the current flags alone.
  const recorded = (path: string) => `CASE WHEN json_valid(a.content_json) THEN json_extract(a.content_json, '${path}') END`;
  const guestActWhere = guest
    ? `AND COALESCE(${recorded('$.is_internal')}, cm_vis.is_internal, w_vis.is_internal, 0) = 0
       ${user.link ? `AND NOT ${buildActivityTypeClause('git')} AND ${recorded('$.via')} IS NOT 'github'` : ''}`
    : '';

  const activityFilter = url.searchParams.get('activityFilter') || 'all';
  const actTypeClause = buildActivityTypeClause(activityFilter);
  const db = orm(env.DB);
  const issueAgg = rawBatchItem(
    env.DB,
    db
      .select({ status_id: issues.status_id, milestone_id: issues.milestone_id, category_id: issues.category_id, cnt: count().as('cnt') })
      .from(issues)
      .where(eq(issues.project_id, project.id))
      .groupBy(issues.status_id, issues.milestone_id, issues.category_id)
  );
  const otherCategories = rawBatchItem(
    env.DB,
    db
      .select({ status_id: issues.status_id, category_id: issueCategories.category_id, cnt: count().as('cnt') })
      .from(issueCategories)
      .innerJoin(issues, eq(issues.id, issueCategories.issue_id))
      .where(and(eq(issues.project_id, project.id), sql`${issueCategories.category_id} IS NOT ${issues.category_id}`))
      .groupBy(issues.status_id, issueCategories.category_id)
  );

  const [statusesRes, milestonesRes, categoriesRes, issueAggRes, otherCategoriesRes, membersRes, activitiesRes] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, color, is_closed FROM statuses WHERE project_id = ? ORDER BY display_order ASC').bind(project.id),
    env.DB.prepare(
      'SELECT id, name, start_date, release_due_date FROM milestones WHERE project_id = ? AND archived = 0 ORDER BY release_due_date ASC, id ASC'
    ).bind(project.id),
    env.DB.prepare('SELECT id, name FROM categories WHERE project_id = ? ORDER BY display_order ASC, name ASC, id ASC').bind(project.id),
    // Single covering index scan across `idx_issues_proj_stats` computes status, milestone, and category stats together.
    issueAgg.statement,
    // Non-primary categories attached to issues, which the primary-column aggregation above does not count.
    otherCategories.statement,
    env.DB.prepare(
      `SELECT u.id, u.name, u.avatar_color, CASE WHEN u.role = 'guest' THEN 'member' ELSE pm.role END AS role
         FROM project_members pm JOIN users u ON u.id = pm.user_id
         WHERE pm.project_id = ? ORDER BY u.name ASC`
    ).bind(project.id),
    env.DB.prepare(
      `WITH page AS (
         SELECT a.*
           FROM activities a
           ${guestActJoin}
           WHERE a.project_id = ? ${actTypeClause ? `AND ${actTypeClause}` : ''} ${guestActWhere}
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
    ).bind(project.id),
  ]);

  const rawStatuses = statusesRes.results as Pick<StatusRow, 'id' | 'name' | 'color' | 'is_closed'>[];
  const closedStatusIds = new Set(rawStatuses.filter((s) => s.is_closed === 1).map((s) => s.id));
  const statusTotals = new Map<number, number>();
  const milestoneTotals = new Map<number, { total: number; closed: number }>();
  const categoryTotals = new Map<number, { total: number; closed: number }>();
  const uncategorized: Counts = { total_count: 0, closed_count: 0 };

  const isClosed = (statusId: number | null) => statusId !== null && closedStatusIds.has(statusId);
  const tally = (totals: Map<number, { total: number; closed: number }>, id: number, cnt: number, closed: boolean) => {
    const cur = totals.get(id) ?? { total: 0, closed: 0 };
    cur.total += cnt;
    if (closed) cur.closed += cnt;
    totals.set(id, cur);
  };
  for (const row of issueAgg.rows(issueAggRes)) {
    const cnt = Number(row.cnt) || 0;
    const closed = isClosed(row.status_id);
    if (row.status_id !== null) statusTotals.set(row.status_id, (statusTotals.get(row.status_id) || 0) + cnt);
    if (row.milestone_id !== null) tally(milestoneTotals, row.milestone_id, cnt, closed);
    if (row.category_id !== null) {
      tally(categoryTotals, row.category_id, cnt, closed);
    } else {
      uncategorized.total_count += cnt;
      if (closed) uncategorized.closed_count += cnt;
    }
  }
  for (const row of otherCategories.rows(otherCategoriesRes)) {
    tally(categoryTotals, row.category_id, Number(row.cnt) || 0, isClosed(row.status_id));
  }

  const statusStats: StatusStat[] = rawStatuses.map((s) => ({ ...s, count: statusTotals.get(s.id) || 0 }));
  const msList: MilestoneStat[] = (milestonesRes.results as Pick<MilestoneRow, 'id' | 'name' | 'start_date' | 'release_due_date'>[]).map(
    (m) => {
      const counts = milestoneTotals.get(m.id);
      return { ...m, total_count: counts?.total || 0, closed_count: counts?.closed || 0 };
    }
  );
  const categoryStats: CategoryStat[] = (categoriesRes.results as Pick<CategoryRow, 'id' | 'name'>[]).map((cat) => {
    const counts = categoryTotals.get(cat.id);
    return { ...cat, total_count: counts?.total || 0, closed_count: counts?.closed || 0 };
  });

  const burndown = project.chart_enabled ? await buildBurndown(env.DB, rawStatuses, msList, guest) : null;

  return json({
    project,
    statusStats,
    milestoneStats: msList,
    categoryStats,
    uncategorized,
    members: user.link ? [] : (membersRes.results as HomeMember[]),
    ...(user.link && diagramsEnabled(env)
      ? { diagram_crops: await publicCropIds(env.DB, { kind: 'project', id: user.link.id, projectId: project.id }) }
      : {}),
    burndown,
    activities: (activitiesRes.results as ActivityFeedRow[]).map((a) => ({
      ...a,
      content: safeJsonParse(a.content_json, {}),
    })),
  });
});
