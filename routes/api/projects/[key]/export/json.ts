import { defineHandler } from 'void';
import { projectChecklistsFromResult, projectChecklistsStatement } from '#server/checklists.ts';
import { apiContext } from '#server/context.ts';
import { safeJsonParse } from '#server/http.ts';
import { isGuestRole, requireProject } from '#server/projects.ts';
import type { BundleUser } from '#server/import-export.ts';
import type { CategoryRow, CustomFieldRow, IssueCommentRow, IssueRow, StatusRow, UserRole, UserRow, WikiRow } from '#server/types.ts';

type ExportedIssue = Pick<
  IssueRow,
  | 'key_id'
  | 'issue_key'
  | 'summary'
  | 'description'
  | 'status_id'
  | 'category_id'
  | 'priority_id'
  | 'start_date'
  | 'due_date'
  | 'start_time'
  | 'due_time'
  | 'estimated_hours'
  | 'actual_hours'
  | 'assignee_id'
  | 'created_by'
  | 'created_at'
  | 'resolution_id'
  | 'custom_fields_json'
> & {
  issue_type_name: string | null;
  status_name: string | null;
  category_name: string | null;
  milestone_name: string | null;
  parent_issue_key: string | null;
};

type ExportedComment = Pick<IssueCommentRow, 'content' | 'change_log_json' | 'created_by' | 'created_at'> & {
  issue_key: string;
  author_name: string | null;
};

// Export full Tasklog project as JSON
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user, project, role } = await requireProject(c);
  if (denied) return denied;
  const guest = isGuestRole(user, role);
  const cmInternalFilter = guest ? 'AND cm.is_internal = 0' : '';
  const wikiInternalFilter = guest ? 'AND is_internal = 0' : '';

  const [
    issueTypes,
    statuses,
    categories,
    milestones,
    issues,
    comments,
    wikis,
    memberIds,
    customFields,
    relations,
    issueCategories,
    clRes,
  ] = await env.DB.batch([
    env.DB.prepare('SELECT name, color, display_order FROM issue_types WHERE project_id = ? ORDER BY display_order').bind(project.id),
    env.DB.prepare(
      'SELECT id, name, color, display_order, is_closed, hidden_on_board FROM statuses WHERE project_id = ? ORDER BY display_order'
    ).bind(project.id),
    env.DB.prepare('SELECT id, name, color, display_order FROM categories WHERE project_id = ? ORDER BY display_order, name, id').bind(
      project.id
    ),
    env.DB.prepare('SELECT name, description, start_date, release_due_date FROM milestones WHERE project_id = ?').bind(project.id),
    env.DB.prepare(
      `SELECT i.key_id, i.issue_key, i.summary, i.description, i.status_id, i.category_id, i.priority_id, i.start_date, i.due_date, i.start_time, i.due_time,
                i.estimated_hours, i.actual_hours, i.assignee_id, i.created_by, i.created_at, i.resolution_id, i.custom_fields_json,
                it.name as issue_type_name, st.name as status_name, c.name as category_name, m.name as milestone_name,
                pi.issue_key as parent_issue_key
         FROM issues i
         LEFT JOIN issue_types it ON it.id = i.issue_type_id
         LEFT JOIN statuses st ON st.id = i.status_id
         LEFT JOIN categories c ON c.id = i.category_id
         LEFT JOIN milestones m ON m.id = i.milestone_id
         LEFT JOIN issues pi ON pi.id = i.parent_issue_id
         WHERE i.project_id = ? ORDER BY i.key_id ASC`
    ).bind(project.id),
    env.DB.prepare(
      `SELECT i.issue_key, cm.content, cm.change_log_json, cm.created_by, cm.created_at,
              COALESCE(NULLIF(cm.guest_author_name, ''), u.name) as author_name
         FROM issue_comments cm
         JOIN issues i ON i.id = cm.issue_id
         LEFT JOIN users u ON u.id = cm.created_by
         WHERE i.project_id = ? ${cmInternalFilter} ORDER BY cm.created_at ASC`
    ).bind(project.id),
    env.DB.prepare(`SELECT name, content, tags_json, created_at, updated_at FROM wikis WHERE project_id = ? ${wikiInternalFilter}`).bind(
      project.id
    ),
    env.DB.prepare('SELECT user_id, role FROM project_members WHERE project_id = ?').bind(project.id),
    env.DB.prepare('SELECT * FROM custom_fields WHERE project_id = ? ORDER BY display_order ASC, id ASC').bind(project.id),
    env.DB.prepare(
      `SELECT a.issue_key AS issue_key, b.issue_key AS related_issue_key FROM issue_relations r
         JOIN issues a ON a.id = r.issue_id JOIN issues b ON b.id = r.related_issue_id
         WHERE a.project_id = ?1 AND b.project_id = ?1`
    ).bind(project.id),
    env.DB.prepare(
      `SELECT i.issue_key, c.id, c.name
         FROM issues i
         JOIN categories c
           ON c.id = i.category_id
           OR c.id IN (SELECT ic.category_id FROM issue_categories ic WHERE ic.issue_id = i.id)
         WHERE i.project_id = ?
         ORDER BY i.key_id ASC, c.id = i.category_id DESC, c.name ASC, c.id ASC`
    ).bind(project.id),
    projectChecklistsStatement(env.DB, project.id),
  ]);

  const userIdSet = new Set<number>();
  const memberRoles = new Map<number, UserRole>();
  for (const row of memberIds.results as { user_id: number; role: UserRole }[]) {
    userIdSet.add(row.user_id);
    memberRoles.set(row.user_id, row.role);
  }
  for (const iss of issues.results as ExportedIssue[]) {
    if (iss.assignee_id !== null) userIdSet.add(iss.assignee_id);
    if (iss.created_by !== null) userIdSet.add(iss.created_by);
  }
  for (const cm of comments.results as ExportedComment[]) {
    if (cm.created_by !== null) userIdSet.add(cm.created_by);
  }
  const checklistsByIssue = projectChecklistsFromResult(clRes);
  for (const lists of checklistsByIssue.values()) {
    for (const cl of lists) for (const it of cl.items) if (it.assignee_id !== null) userIdSet.add(it.assignee_id);
  }
  const users =
    userIdSet.size === 0
      ? { results: [] as Pick<UserRow, 'id' | 'name' | 'email' | 'role'>[] }
      : await env.DB.prepare('SELECT id, name, email, role FROM users WHERE id IN (SELECT value FROM json_each(?))')
          .bind(JSON.stringify([...userIdSet]))
          .all<Pick<UserRow, 'id' | 'name' | 'email' | 'role'>>();

  const fieldNames = new Map((customFields.results as CustomFieldRow[]).map((f) => [String(f.id), f.name]));

  const ref = (id: number | null) => (id === null ? null : String(id));
  const commentsByIssue: Partial<
    Record<string, { content: string; change_log: unknown[]; author: string | null; author_ref: string | null; created_at: string }[]>
  > = {};
  for (const c of comments.results as ExportedComment[]) {
    (commentsByIssue[c.issue_key] ??= []).push({
      content: c.content,
      change_log: safeJsonParse(c.change_log_json, []),
      author: c.author_name,
      author_ref: ref(c.created_by),
      created_at: c.created_at,
    });
  }
  const categoriesByIssue = new Map<string, { ref: string; name: string }[]>();
  for (const row of issueCategories.results as { issue_key: string; id: number; name: string }[]) {
    const list = categoriesByIssue.get(row.issue_key);
    const entry = { ref: String(row.id), name: row.name };
    if (list) list.push(entry);
    else categoriesByIssue.set(row.issue_key, [entry]);
  }
  const bundleUsers: BundleUser[] = users.results.map((u) => ({
    ref: String(u.id),
    name: u.name,
    email: u.email,
    role: u.role === 'guest' ? 'guest' : 'member',
    project_role: memberRoles.get(u.id) ?? null,
  }));

  const bundle = {
    format: 'tasklog-export-v1',
    exported_at: new Date().toISOString(),
    project: {
      project_key: project.project_key,
      name: project.name,
      description: project.description,
      icon_color: project.icon_color,
      theme: project.theme,
      chart_enabled: project.chart_enabled,
      subtasking_enabled: project.subtasking_enabled,
      wiki_enabled: project.wiki_enabled,
      files_enabled: project.files_enabled,
      git_enabled: project.git_enabled,
    },
    customFields: (customFields.results as CustomFieldRow[]).map((f) => ({
      name: f.name,
      field_type: f.field_type,
      options: safeJsonParse(f.options_json, []),
      required: f.required,
    })),
    relations: relations.results,
    issueTypes: issueTypes.results,
    statuses: (statuses.results as Pick<StatusRow, 'id' | 'name' | 'color' | 'display_order' | 'is_closed' | 'hidden_on_board'>[]).map(
      ({ id, ...s }) => ({ ref: String(id), ...s })
    ),
    categories: (categories.results as Pick<CategoryRow, 'id' | 'name' | 'color' | 'display_order'>[]).map(({ id, ...c }) => ({
      ref: String(id),
      ...c,
    })),
    milestones: milestones.results,
    users: bundleUsers,
    issues: (issues.results as ExportedIssue[]).map(({ category_id, status_id, assignee_id, created_by, custom_fields_json, ...i }) => {
      const catList = categoriesByIssue.get(i.issue_key) ?? [];
      const primaryRef = category_id === null ? null : String(category_id);
      const ordered =
        primaryRef && i.category_name
          ? [{ ref: primaryRef, name: i.category_name }, ...catList.filter((c) => c.ref !== primaryRef)]
          : catList;
      return {
        ...i,
        status_ref: ref(status_id),
        category_ref: primaryRef,
        category_names: ordered.map((c) => c.name),
        category_refs: ordered.map((c) => c.ref),
        // Keyed by field name, since the field ids of the importing space differ.
        custom_fields: Object.fromEntries(
          Object.entries(safeJsonParse(custom_fields_json, {}) as Record<string, unknown>)
            .filter(([id]) => fieldNames.has(id))
            .map(([id, value]) => [fieldNames.get(id), value])
        ),
        assignee_ref: ref(assignee_id),
        created_by_ref: ref(created_by),
        comments: commentsByIssue[i.issue_key] || [],
        checklists: (checklistsByIssue.get(i.issue_key) || []).map((cl) => ({
          title: cl.title,
          position: cl.position,
          items: cl.items.map((it) => ({
            content: it.content,
            checked: it.checked,
            assignee_ref: ref(it.assignee_id),
            start_date: it.start_date,
            due_date: it.due_date,
            start_time: it.start_time,
            due_time: it.due_time,
            position: it.position,
          })),
        })),
      };
    }),
    wikis: (wikis.results as Pick<WikiRow, 'name' | 'content' | 'tags_json' | 'created_at' | 'updated_at'>[]).map((w) => ({
      name: w.name,
      content: w.content,
      tags: safeJsonParse(w.tags_json, []),
      created_at: w.created_at,
      updated_at: w.updated_at,
    })),
  };

  return new Response(JSON.stringify(bundle, null, 2), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${project.project_key}-tasklog-export.json"`,
    },
  });
});
