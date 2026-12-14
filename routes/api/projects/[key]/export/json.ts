import { projectChecklistsFromResult, projectChecklistsStatement } from '#server/checklists.ts';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { safeJsonParse } from '#server/http.ts';
import { isGuestRole, requireProject } from '#server/projects.ts';
import type { BundleUser } from '#server/import-export.ts';
import type {
  CategoryRow,
  CustomFieldRow,
  IssueAssigneeRole,
  IssueCommentRow,
  IssueRow,
  StatusRow,
  UserRole,
  UserRow,
  WikiRow,
} from '#server/types.ts';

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
  | 'updated_at'
  | 'resolution_id'
  | 'custom_fields_json'
> & {
  issue_type_name: string | null;
  status_name: string | null;
  category_name: string | null;
  milestone_name: string | null;
  parent_issue_key: string | null;
};

type ExportedComment = Pick<IssueCommentRow, 'content' | 'change_log_json' | 'is_internal' | 'created_by' | 'created_at'> & {
  issue_key: string;
  author_name: string | null;
};

type ExportedPerson = { issue_key: string; user_id: number };
type ExportedAssignee = ExportedPerson & { role: IssueAssigneeRole };

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Keeps the primary assignee first without duplicates for issues stored without `issue_assignees` rows. */
function primaryFirst(primary: number | null, rest: number[] = []): number[] {
  return primary === null ? rest : [primary, ...rest.filter((v) => v !== primary)];
}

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
    issueAssignees,
    ballHolders,
    watchers,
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
                i.estimated_hours, i.actual_hours, i.assignee_id, i.created_by, i.created_at, i.updated_at, i.resolution_id, i.custom_fields_json,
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
      `SELECT i.issue_key, cm.content, cm.change_log_json, cm.is_internal, cm.created_by, cm.created_at,
              COALESCE(NULLIF(cm.guest_author_name, ''), u.name) as author_name
         FROM issue_comments cm
         JOIN issues i ON i.id = cm.issue_id
         LEFT JOIN users u ON u.id = cm.created_by
         WHERE i.project_id = ? ${cmInternalFilter} ORDER BY cm.created_at ASC`
    ).bind(project.id),
    env.DB.prepare(
      `SELECT name, content, tags_json, is_internal, created_at, updated_at FROM wikis WHERE project_id = ? ${wikiInternalFilter}`
    ).bind(project.id),
    env.DB.prepare('SELECT user_id, role FROM project_members WHERE project_id = ?').bind(project.id),
    env.DB.prepare('SELECT * FROM custom_fields WHERE project_id = ? ORDER BY display_order ASC, id ASC').bind(project.id),
    env.DB.prepare(
      `SELECT a.issue_key AS issue_key, b.issue_key AS related_issue_key FROM issue_relations r
         JOIN issues a ON a.id = r.issue_id JOIN issues b ON b.id = r.related_issue_id
         WHERE a.project_id = ?1 AND b.project_id = ?1`
    ).bind(project.id),
    env.DB.prepare(
      `SELECT i.issue_key, ia.user_id, ia.role FROM issue_assignees ia
         JOIN issues i ON i.id = ia.issue_id
         WHERE i.project_id = ? ORDER BY i.key_id ASC, ia.rowid ASC`
    ).bind(project.id),
    env.DB.prepare(
      `SELECT i.issue_key, ib.user_id FROM issue_ball_holders ib
         JOIN issues i ON i.id = ib.issue_id
         WHERE i.project_id = ? AND ib.user_id IS NOT NULL`
    ).bind(project.id),
    env.DB.prepare(
      `SELECT i.issue_key, w.user_id FROM issue_watchers w
         JOIN issues i ON i.id = w.issue_id
         WHERE i.project_id = ? ORDER BY i.key_id ASC, w.created_at ASC, w.user_id ASC`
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

  // The members and their roles come from the one read: a member added or removed after it is not in this export.
  const projectRoles = new Map((memberIds.results as { user_id: number; role: UserRole }[]).map((row) => [row.user_id, row.role]));
  const candidateUserIds = new Set<number>(projectRoles.keys());
  const referenceOnlyIds = new Set<number>();
  for (const iss of issues.results as ExportedIssue[]) {
    if (iss.assignee_id !== null) candidateUserIds.add(iss.assignee_id);
    if (iss.created_by !== null) {
      candidateUserIds.add(iss.created_by);
      referenceOnlyIds.add(iss.created_by);
    }
  }
  for (const cm of comments.results as ExportedComment[]) {
    if (cm.created_by !== null) {
      candidateUserIds.add(cm.created_by);
      referenceOnlyIds.add(cm.created_by);
    }
  }
  // A checklist can still name someone who left the project. Keep the reference without adding them as a member.
  const checklistsByIssue = projectChecklistsFromResult(clRes);
  for (const lists of checklistsByIssue.values()) {
    for (const cl of lists)
      for (const it of cl.items)
        if (it.assignee_id !== null) {
          candidateUserIds.add(it.assignee_id);
          referenceOnlyIds.add(it.assignee_id);
        }
  }
  for (const row of issueAssignees.results as ExportedAssignee[]) candidateUserIds.add(row.user_id);
  for (const row of ballHolders.results as ExportedPerson[]) candidateUserIds.add(row.user_id);
  for (const row of watchers.results as ExportedPerson[]) candidateUserIds.add(row.user_id);

  type QueriedUser = Pick<UserRow, 'id' | 'name' | 'email' | 'role' | 'status'>;
  const queried =
    candidateUserIds.size === 0
      ? { results: [] as QueriedUser[] }
      : await env.DB.prepare('SELECT id, name, email, role, status FROM users WHERE id IN (SELECT value FROM json_each(?))')
          .bind(JSON.stringify([...candidateUserIds]))
          .all<QueriedUser>();
  const users = { results: queried.results.map((u) => ({ ...u, project_role: projectRoles.get(u.id) ?? null })) };

  // Only current project members go into `bundle.users` so older importers never grant unexpected membership.
  // Non-member space admins go into `bundle.space_admins` (and former non-admin authors go into `bundle.authors`)
  // so older importers ignore them instead of granting `member`, while current importers restore their links cleanly.
  // A space admin outside the project is listed as the user list shows accounts: to a space admin all of them, to
  // anyone else the active ones. One who is not listed stays the author of what they wrote, as a former member does.
  const eligibleParticipantIds = new Set<number>();
  for (const u of users.results) {
    const listedAdmin = u.role === 'admin' && (user.role === 'admin' || u.status === 'active');
    if (u.project_role !== null || listedAdmin) eligibleParticipantIds.add(u.id);
  }

  const fieldNames = new Map((customFields.results as CustomFieldRow[]).map((f) => [String(f.id), f.name]));

  const ref = (id: number | null) => (id === null ? null : String(id));
  const commentsByIssue: Partial<
    Record<
      string,
      {
        content: string;
        change_log: unknown[];
        is_internal: number;
        author: string | null;
        author_ref: string | null;
        created_at: string;
      }[]
    >
  > = {};
  for (const c of comments.results as ExportedComment[]) {
    (commentsByIssue[c.issue_key] ??= []).push({
      content: c.content,
      change_log: safeJsonParse(c.change_log_json, []),
      is_internal: c.is_internal,
      author: c.author_name,
      author_ref: ref(c.created_by),
      created_at: c.created_at,
    });
  }
  const bundleUsers: BundleUser[] = users.results
    .filter((u) => u.project_role !== null)
    .map((u) => ({
      ref: String(u.id),
      name: u.name,
      email: u.email,
      role: u.role === 'guest' ? 'guest' : 'member',
      project_role: u.project_role!,
      ...(u.role === 'guest' ? { space_guest: true } : {}),
    }));
  const bundleSpaceAdmins: Omit<BundleUser, 'project_role' | 'space_admin'>[] = users.results
    .filter((u) => u.project_role === null && eligibleParticipantIds.has(u.id))
    .map((u) => ({
      ref: String(u.id),
      name: u.name,
      email: u.email,
      role: 'member',
    }));
  const bundleAuthors: Omit<BundleUser, 'project_role' | 'space_admin'>[] = users.results
    .filter((u) => !eligibleParticipantIds.has(u.id) && referenceOnlyIds.has(u.id))
    .map((u) => ({
      ref: String(u.id),
      name: u.name,
      email: u.email,
      role: u.role === 'guest' ? 'guest' : 'member',
    }));

  const assigneeIdsByIssue = new Map<string, number[]>();
  const reviewerRefsByIssue = new Map<string, string[]>();
  for (const row of issueAssignees.results as ExportedAssignee[]) {
    if (!eligibleParticipantIds.has(row.user_id)) continue;
    if (row.role === 'reviewer') pushTo(reviewerRefsByIssue, row.issue_key, String(row.user_id));
    else pushTo(assigneeIdsByIssue, row.issue_key, row.user_id);
  }
  const ballRefByIssue = new Map<string, string>();
  for (const row of ballHolders.results as ExportedPerson[]) {
    if (eligibleParticipantIds.has(row.user_id)) ballRefByIssue.set(row.issue_key, String(row.user_id));
  }
  const watcherRefsByIssue = new Map<string, string[]>();
  for (const row of watchers.results as ExportedPerson[]) {
    if (eligibleParticipantIds.has(row.user_id)) pushTo(watcherRefsByIssue, row.issue_key, String(row.user_id));
  }

  const categoriesByIssue = new Map<string, { ref: string; name: string }[]>();
  for (const row of issueCategories.results as { issue_key: string; id: number; name: string }[]) {
    pushTo(categoriesByIssue, row.issue_key, { ref: String(row.id), name: row.name });
  }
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
      archived: project.archived,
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
    ...(bundleSpaceAdmins.length > 0 ? { space_admins: bundleSpaceAdmins } : {}),
    ...(bundleAuthors.length > 0 ? { authors: bundleAuthors } : {}),
    issues: (issues.results as ExportedIssue[]).map(({ category_id, status_id, assignee_id, created_by, custom_fields_json, ...i }) => {
      const cats = categoriesByIssue.get(i.issue_key) ?? [];
      const primaryId = assignee_id !== null && eligibleParticipantIds.has(assignee_id) ? assignee_id : null;
      const assigneeIds = primaryFirst(primaryId, assigneeIdsByIssue.get(i.issue_key));
      return {
        ...i,
        status_ref: ref(status_id),
        category_ref: ref(category_id),
        category_names: cats.map((c) => c.name),
        category_refs: cats.map((c) => c.ref),
        // Keyed by field name, since the field ids of the importing space differ.
        custom_fields: Object.fromEntries(
          Object.entries(safeJsonParse(custom_fields_json, {}) as Record<string, unknown>)
            .filter(([id]) => fieldNames.has(id))
            .map(([id, value]) => [fieldNames.get(id), value])
        ),
        assignee_ref: ref(assigneeIds[0] ?? null),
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
        assignee_refs: assigneeIds.map(String),
        reviewer_refs: reviewerRefsByIssue.get(i.issue_key) ?? [],
        ball_ref: ballRefByIssue.get(i.issue_key) ?? null,
        watcher_refs: watcherRefsByIssue.get(i.issue_key) ?? [],
      };
    }),
    wikis: (wikis.results as Pick<WikiRow, 'name' | 'content' | 'tags_json' | 'is_internal' | 'created_at' | 'updated_at'>[]).map((w) => ({
      name: w.name,
      content: w.content,
      tags: safeJsonParse(w.tags_json, []),
      is_internal: w.is_internal,
      created_at: w.created_at,
      updated_at: w.updated_at,
    })),
  };

  return new Response(JSON.stringify(bundle, null, 2), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${project.project_key}-tasklog-export.json"`,
    },
  });
});
