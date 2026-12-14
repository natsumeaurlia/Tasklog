import { insertCategoriesByIssueKeyStatement } from './categories.ts';
import { parseImportedChecklists } from './checklists.ts';
import type { NormalizedImportChecklist } from './checklists.ts';
import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES } from './db.ts';
import { isValidHexColor, nowSql, sanitizeProjectKey } from './http.ts';
import { insertEach } from './orm.ts';
import { issues } from './schema.ts';
import type { AuthUser, RequestBody, UserRole, UserRow } from './types.ts';
import { DEFAULT_THEME, isThemeId } from './themes.ts';
import { isIssueDate, isTimeOfDay } from './time-of-day.ts';
import { AVATAR_COLORS, validEmail } from './users.ts';

export interface ImportedProject {
  project: { id: number; project_key: string; name: string };
  counts: { issues: number; comments: number; wikis: number };
}

/** A person an export names. Its issues and comments point at them by `ref`, an id only the export uses. */
export interface BundleUser {
  ref: string;
  name: string;
  email: string;
  role: Exclude<UserRole, 'admin'>;
  /** Their role in the exported project, null when not a member (kept only as a reference), or undefined in older bundles. */
  project_role?: UserRole | null;
}

/** The Tasklog user each bundle's user refs stand for, and how many accounts the import added. */
export interface UserLinks {
  byBundle: Map<string, number>[];
  linkedCount: number;
  invited: number;
}

/** Reads the `users` of one project bundle. Entries without a ref are dropped; of entries sharing a ref the first stands. */
export function parseBundleUsers(raw: unknown): BundleUser[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.flatMap((u: RequestBody | null) => {
    const ref = String(u?.ref ?? '').trim();
    if (!u || !ref || seen.has(ref)) return [];
    seen.add(ref);
    return [
      {
        ref,
        name: String(u.name || '').trim() || ref,
        email: String(u.email || '')
          .trim()
          .toLowerCase(),
        role: u.role === 'guest' ? 'guest' : 'member',
        project_role: u.project_role === null ? null : ['admin', 'member', 'guest'].includes(u.project_role) ? u.project_role : undefined,
      },
    ];
  });
}

export function validateBundleChecklists(bundle: RequestBody): NormalizedImportChecklist[][] {
  const issueItems: RequestBody[] = Array.isArray(bundle.issues) ? bundle.issues : [];
  return issueItems.map((item) => parseImportedChecklists(item.checklists));
}

/**
 * Decides the Tasklog user behind each bundle user, keeping ref scopes per bundle while sharing email-based
 * deduplication and account creation across bundles.
 */
export async function linkBundleUsers(
  db: D1Database,
  importer: AuthUser,
  userGroups: BundleUser[][],
  choices: Record<string, unknown> = {}
): Promise<UserLinks> {
  const byBundle = userGroups.map(() => new Map<string, number>());
  let invited = 0;

  const choiceIds = new Set<number>();
  const lookupEmails = new Set<string>();
  for (const users of userGroups) {
    for (const u of users) {
      const choice = choices[u.ref];
      if (choice === null) continue;
      if (typeof choice === 'number') choiceIds.add(choice);
      else if (u.email) lookupEmails.add(u.email);
    }
  }

  const existingById = new Set<number>();
  const existingByEmail = new Map<string, number>();
  const existingUserIds = new Set<string>();
  const loadStmts: D1PreparedStatement[] = [];
  if (choiceIds.size > 0 || lookupEmails.size > 0) {
    loadStmts.push(
      db
        .prepare(
          'SELECT id, LOWER(email) AS email FROM users WHERE id IN (SELECT value FROM json_each(?)) OR LOWER(email) IN (SELECT value FROM json_each(?))'
        )
        .bind(JSON.stringify([...choiceIds]), JSON.stringify([...lookupEmails]))
    );
  }
  if (importer.role === 'admin' && lookupEmails.size > 0) {
    loadStmts.push(db.prepare('SELECT user_id FROM users'));
  }
  if (loadStmts.length > 0) {
    const res = await db.batch(loadStmts);
    for (const r of res[0].results as { id: number; email: string }[]) {
      existingById.add(r.id);
      existingByEmail.set(r.email, r.id);
    }
    if (loadStmts.length > 1) {
      for (const r of res[1].results as { user_id: string }[]) existingUserIds.add(r.user_id);
    }
  }

  const toInvite: { userId: string; email: string; name: string; role: Exclude<UserRole, 'admin'>; color: string }[] = [];
  const pendingByEmail = new Map<string, number>();
  const pendingRefLinks: [number, string, number][] = [];
  userGroups.forEach((users, groupIdx) => {
    for (const u of users) {
      const choice = choices[u.ref];
      if (choice === null) continue;
      if (typeof choice === 'number') {
        if (existingById.has(choice)) byBundle[groupIdx].set(u.ref, choice);
        continue;
      }
      const existing = existingByEmail.get(u.email);
      if (existing !== undefined) {
        byBundle[groupIdx].set(u.ref, existing);
      } else if (importer.role === 'admin' && validEmail(u.email)) {
        let inviteIdx = pendingByEmail.get(u.email);
        if (inviteIdx === undefined) {
          const base =
            (u.email.split('@')[0] || '')
              .toLowerCase()
              .replace(/[^a-z0-9_.-]/g, '')
              .slice(0, 28) || 'user';
          let userId = base;
          for (let n = 2; existingUserIds.has(userId); n++) userId = `${base}${n}`;
          existingUserIds.add(userId);
          const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
          inviteIdx = toInvite.push({ userId, email: u.email, name: u.name, role: u.role, color }) - 1;
          pendingByEmail.set(u.email, inviteIdx);
        }
        pendingRefLinks.push([groupIdx, u.ref, inviteIdx]);
      }
    }
  });

  if (toInvite.length > 0) {
    const insRes = await db.batch(
      toInvite.map((u) =>
        db
          .prepare(
            "INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES (?, ?, ?, '', ?, 'invited', ?)"
          )
          .bind(u.userId, u.email, u.name, u.role, u.color)
      )
    );
    invited = toInvite.length;
    for (const [groupIdx, ref, idx] of pendingRefLinks) byBundle[groupIdx].set(ref, insRes[idx].meta.last_row_id);
  }
  const linkedCount = new Set(byBundle.flatMap((m) => [...m.values()])).size;
  return { byBundle, linkedCount, invited };
}

/** Display name to user id, for exports whose comments name their author but carry no ref. Shared names are left out. */
async function usersByUniqueName(db: D1Database): Promise<Map<string, number>> {
  const { results } = await db.prepare('SELECT id, name FROM users').all<Pick<UserRow, 'id' | 'name'>>();
  const byName = new Map<string, number>();
  const shared = new Set<string>();
  for (const r of results) {
    if (byName.has(r.name)) shared.add(r.name);
    byName.set(r.name, r.id);
  }
  for (const name of shared) byName.delete(name);
  return byName;
}

// The issues table is not STRICT, so SQLite stores non-numeric values as text.
function importedHours(value: unknown): number | null {
  if (typeof value === 'string') value = value.trim() ? Number(value) : null;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Rejects malformed or unknown `category_refs` before creating users or projects during JSON import. */
export function validateBundleCategories(bundle: RequestBody): void {
  // A category without a name is not created, as on main. A ref to it is known, and the issue goes in without it.
  const declaredRefs = new Set<string>();
  for (const cat of Array.isArray(bundle.categories) ? bundle.categories : []) {
    if (cat && cat.ref !== undefined && cat.ref !== null) declaredRefs.add(String(cat.ref));
  }
  for (const item of Array.isArray(bundle.issues) ? bundle.issues : []) {
    if (!item || item.category_refs === undefined) continue;
    if (!Array.isArray(item.category_refs)) {
      throw new Error('category_refs は配列で指定してください');
    }
    for (const rawRef of item.category_refs) {
      if ((typeof rawRef !== 'string' && typeof rawRef !== 'number') || !declaredRefs.has(String(rawRef))) {
        throw new Error(`不明なカテゴリー参照が含まれています: ${String(rawRef)}`);
      }
    }
  }
}

export async function importTasklogBundle(
  db: D1Database,
  importer: AuthUser,
  bundle: RequestBody,
  byRef: Map<string, number>,
  parsedChecklists: NormalizedImportChecklist[][] = validateBundleChecklists(bundle)
): Promise<ImportedProject> {
  validateBundleCategories(bundle);
  const userId = importer.id;
  let projectKey = sanitizeProjectKey(bundle.project?.project_key || 'IMPORT');
  if (projectKey.length < 2) projectKey = 'IMPORT';

  // Ensure unique project key in one query
  const { results: existingKeys } = await db
    .prepare(
      "SELECT UPPER(project_key) AS k FROM projects WHERE UPPER(project_key) = UPPER(?) OR UPPER(project_key) LIKE UPPER(?) ESCAPE '\\'"
    )
    .bind(projectKey, `${projectKey.replace(/[\\%_]/g, '\\$&')}\\_%`)
    .all<{ k: string }>();
  const takenKeys = new Set(existingKeys.map((r) => r.k));
  let candidateKey = projectKey;
  for (let suffix = 2; takenKeys.has(candidateKey); suffix++) candidateKey = `${projectKey}_${suffix}`;
  projectKey = candidateKey;

  const projName = String(bundle.project?.name || projectKey);
  const p = bundle.project || {};
  const flag = (v: unknown) => (v === 0 || v === false ? 0 : 1);
  const res = await db
    .prepare(
      `INSERT INTO projects (project_key, name, description, icon_color, theme, chart_enabled, subtasking_enabled, wiki_enabled, files_enabled, git_enabled, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      projectKey,
      projName,
      String(p.description || ''),
      /^#[0-9a-fA-F]{6}$/.test(String(p.icon_color)) ? p.icon_color : '#4655C4',
      isThemeId(p.theme) ? p.theme : DEFAULT_THEME,
      flag(p.chart_enabled),
      flag(p.subtasking_enabled),
      flag(p.wiki_enabled),
      flag(p.files_enabled),
      flag(p.git_enabled),
      userId
    )
    .run();
  const projectId = res.meta.last_row_id;

  try {
    return await populateImportedProject(db, importer, bundle, byRef, parsedChecklists, projectId, projectKey, projName);
  } catch (err) {
    await db.prepare('DELETE FROM projects WHERE id = ?').bind(projectId).run();
    throw err;
  }
}

async function populateImportedProject(
  db: D1Database,
  importer: AuthUser,
  bundle: RequestBody,
  byRef: Map<string, number>,
  parsedChecklists: NormalizedImportChecklist[][],
  projectId: number,
  projectKey: string,
  projName: string
): Promise<ImportedProject> {
  const userId = importer.id;
  const linked = (ref: unknown) => (typeof ref === 'string' || typeof ref === 'number' ? byRef.get(String(ref)) : undefined);
  // A record says who wrote it. Only a space administrator's import may say that of other people; in anyone else's,
  // what the bundle gives to others is recorded as written by the importer.
  const author = (ref: unknown) => {
    const id = linked(ref);
    return importer.role === 'admin' || id === userId ? id : undefined;
  };

  const setupStmts: D1PreparedStatement[] = [
    db
      .prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned) VALUES (?, ?, ?, 0)')
      .bind(projectId, userId, 'admin'),
    ...parseBundleUsers(bundle.users).flatMap((u) => {
      const memberId = linked(u.ref);
      if (memberId === undefined || memberId === userId || u.project_role === null) return [];
      const projRole = u.project_role === 'admin' || u.project_role === 'guest' ? u.project_role : 'member';
      return [
        db
          .prepare(
            `INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned)
               SELECT ?, id, CASE WHEN role = 'guest' AND ? = 'admin' THEN 'member' ELSE ? END, 0 FROM users WHERE id = ?`
          )
          .bind(projectId, projRole, projRole, memberId),
      ];
    }),
  ];

  const typesToCreate = Array.isArray(bundle.issueTypes) && bundle.issueTypes.length > 0 ? bundle.issueTypes : DEFAULT_ISSUE_TYPES;
  const statusesToCreate = Array.isArray(bundle.statuses) && bundle.statuses.length > 0 ? bundle.statuses : DEFAULT_STATUSES;
  const categoriesToCreate = (bundle.categories || []).filter((c: { name?: unknown }) => Boolean(c.name)) as {
    ref?: string | number | null;
    name: string;
  }[];
  const milestonesToCreate = (bundle.milestones || []).filter((m: { name?: unknown }) => Boolean(m.name));
  const seenCfNames = new Set<string>();
  const customFieldsToCreate: RequestBody[] = (Array.isArray(bundle.customFields) ? bundle.customFields : []).filter(
    (f: RequestBody | null) => {
      if (!f?.name || seenCfNames.has(String(f.name))) return false;
      seenCfNames.add(String(f.name));
      return true;
    }
  );

  const stageGroup = <T extends object>(items: T[], build: (item: T, i: number) => D1PreparedStatement, keyOf: (item: T) => string) => {
    const start = setupStmts.length;
    items.forEach((item, i) => setupStmts.push(build(item, i)));
    return () => {
      const byName = new Map<string, number>();
      const byRef = new Map<string, number>();
      items.forEach((item, i) => {
        const id = setupRes[start + i].meta.last_row_id;
        byName.set(keyOf(item), id);
        if ('ref' in item && (typeof item.ref === 'string' || typeof item.ref === 'number')) byRef.set(String(item.ref), id);
      });
      return { byName, byRef };
    };
  };

  const getTypeMap = stageGroup(
    typesToCreate,
    (t: { name: string; color?: string }, i) =>
      db
        .prepare('INSERT INTO issue_types (project_id, name, color, display_order) VALUES (?, ?, ?, ?)')
        .bind(projectId, t.name, isValidHexColor(t.color) ? t.color : '#1C7ED6', i + 1),
    (t) => t.name
  );
  const getStatusMap = stageGroup(
    statusesToCreate,
    (s: { ref?: unknown; name: string; color?: string; is_closed?: unknown; hidden_on_board?: unknown }, i) =>
      db
        .prepare('INSERT INTO statuses (project_id, name, color, display_order, is_closed, hidden_on_board) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(projectId, s.name, isValidHexColor(s.color) ? s.color : '#3E63DD', i + 1, s.is_closed ? 1 : 0, s.hidden_on_board ? 1 : 0),
    (s) => s.name
  );
  const getCategoryMap = stageGroup(
    categoriesToCreate,
    (c: { ref?: unknown; name: string; color?: string; display_order?: unknown }) =>
      db
        .prepare('INSERT INTO categories (project_id, name, color, display_order) VALUES (?, ?, ?, ?)')
        .bind(
          projectId,
          c.name,
          isValidHexColor(c.color) ? c.color : '',
          typeof c.display_order === 'number' && Number.isInteger(c.display_order) && c.display_order >= 0 ? c.display_order : 0
        ),
    (c) => c.name
  );
  const getMilestoneMap = stageGroup(
    milestonesToCreate,
    (m: { name: string; description?: string; start_date?: string; release_due_date?: string }) =>
      db
        .prepare('INSERT INTO milestones (project_id, name, description, start_date, release_due_date) VALUES (?, ?, ?, ?, ?)')
        .bind(projectId, m.name, m.description || '', m.start_date || '', m.release_due_date || ''),
    (m) => m.name
  );
  const getCustomFieldMap = stageGroup(
    customFieldsToCreate,
    (f, i) => {
      const fieldType = ['text', 'textarea', 'number', 'date', 'select'].includes(f.field_type) ? f.field_type : 'text';
      return db
        .prepare(
          'INSERT INTO custom_fields (project_id, name, field_type, options_json, required, display_order) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .bind(
          projectId,
          String(f.name),
          fieldType,
          JSON.stringify(Array.isArray(f.options) ? f.options.map(String) : []),
          f.required ? 1 : 0,
          i + 1
        );
    },
    (f) => String(f.name)
  );

  const setupRes = await db.batch(setupStmts);
  const { byName: typeMap } = getTypeMap();
  const { byName: statusMap, byRef: statusRefs } = getStatusMap();
  const { byName: categoryMap, byRef: categoryRefs } = getCategoryMap();
  const { byName: milestoneMap } = getMilestoneMap();
  const customFieldIds = getCustomFieldMap().byName;

  const customFieldValues = (raw: unknown) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(raw && typeof raw === 'object' ? raw : {})
          .filter(([name]) => customFieldIds.has(name))
          .map(([name, value]) => [String(customFieldIds.get(name)), value])
      )
    );

  const defaultTypeId = typeMap.values().next().value ?? null;
  const defaultStatusId = statusMap.values().next().value ?? null;

  // Issues & comments
  let maxKeyId = 0;
  const oldKeyToNewId: Record<string, number> = {};
  const parentLinks: { issueId: number; parentKey: string }[] = [];
  const now = nowSql();

  const byName = importer.role === 'admin' ? await usersByUniqueName(db) : new Map<string, number>();
  const issueItems: RequestBody[] = Array.isArray(bundle.issues) ? bundle.issues : [];
  const issueKeys = issueItems.map((item) => {
    const keyId = Number(item.key_id) || maxKeyId + 1;
    if (keyId > maxKeyId) maxKeyId = keyId;
    return { keyId, issueKey: `${projectKey}-${keyId}` };
  });
  const issueCategoryIds = issueItems.map((item) => {
    const ids: number[] = [];
    const seen = new Set<number>();
    const addId = (id: number | undefined) => {
      if (id !== undefined && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    };
    if (Array.isArray(item.category_refs)) {
      for (const rawRef of item.category_refs) addId(categoryRefs.get(String(rawRef)));
      return ids;
    }
    if (item.category_ref != null) addId(categoryRefs.get(String(item.category_ref)));
    if (ids.length) return ids;
    const names: unknown[] = [
      ...(item.category_name ? [item.category_name] : []),
      ...(Array.isArray(item.category_names) ? item.category_names : []),
    ];
    for (const rawName of names) {
      if (typeof rawName === 'string') addId(categoryMap.get(rawName));
    }
    return ids;
  });
  const insertIssue = insertEach(db, issues);
  const issueInsertRes = issueItems.length
    ? await db.batch([
        ...issueItems.map((item, i) => {
          const { keyId, issueKey } = issueKeys[i];
          const creatorId = author(item.created_by_ref) ?? userId;
          return insertIssue({
            project_id: projectId,
            key_id: keyId,
            issue_key: issueKey,
            issue_type_id: (item.issue_type_name && typeMap.get(item.issue_type_name)) || defaultTypeId,
            summary: String(item.summary || '(件名なし)'),
            description: String(item.description || ''),
            status_id:
              (item.status_ref != null && statusRefs.get(String(item.status_ref))) ||
              (item.status_name && statusMap.get(item.status_name)) ||
              defaultStatusId,
            priority_id: Number(item.priority_id) || 3,
            category_id: issueCategoryIds[i][0] ?? null,
            milestone_id: (item.milestone_name && milestoneMap.get(item.milestone_name)) || null,
            assignee_id: linked(item.assignee_ref) ?? null,
            start_date: String(item.start_date || ''),
            due_date: String(item.due_date || ''),
            start_time: isIssueDate(item.start_date) && isTimeOfDay(item.start_time) ? item.start_time : '',
            due_time: isIssueDate(item.due_date) && isTimeOfDay(item.due_time) ? item.due_time : '',
            estimated_hours: importedHours(item.estimated_hours),
            actual_hours: importedHours(item.actual_hours),
            resolution_id: [0, 1, 2, 3, 4].includes(item.resolution_id) ? item.resolution_id : null,
            custom_fields_json: customFieldValues(item.custom_fields),
            created_by: creatorId,
            updated_by: creatorId,
            created_at: item.created_at || now,
            updated_at: now,
          });
        }),
        ...issueCategoryIds.flatMap((cids, i) =>
          cids.length > 1 ? [insertCategoriesByIssueKeyStatement(db, issueKeys[i].issueKey, cids.slice(1))] : []
        ),
      ])
    : [];

  let importedComments = 0;
  const followUpStmts: D1PreparedStatement[] = [];
  issueItems.forEach((item, idx) => {
    const newIssueId = issueInsertRes[idx].meta.last_row_id;
    if (item.issue_key) oldKeyToNewId[item.issue_key] = newIssueId;
    oldKeyToNewId[issueKeys[idx].issueKey] = newIssueId;
    if (item.parent_issue_key) parentLinks.push({ issueId: newIssueId, parentKey: item.parent_issue_key });

    for (const cl of parsedChecklists[idx]) {
      followUpStmts.push(
        db.prepare('INSERT INTO issue_checklists (issue_id, title, position) VALUES (?, ?, ?)').bind(newIssueId, cl.title, cl.position)
      );
      // The batch runs in order and the issue is new, so the newest checklist of the issue is the one just added.
      for (const ci of cl.items) {
        followUpStmts.push(
          db
            .prepare(
              `INSERT INTO issue_checklist_items (checklist_id, content, checked, assignee_id, start_date, due_date, start_time, due_time, position)
               VALUES ((SELECT MAX(id) FROM issue_checklists WHERE issue_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              newIssueId,
              ci.content,
              ci.checked,
              linked(ci.assignee_ref) ?? null,
              ci.start_date,
              ci.due_date,
              ci.start_time,
              ci.due_time,
              ci.position
            )
        );
      }
    }

    for (const cm of item.comments || []) {
      const rawLog = Array.isArray(cm.change_log) ? cm.change_log : [];
      if (!cm.content && rawLog.length === 0) continue;
      const changeLog = rawLog.map((entry: unknown) => {
        if (!entry || typeof entry !== 'object') return entry;
        const e = entry as Record<string, unknown>;
        if (e.field !== 'status_id') return entry;
        const next = { ...e };
        for (const idKey of ['old_id', 'new_id'] as const) {
          // A null says the status was none. It needs no status of the copy and stays, as a key that is not there does.
          if (next[idKey] === undefined || next[idKey] === null) continue;
          const ref = next[idKey];
          const mapped = typeof ref === 'string' || typeof ref === 'number' ? statusRefs.get(String(ref)) : undefined;
          if (mapped !== undefined) next[idKey] = mapped;
          else delete next[idKey];
        }
        return next;
      });
      const hasAuthorRef = cm.author_ref !== null && cm.author_ref !== undefined && String(cm.author_ref).trim() !== '';
      const authorId = (hasAuthorRef ? author(cm.author_ref) : cm.author ? byName.get(String(cm.author)) : undefined) ?? userId;
      followUpStmts.push(
        db
          .prepare(
            'INSERT INTO issue_comments (issue_id, content, change_log_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
          )
          .bind(newIssueId, String(cm.content || ''), JSON.stringify(changeLog), authorId, cm.created_at || now, cm.created_at || now)
      );
      importedComments++;
    }
  });

  for (const link of parentLinks) {
    const parentId = oldKeyToNewId[link.parentKey];
    if (parentId) followUpStmts.push(db.prepare('UPDATE issues SET parent_issue_id = ? WHERE id = ?').bind(parentId, link.issueId));
  }
  for (const rel of Array.isArray(bundle.relations) ? bundle.relations : []) {
    const a = oldKeyToNewId[String(rel?.issue_key)];
    const b = oldKeyToNewId[String(rel?.related_issue_key)];
    if (a && b && a !== b)
      followUpStmts.push(db.prepare('INSERT OR IGNORE INTO issue_relations (issue_id, related_issue_id) VALUES (?, ?)').bind(a, b));
  }
  followUpStmts.push(db.prepare('UPDATE projects SET issue_seq = ? WHERE id = ?').bind(maxKeyId, projectId));

  let importedWikis = 0;
  const wikiItems = (Array.isArray(bundle.wikis) ? bundle.wikis : []).filter((w: { name?: unknown }) => Boolean(w.name));
  if (wikiItems.length > 0) {
    const wikiStmts = wikiItems.map((w: RequestBody) =>
      db
        .prepare(
          'INSERT OR IGNORE INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)'
        )
        .bind(
          projectId,
          String(w.name),
          String(w.content || ''),
          JSON.stringify(Array.isArray(w.tags) ? w.tags : []),
          userId,
          userId,
          w.created_at || now,
          w.updated_at || now
        )
    );
    const wikiRes = await db.batch(wikiStmts);
    wikiItems.forEach((w: RequestBody, idx: number) => {
      const wikiId = wikiRes[idx].meta.last_row_id;
      if (wikiId) {
        importedWikis++;
        followUpStmts.push(
          db
            .prepare('INSERT INTO wiki_revisions (wiki_id, version, name, content, updated_by, created_at) VALUES (?, 1, ?, ?, ?, ?)')
            .bind(wikiId, String(w.name), String(w.content || ''), userId, now)
        );
      }
    });
  }
  const hasHomeInBundle = wikiItems.some((w: { name: unknown }) => String(w.name) === 'Home');
  if (!hasHomeInBundle) {
    followUpStmts.push(
      db
        .prepare(
          "INSERT OR IGNORE INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by) VALUES (?, 'Home', ?, '[]', 1, ?, ?)"
        )
        .bind(projectId, `# ${projName}\n\nインポートされたプロジェクトです。`, userId, userId)
    );
  }
  await db.batch(followUpStmts);

  return {
    project: { id: projectId, project_key: projectKey, name: projName },
    counts: { issues: issueItems.length, comments: importedComments, wikis: importedWikis },
  };
}
