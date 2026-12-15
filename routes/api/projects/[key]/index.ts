import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { snapshotRooms } from '#server/diagrams/recheck.ts';
import { deleteStoredFiles } from '#server/files.ts';
import { error, isValidHexColor, json, parseBody, nowSql, safeJsonParse } from '#server/http.ts';
import { deleteProjectSearchIndex } from '#server/jp-search.ts';
import { orm, rawBatchItem } from '#server/orm.ts';
import { requireProject, requireProjectAdmin } from '#server/projects.ts';
import { customFields, issueTypes, projects } from '#server/schema.ts';
import { isThemeId } from '#server/themes.ts';
import type {
  CategoryRow,
  GithubRepoRow,
  IssueTemplateRow,
  MilestoneRow,
  ProjectMemberRow,
  ProjectRow,
  StatusRow,
  UserRow,
} from '#server/types.ts';

type ProjectMemberItem = Pick<UserRow, 'id' | 'user_id' | 'name' | 'email' | 'avatar_color' | 'avatar_url'> &
  Pick<ProjectMemberRow, 'role' | 'pinned'>;
type GithubRepoItem = Pick<
  GithubRepoRow,
  'id' | 'project_id' | 'owner' | 'repo' | 'display_name' | 'default_branch' | 'auto_close_issues' | 'created_at'
> & { has_token: number };

// A link can filter on people already named on issues and shared files, without reading the member directory.
// Keep the options independent of the current page, search term and other filters.
const LINK_FILTER_PEOPLE = `
  WITH project_issues AS (
    SELECT id, assignee_id, created_by FROM issues WHERE project_id = ?
  ), people(field, person_id) AS (
    SELECT 'assignee', assignee_id FROM project_issues
    UNION SELECT a.role, a.user_id FROM project_issues i JOIN issue_assignees a ON a.issue_id = i.id
    UNION SELECT 'creator', created_by FROM project_issues
    UNION SELECT 'ballHolder', b.user_id FROM project_issues i JOIN issue_ball_holders b ON b.issue_id = i.id
    UNION SELECT 'uploader', uploaded_by FROM attachments WHERE project_id = ? AND is_shared_file = 1 AND ? = 1
  )
  SELECT p.field, u.id, u.name, CASE WHEN p.field = 'assignee' THEN u.avatar_color END AS avatar_color
    FROM people p JOIN users u ON u.id = p.person_id ORDER BY u.name, u.id`;

type FilterField = 'assignee' | 'creator' | 'reviewer' | 'ballHolder' | 'uploader';
type FilterPerson = Pick<UserRow, 'id' | 'name'> & { avatar_color?: string };
type FilterPersonRow = Pick<UserRow, 'id' | 'name'> & { field: FilterField; avatar_color: string | null };

function groupFilterPeople(rows: FilterPersonRow[]) {
  const people: Record<FilterField, FilterPerson[]> = { assignee: [], creator: [], reviewer: [], ballHolder: [], uploader: [] };
  for (const { field, id, name, avatar_color } of rows) {
    people[field].push(avatar_color ? { id, name, avatar_color } : { id, name });
  }
  return people;
}

export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c, 'NOT_FOUND');
  if (denied) return denied;

  const db = orm(env.DB);
  const typeQuery = rawBatchItem(
    env.DB,
    db.select().from(issueTypes).where(eq(issueTypes.project_id, project.id)).orderBy(issueTypes.display_order, issueTypes.id)
  );
  const fieldQuery = rawBatchItem(
    env.DB,
    db.select().from(customFields).where(eq(customFields.project_id, project.id)).orderBy(customFields.display_order, customFields.id)
  );
  const common = [
    typeQuery.statement,
    env.DB.prepare('SELECT * FROM statuses WHERE project_id = ? ORDER BY display_order ASC, id ASC').bind(project.id),
    env.DB.prepare('SELECT * FROM categories WHERE project_id = ? ORDER BY display_order ASC, name ASC, id ASC').bind(project.id),
    env.DB.prepare('SELECT * FROM milestones WHERE project_id = ? ORDER BY display_order ASC, release_due_date ASC, id ASC').bind(
      project.id
    ),
    user.link
      ? env.DB.prepare(LINK_FILTER_PEOPLE).bind(project.id, project.id, project.files_enabled)
      : env.DB.prepare(
          `SELECT u.id, u.user_id, u.name, u.email, u.avatar_color, u.avatar_url, CASE WHEN u.role = 'guest' THEN 'member' ELSE pm.role END AS role, pm.pinned
         FROM project_members pm JOIN users u ON u.id = pm.user_id
         WHERE pm.project_id = ? ORDER BY u.name ASC`
        ).bind(project.id),
  ];
  const [typeRes, statuses, categories, milestones, members, fieldRes, githubRepos, templates] = await env.DB.batch(
    user.connector
      ? common
      : [
          ...common,
          fieldQuery.statement,
          env.DB.prepare(
            "SELECT id, project_id, owner, repo, display_name, default_branch, auto_close_issues, CASE WHEN access_token != '' THEN 1 ELSE 0 END as has_token, created_at FROM github_repos WHERE project_id = ? ORDER BY id ASC"
          ).bind(project.id),
          env.DB.prepare('SELECT * FROM issue_templates WHERE project_id = ? ORDER BY id DESC').bind(project.id),
        ]
  );

  const memberList = user.link ? [] : (members.results as ProjectMemberItem[]);
  const myPinned = memberList.find((m) => m.id === user.id)?.pinned || 0;

  const data = {
    project: { ...project, pinned: myPinned, my_role: role },
    issueTypes: typeQuery.rows(typeRes),
    statuses: statuses.results as StatusRow[],
    categories: categories.results as CategoryRow[],
    milestones: milestones.results as MilestoneRow[],
    members: memberList,
  };
  if (user.connector) return json(data);
  return json({
    ...data,
    filterPeople: user.link ? groupFilterPeople(members.results as FilterPersonRow[]) : undefined,
    customFields: fieldQuery.rows(fieldRes).map((cf) => ({
      ...cf,
      options: safeJsonParse(cf.options_json, []),
    })),
    githubRepos: user.link ? [] : (githubRepos.results as GithubRepoItem[]),
    templates: user.link ? [] : (templates.results as IssueTemplateRow[]),
  });
});

export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, project } = await requireProjectAdmin(c, 'NOT_FOUND');
  if (denied) return denied;
  const body = await parseBody(request);
  const set: Partial<ProjectRow> = {};
  for (const col of ['name', 'description', 'icon_color', 'theme'] as const) {
    if (body[col] !== undefined) {
      const val = String(body[col]).trim();
      if (col === 'icon_color' && !isValidHexColor(val)) {
        return error('アイコン色は #RRGGBB 形式で指定してください', 400);
      }
      if (col === 'theme' && !isThemeId(val)) {
        return error(`テーマ ${val} はありません`, 400, 'INVALID_SETTING');
      }
      set[col] = col === 'icon_color' || col === 'theme' ? val : String(body[col]);
    }
  }
  for (const col of ['chart_enabled', 'subtasking_enabled', 'wiki_enabled', 'files_enabled', 'git_enabled', 'archived'] as const) {
    if (body[col] !== undefined) set[col] = body[col] ? 1 : 0;
  }
  let updated: ProjectRow | null = project;
  if (Object.keys(set).length > 0) {
    const refresh = set.archived === 1 && !project.archived ? await snapshotRooms(apiContext(c), { project: project.id }) : undefined;
    const db = orm(env.DB);
    const [, [row = null]] = await db.batch([
      db
        .update(projects)
        .set({ ...set, updated_at: nowSql() })
        .where(eq(projects.id, project.id)),
      db.select().from(projects).where(eq(projects.id, project.id)),
    ]);
    updated = row;
    if (row) refresh?.();
  }
  return json({ project: updated });
});

export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, project } = await requireProjectAdmin(c, 'NOT_FOUND');
  if (denied) return denied;
  const refresh = await snapshotRooms(apiContext(c), { project: project.id });
  await deleteStoredFiles(env, 'project_id', project.id);
  await deleteProjectSearchIndex(env.DB, project.id);
  await orm(env.DB).delete(projects).where(eq(projects.id, project.id));
  refresh?.();
  return json({ ok: true });
});
