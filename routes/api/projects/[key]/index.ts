import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { deleteStoredFiles } from '#server/files.ts';
import { error, isValidHexColor, json, parseBody, nowSql, safeJsonParse } from '#server/http.ts';
import { deleteProjectSearchIndex } from '#server/jp-search.ts';
import { requireProject, requireProjectAdmin } from '#server/projects.ts';
import { isThemeId } from '#server/themes.ts';
import type {
  CategoryRow,
  CustomFieldRow,
  GithubRepoRow,
  IssueTemplateRow,
  IssueTypeRow,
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

export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c, 'NOT_FOUND');
  if (denied) return denied;

  const [issueTypes, statuses, categories, milestones, members, customFields, githubRepos, templates] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM issue_types WHERE project_id = ? ORDER BY display_order ASC, id ASC').bind(project.id),
    env.DB.prepare('SELECT * FROM statuses WHERE project_id = ? ORDER BY display_order ASC, id ASC').bind(project.id),
    env.DB.prepare('SELECT * FROM categories WHERE project_id = ? ORDER BY display_order ASC, name ASC, id ASC').bind(project.id),
    env.DB.prepare('SELECT * FROM milestones WHERE project_id = ? ORDER BY display_order ASC, release_due_date ASC, id ASC').bind(
      project.id
    ),
    env.DB.prepare(
      `SELECT u.id, u.user_id, u.name, u.email, u.avatar_color, u.avatar_url, CASE WHEN u.role = 'guest' THEN 'member' ELSE pm.role END AS role, pm.pinned
         FROM project_members pm JOIN users u ON u.id = pm.user_id
         WHERE pm.project_id = ? ORDER BY u.name ASC`
    ).bind(project.id),
    env.DB.prepare('SELECT * FROM custom_fields WHERE project_id = ? ORDER BY display_order ASC, id ASC').bind(project.id),
    env.DB.prepare(
      "SELECT id, project_id, owner, repo, display_name, default_branch, auto_close_issues, CASE WHEN access_token != '' THEN 1 ELSE 0 END as has_token, created_at FROM github_repos WHERE project_id = ? ORDER BY id ASC"
    ).bind(project.id),
    env.DB.prepare('SELECT * FROM issue_templates WHERE project_id = ? ORDER BY id DESC').bind(project.id),
  ]);

  const memberList = members.results as ProjectMemberItem[];
  const myPinned = memberList.find((m) => m.id === user.id)?.pinned || 0;

  return json({
    project: { ...project, pinned: myPinned, my_role: role },
    issueTypes: issueTypes.results as IssueTypeRow[],
    statuses: statuses.results as StatusRow[],
    categories: categories.results as CategoryRow[],
    milestones: milestones.results as MilestoneRow[],
    members: memberList,
    customFields: (customFields.results as CustomFieldRow[]).map((cf) => ({
      ...cf,
      options: safeJsonParse(cf.options_json, []),
    })),
    githubRepos: githubRepos.results as GithubRepoItem[],
    templates: templates.results as IssueTemplateRow[],
  });
});

export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, project } = await requireProjectAdmin(c, 'NOT_FOUND');
  if (denied) return denied;
  const body = await parseBody(request);
  const fields: string[] = [];
  const vals: (string | number)[] = [];
  for (const col of ['name', 'description', 'icon_color', 'theme']) {
    if (body[col] !== undefined) {
      const val = String(body[col]).trim();
      if (col === 'icon_color' && !isValidHexColor(val)) {
        return error('アイコン色は #RRGGBB 形式で指定してください', 400);
      }
      if (col === 'theme' && !isThemeId(val)) {
        return error(`テーマ ${val} はありません`, 400, 'INVALID_SETTING');
      }
      fields.push(`${col} = ?`);
      vals.push(col === 'icon_color' || col === 'theme' ? val : String(body[col]));
    }
  }
  for (const col of ['chart_enabled', 'subtasking_enabled', 'wiki_enabled', 'files_enabled', 'git_enabled', 'archived']) {
    if (body[col] !== undefined) {
      fields.push(`${col} = ?`);
      vals.push(body[col] ? 1 : 0);
    }
  }
  let updated: ProjectRow | null;
  if (fields.length > 0) {
    fields.push('updated_at = ?');
    vals.push(nowSql(), project.id);
    const [, selRes] = await env.DB.batch([
      env.DB.prepare(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`).bind(...vals),
      env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(project.id),
    ]);
    updated = (selRes.results[0] as ProjectRow | undefined) ?? null;
  } else {
    updated = project;
  }
  return json({ project: updated });
});

export const DELETE = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, project } = await requireProjectAdmin(c, 'NOT_FOUND');
  if (denied) return denied;
  await deleteStoredFiles(env, 'project_id = ?', [project.id]);
  await deleteProjectSearchIndex(env.DB, project.id);
  await env.DB.prepare('DELETE FROM projects WHERE id = ?').bind(project.id).run();
  return json({ ok: true });
});
