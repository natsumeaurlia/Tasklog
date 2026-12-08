import { defineHandler } from 'void';
import { applyPeopleHydration, peopleHydrationStatements } from '#server/assignees.ts';
import type { HydratedIssue } from '#server/assignees.ts';
import { ANY_CATEGORY_SQL } from '#server/categories.ts';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json } from '#server/http.ts';
import { visibleProjects } from '#server/projects.ts';
import type { IssueRow, MilestoneRow } from '#server/types.ts';

type GanttIssue = Pick<
  IssueRow,
  | 'id'
  | 'project_id'
  | 'issue_key'
  | 'parent_issue_id'
  | 'summary'
  | 'start_date'
  | 'due_date'
  | 'start_time'
  | 'due_time'
  | 'estimated_hours'
  | 'actual_hours'
  | 'priority_id'
> & {
  project_key: string;
  project_name: string;
  project_color: string;
  status_id: number | null;
  status_name: string | null;
  status_color: string | null;
  is_closed: number | null;
  issue_type_id: number | null;
  issue_type_name: string | null;
  issue_type_color: string | null;
  assignee_id: number | null;
  assignee_handle?: string | null;
  assignee_name: string | null;
  assignee_color: string | null;
  milestone_id: number | null;
  milestone_name: string | null;
  category_id: number | null;
  category_name: string | null;
  child_count: number;
};

const MAX_BARS = 1000;
const MAX_UNDATED = 50;
const MAX_ITEMS = 1000;

/** A dated checklist item, drawn as a bar under its issue. */
type GanttChecklistItem = {
  id: number;
  issue_id: number;
  checklist_title: string;
  content: string;
  checked: number;
  start_date: string;
  due_date: string;
  start_time: string;
  due_time: string;
  assignee_id: number | null;
  assignee_handle?: string | null;
  assignee_name: string | null;
  assignee_color: string | null;
};

/** An issue counts as dated when it, or with `checklistItems`, one of its checklist items, has a start or due date. */
const DATED = "(COALESCE(i.start_date, '') != '' OR COALESCE(i.due_date, '') != '')";
const DATED_WITH_ITEMS = `(COALESCE(i.start_date, '') != '' OR COALESCE(i.due_date, '') != ''
  OR EXISTS (SELECT 1 FROM issue_checklists cl
               JOIN issue_checklist_items ci ON ci.checklist_id = cl.id
              WHERE cl.issue_id = i.id AND (ci.start_date != '' OR ci.due_date != '')))`;

const ITEMS_SQL = `SELECT ci.id, cl.issue_id, cl.title AS checklist_title, ci.content, ci.checked,
         ci.start_date, ci.due_date, ci.start_time, ci.due_time,
         ci.assignee_id, u.name AS assignee_name, u.avatar_color AS assignee_color
    FROM issue_checklists cl
    JOIN issue_checklist_items ci ON ci.checklist_id = cl.id
    LEFT JOIN users u ON u.id = ci.assignee_id
   WHERE cl.issue_id IN (SELECT value FROM json_each(?))
     AND (ci.start_date != '' OR ci.due_date != '')
   ORDER BY cl.issue_id, cl.position, cl.id, ci.position, ci.id
   LIMIT ${MAX_ITEMS + 1}`;

// Gantt endpoint (Single project & Cross-Project)
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const sp = url.searchParams;
  const projectKeys = (sp.get('projects') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const assigneeId = sp.get('assigneeId');
  const issueTypeId = sp.get('issueTypeId');
  const categoryId = sp.get('categoryId');
  const milestoneId = sp.get('milestoneId');
  const statusIds = (sp.get('statusIds') || '').split(',').map(Number).filter(Boolean);
  const includeClosed = sp.get('includeClosed') !== 'false';
  const withItems = sp.get('checklistItems') === 'true';

  const visible = visibleProjects(user, 'p.id');
  const where = ['p.archived = 0', 'p.chart_enabled = 1', visible.sql];
  const params: (string | number)[] = [...visible.params];
  if (projectKeys.length > 0) {
    where.push('p.project_key IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(projectKeys.map((k) => k.toUpperCase())));
  }
  if (assigneeId === 'me') {
    where.push(
      "(i.assignee_id = ? OR EXISTS (SELECT 1 FROM issue_assignees ia WHERE ia.issue_id = i.id AND ia.role = 'assignee' AND ia.user_id = ?))"
    );
    params.push(user.id, user.id);
  } else if (assigneeId) {
    const aid = Number(assigneeId);
    where.push(
      "(i.assignee_id = ? OR EXISTS (SELECT 1 FROM issue_assignees ia WHERE ia.issue_id = i.id AND ia.role = 'assignee' AND ia.user_id = ?))"
    );
    params.push(aid, aid);
  }
  if (issueTypeId) {
    where.push('i.issue_type_id = ?');
    params.push(Number(issueTypeId));
  }
  if (categoryId) {
    const ids = JSON.stringify([Number(categoryId)]);
    where.push(ANY_CATEGORY_SQL);
    params.push(ids, ids);
  }
  if (milestoneId) {
    where.push('i.milestone_id = ?');
    params.push(Number(milestoneId));
  }
  if (statusIds.length > 0) {
    where.push('i.status_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(statusIds));
  } else if (!includeClosed) {
    where.push('COALESCE(st.is_closed, 0) = 0');
  }

  const columns = `i.id, i.project_id, i.issue_key, i.parent_issue_id, i.summary, i.start_date, i.due_date, i.start_time, i.due_time,
              i.estimated_hours, i.actual_hours, i.priority_id,
              p.project_key, p.name as project_name, p.icon_color as project_color,
              st.id as status_id, st.name as status_name, st.color as status_color, st.is_closed,
              it.id as issue_type_id, it.name as issue_type_name, it.color as issue_type_color,
              u.id as assignee_id, u.user_id as assignee_handle, u.name as assignee_name, u.avatar_color as assignee_color,
              m.id as milestone_id, m.name as milestone_name,
              c.id as category_id, c.name as category_name`;
  const joins = `FROM issues i
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       LEFT JOIN users u ON u.id = i.assignee_id
       LEFT JOIN milestones m ON m.id = i.milestone_id
       LEFT JOIN categories c ON c.id = i.category_id`;
  const countJoins =
    statusIds.length === 0 && !includeClosed
      ? 'FROM issues i JOIN projects p ON p.id = i.project_id LEFT JOIN statuses st ON st.id = i.status_id'
      : 'FROM issues i JOIN projects p ON p.id = i.project_id';
  const dated = withItems ? DATED_WITH_ITEMS : DATED;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `SELECT ${columns} ${joins}
       WHERE ${where.join(' AND ')} AND ${dated}
       ORDER BY p.id ASC, COALESCE(i.parent_issue_id, i.id) ASC, CASE WHEN i.parent_issue_id IS NULL THEN 0 ELSE 1 END ASC, i.key_id ASC
       LIMIT ${MAX_BARS + 1}`
    ).bind(...params),
    env.DB.prepare(
      `SELECT ${columns} ${joins} WHERE ${where.join(' AND ')} AND NOT ${dated} ORDER BY p.id ASC, i.key_id ASC LIMIT ${MAX_UNDATED}`
    ).bind(...params),
    env.DB.prepare(`SELECT COUNT(*) AS c ${countJoins} WHERE ${where.join(' AND ')} AND NOT ${dated}`).bind(...params),
  ];
  if (projectKeys.length > 0) {
    stmts.push(
      env.DB.prepare(
        `SELECT m.*, p.project_key FROM milestones m
           JOIN projects p ON p.id = m.project_id
           WHERE p.project_key IN (SELECT value FROM json_each(?)) AND m.archived = 0 AND ${visible.sql}
           ORDER BY m.release_due_date ASC`
      ).bind(JSON.stringify(projectKeys.map((k) => k.toUpperCase())), ...visible.params)
    );
  }
  const batchRes = await env.DB.batch(stmts);
  const datedAll = batchRes[0].results as GanttIssue[];
  const datedIssues = datedAll.slice(0, MAX_BARS);
  const undatedIssues = batchRes[1].results as GanttIssue[];
  const undatedCount = (batchRes[2].results[0] as { c: number } | undefined)?.c ?? 0;
  const milestones = projectKeys.length > 0 ? (batchRes[3].results as (MilestoneRow & { project_key: string })[]) : [];

  const allShown = [...datedIssues, ...undatedIssues];
  const childCountMap = new Map<number, number>();
  let items: GanttChecklistItem[] = [];
  let hydratedAll: Omit<HydratedIssue<GanttIssue>, 'assignee_handle'>[] = [];
  if (allShown.length > 0) {
    const allShownIdsJson = JSON.stringify(allShown.map((i) => i.id));
    const secondBatch: D1PreparedStatement[] = [
      env.DB.prepare(
        'SELECT parent_issue_id, COUNT(*) AS c FROM issues WHERE parent_issue_id IN (SELECT value FROM json_each(?)) GROUP BY parent_issue_id'
      ).bind(allShownIdsJson),
      ...peopleHydrationStatements(env.DB, allShownIdsJson),
    ];
    const includeItems = withItems && datedIssues.length > 0;
    if (includeItems) {
      secondBatch.push(env.DB.prepare(ITEMS_SQL).bind(JSON.stringify(datedIssues.map((i) => i.id))));
    }
    const [childRes, roleRes, ballRes, categoryRes, itemRes] = await env.DB.batch(secondBatch);
    for (const row of childRes.results as { parent_issue_id: number; c: number }[]) {
      childCountMap.set(row.parent_issue_id, row.c);
    }
    if (includeItems) items = itemRes.results as GanttChecklistItem[];
    for (const issue of allShown) issue.child_count = childCountMap.get(issue.id) ?? 0;
    hydratedAll = (await applyPeopleHydration(env.DB, allShown, [roleRes, ballRes, categoryRes])).map(
      ({ assignee_handle: _handle, ...rest }) => rest
    );
  }
  const hydratedDated = hydratedAll.slice(0, datedIssues.length);
  const hydratedUndated = hydratedAll.slice(datedIssues.length);

  return json({
    issues: hydratedDated,
    datedCount: hydratedDated.length,
    /** More dated issues match than the chart draws. */
    truncated: datedAll.length > MAX_BARS,
    undatedCount,
    undatedIssues: hydratedUndated,
    milestones,
    ...(withItems ? { checklistItems: items.slice(0, MAX_ITEMS), checklistItemsTruncated: items.length > MAX_ITEMS } : {}),
  });
});
