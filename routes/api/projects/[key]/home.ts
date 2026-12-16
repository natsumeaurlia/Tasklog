import { and, count, eq, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { dailyRemaining, type Log } from '#server/burndown.ts';
import { apiContext } from '#server/context.ts';
import { buildActivityTypeClause } from '#server/dashboard.ts';
import type { ActivityFeedRow } from '#server/dashboard.ts';
import { diagramsEnabled } from '#server/diagrams/access.ts';
import { publicCropIds } from '#server/diagrams/public-crop.ts';
import { json, safeJsonParse } from '#server/http.ts';
import { orm, rawBatchItem } from '#server/orm.ts';
import { hidesInternal, isGuestRole, requireProject } from '#server/projects.ts';
import { issueCategories, issues } from '#server/schema.ts';
import type { CategoryRow, MilestoneRow, ProjectMemberRow, ProjectRow, StatusRow, UserRow } from '#server/types.ts';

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

/** Prefer an active milestone with open work, then the next dated plan or the last one that ended. */
async function buildBurndown(
  db: D1Database,
  statuses: Pick<StatusRow, 'id' | 'name' | 'color' | 'is_closed'>[],
  milestones: MilestoneStat[],
  guest: boolean,
  releaseProject?: Pick<ProjectRow, 'id' | 'git_enabled'>
): Promise<{ burndown: Burndown | null; releases?: unknown[] }> {
  const today = new Date().toISOString().slice(0, 10);
  const dated = milestones.filter((m) => m.start_date && m.release_due_date && m.start_date <= m.release_due_date);
  const milestone =
    dated.find((m) => m.start_date! <= today && m.release_due_date! >= today && m.total_count > Number(m.closed_count)) ??
    dated.find((m) => m.release_due_date! >= today && m.total_count > 0) ??
    dated.at(-1);
  if (!milestone) return { burndown: null };
  const [items, history, markers] = await db.batch([
    db
      .prepare(
        `SELECT i.id,i.created_at,COALESCE(s.is_closed,0) AS is_closed FROM issues i
      LEFT JOIN statuses s ON s.id=i.status_id WHERE i.milestone_id=?`
      )
      .bind(milestone.id),
    db
      .prepare(
        `SELECT issue_id,created_at,change_log_json FROM issue_comments
      WHERE issue_id IN (SELECT id FROM issues WHERE milestone_id=?) AND instr(change_log_json,'"status_id"')>0
      ${guest ? 'AND is_internal=0' : ''} ORDER BY created_at,id`
      )
      .bind(milestone.id),
    ...(releaseProject
      ? [
          db
            .prepare(
              `SELECT id,tag,published_at,milestone_id,json_array_length(snapshot_json,'$.open') AS remaining
      FROM project_releases WHERE milestone_id=? AND project_id=? AND (? OR repo_id IS NULL)
      ORDER BY published_at DESC,id DESC LIMIT 50`
            )
            .bind(milestone.id, releaseProject.id, Number(Boolean(releaseProject.git_enabled))),
        ]
      : []),
  ]);
  const releases = releaseProject ? { releases: markers.results } : {};
  const issues = items.results as { id: number; created_at: string; is_closed: number }[];
  if (!issues.length) return { burndown: null, ...releases };
  const logs = history.results as Log[];
  const series = dailyRemaining(milestone, today, statuses, issues, logs);
  const total = issues.length;
  const closed = issues.filter((i) => i.is_closed === 1).length;
  return { burndown: { milestone, total, remaining: total - closed, closed, series }, ...releases };
}

// Project Home summary
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  const guest = isGuestRole(user, role);
  const showReleases = !user.link && !hidesInternal(user, role) && project.chart_enabled;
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

  const selected = url.searchParams.get('milestoneId');
  const scope = selected ? msList.filter((m) => m.id === Number(selected)) : msList;
  const chart = project.chart_enabled
    ? await buildBurndown(env.DB, rawStatuses, scope, guest, showReleases ? project : undefined)
    : { burndown: null };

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
    ...chart,
    activities: (activitiesRes.results as ActivityFeedRow[]).map((a) => ({
      ...a,
      content: safeJsonParse(a.content_json, {}),
    })),
  });
});
