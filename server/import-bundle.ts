import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES } from './db.ts';
import { isValidHexColor, sanitizeProjectKey } from './http.ts';
import type { BundleUser, UserLinks } from './import-export.ts';
import { DEFAULT_THEME, isThemeId } from './themes.ts';
import { importedTime } from './time-of-day.ts';
import type { AuthUser, RequestBody } from './types.ts';

/**
 * What the JSON import writes: the project from a bundle's header, and the bundle's issues turned into rows that a
 * handful of `INSERT ... SELECT ... FROM json_each(?)` statements write, one per table.
 * The bundle is untrusted input; every field is read defensively.
 */

/** A bound value stays under this many bytes; D1 refuses one over 2MB. */
const MAX_JSON_BYTES = 900_000;

/** UTF-8 byte length of `text` without allocating a `Uint8Array`, matching `TextEncoder.encode(text).byteLength`. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** A UTF-16 half with no other half: SQLite reads it from JSON otherwise than from a bound string. */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * An integer past 2^53, such as a key id of 1000000000000000100: JSON writes it in the shortest digits that read back
 * as the same double, and SQLite reads those digits as another integer than the one binding the double stores.
 */
const unsafeInteger = (value: number) => Number.isInteger(value) && !Number.isSafeInteger(value);

/**
 * Whether `json_extract` gives back what binding the row's values stores, as the import did before the chunks: it
 * does for null, a string and a number, but not for a string with a lone surrogate, an integer past 2^53, a number or
 * boolean in a column of text the bundle filled as it was (`text`), an array (bound as bytes) or an object (refused).
 * A row that names an issue by such a key id is bound as the issue is, so the two find each other.
 */
function sameThroughJson(row: object, text: ReadonlySet<string>): boolean {
  for (const [field, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && !LONE_SURROGATE.test(value)) continue;
    if (typeof value === 'number' && !text.has(field) && !unsafeInteger(value)) continue;
    return false;
  }
  return true;
}

/**
 * `rows` in order as JSON arrays of at most `MAX_JSON_BYTES` each. A row over that on its own is left as the row: its
 * escaped JSON can pass D1's limit on one value even when each of its values is within it. So is a row whose values
 * JSON would store otherwise (`sameThroughJson`).
 */
export function jsonChunks(rows: readonly object[], text: ReadonlySet<string> = new Set()): (string | object)[] {
  const out: (string | object)[] = [];
  let part: string[] = [];
  let size = 2;
  const flush = () => {
    if (part.length > 0) out.push(`[${part.join(',')}]`);
    part = [];
    size = 2;
  };
  for (const row of rows) {
    if (!sameThroughJson(row, text)) {
      flush();
      out.push(row);
      continue;
    }
    const json = JSON.stringify(row);
    const bytes = utf8Length(json) + 1;
    if (size + bytes > MAX_JSON_BYTES) flush();
    if (2 + bytes > MAX_JSON_BYTES) {
      out.push(row);
      continue;
    }
    part.push(json);
    size += bytes;
  }
  flush();
  return out;
}

/** SQL that reads each field of a row through `value`, which gives the SQL expression of a field. */
type RowSql = (value: (field: string) => string) => string;

/**
 * One statement per JSON chunk of `rows`, bound as `?1` = project id, `?2` = the rows, then `extra`. A row left out of
 * the chunks binds each field as a value of its own after those, with a one-row array as `?2`, as the import did
 * before the chunks. `text` names the fields of text columns that hold a bundle's value as it was.
 */
function rowStatements(
  db: D1Database,
  sql: RowSql,
  projectId: number,
  rows: readonly object[],
  extra: readonly unknown[] = [],
  text: ReadonlySet<string> = new Set()
): D1PreparedStatement[] {
  if (rows.length === 0) return [];
  let chunked: D1PreparedStatement | undefined;
  return jsonChunks(rows, text).map((part) => {
    if (typeof part === 'string') {
      chunked ??= db.prepare(sql(VALUE));
      return chunked.bind(projectId, part, ...extra);
    }
    const fields = Object.keys(part);
    const at = new Map(fields.map((field, i) => [field, `?${3 + extra.length + i}`]));
    const values = Object.values(part).map((value: unknown) => (value === undefined ? null : value));
    return db.prepare(sql((field) => at.get(field) ?? 'NULL')).bind(projectId, '[0]', ...extra, ...values);
  });
}

export const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const truthy = (value: unknown) => value === true || value === 1 || value === '1' || value === 'true';

/** The ids of a project's lists by name, as bundle issues name them. */
export interface ProjectLists {
  types: Map<string, number>;
  statuses: Map<string, number>;
  categories: Map<string, number>;
  /** By the `ref` a bundle gives each category, which tells apart categories of the same name. */
  categoryRefs: Map<string, number>;
  milestones: Map<string, number>;
  customFields: Map<string, number>;
  defaultTypeId: number | null;
  defaultStatusId: number | null;
}

export interface ImportedProjectRef {
  id: number;
  project_key: string;
  name: string;
}

/** The key a new project from `requested` gets: sanitised, at least two characters, and `_2`, `_3`... while in `taken`. */
function freeProjectKey(requested: unknown, taken: ReadonlySet<string>): string {
  let projectKey = sanitizeProjectKey(requested || 'IMPORT');
  if (projectKey.length < 2) projectKey = 'IMPORT';
  let candidate = projectKey;
  for (let suffix = 2; taken.has(candidate); suffix++) candidate = `${projectKey}_${suffix}`;
  return candidate;
}

/** `freeProjectKey` against the keys of the projects there are. */
export async function uniqueProjectKey(db: D1Database, requested: unknown): Promise<string> {
  let projectKey = sanitizeProjectKey(requested || 'IMPORT');
  if (projectKey.length < 2) projectKey = 'IMPORT';
  const { results } = await db
    .prepare(
      "SELECT UPPER(project_key) AS k FROM projects WHERE UPPER(project_key) = UPPER(?) OR UPPER(project_key) LIKE UPPER(?) ESCAPE '\\'"
    )
    .bind(projectKey, `${projectKey.replace(/[\\%_]/g, '\\$&')}\\_%`)
    .all<{ k: string }>();
  return freeProjectKey(projectKey, new Set(results.map((r) => r.k)));
}

const flag = (v: unknown) => (v === 0 || v === false ? 0 : 1);

/**
 * Whether D1 binds `value` as the import binds a bundle's value as it is: it refuses an object and `undefined`, and
 * decides on an array itself (bytes), as it did for the import before.
 */
const bindable = (value: unknown) =>
  value === null || Array.isArray(value) || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/**
 * Why a bundle cannot be imported, or null. These are what the import has always failed on, checked before anyone is
 * invited or any project is made: no bundle, a type or status without a name, and categories or milestones given as
 * something other than a list, with an empty entry, or with a value D1 does not bind.
 */
export function bundleListsError(bundle: unknown): string | null {
  if (bundle === null || bundle === undefined) return 'プロジェクトの内容がありません';
  const lists = bundle as RequestBody;
  for (const key of ['issueTypes', 'statuses'] as const) {
    const items: unknown = lists[key];
    if (!Array.isArray(items)) continue;
    if (items.some((it: RequestBody | null) => !it || typeof it !== 'object' || it.name === null || !bindable(it.name))) {
      return `${key} の項目には name が必要です`;
    }
  }
  for (const key of ['categories', 'milestones'] as const) {
    const items: unknown = lists[key];
    if (!items) continue;
    if (!Array.isArray(items)) return `${key} は配列で指定してください`;
    const fields = key === 'milestones' ? ['name', 'description', 'start_date', 'release_due_date'] : ['name'];
    for (const it of items as (RequestBody | null | undefined)[]) {
      if (it === null || it === undefined) return `${key} に空の項目があります`;
      if (!it.name) continue;
      if (fields.some((field) => it[field] && !bindable(it[field]))) return `${key} の項目に使えない値があります`;
    }
  }
  return categoryRefsError(lists);
}

/** A bundle's category ref as the import reads it, or null for none. */
const refOf = (value: unknown): string | null => (value === null || value === undefined || value === '' ? null : String(value));

/**
 * When the categories carry refs, issues name their categories by ref: each ref names one category, and every ref an
 * issue gives is one of them. A bundle without refs names categories by name, as before.
 */
function categoryRefsError(bundle: RequestBody): string | null {
  const categories = (list(bundle.categories) as (RequestBody | null)[]).filter((c): c is RequestBody => Boolean(c?.name));
  const refs = new Set<string>();
  for (const category of categories) {
    const ref = refOf(category.ref);
    if (ref === null) continue;
    if (refs.has(ref)) return `categories の ref が重複しています: ${ref}`;
    refs.add(ref);
  }
  if (refs.size === 0) return null;
  for (const issue of list(bundle.issues) as (RequestBody | null)[]) {
    if (!issue || typeof issue !== 'object' || !Array.isArray(issue.category_refs)) continue;
    const missing = issue.category_refs.find((ref: unknown) => !refs.has(String(ref)));
    if (missing !== undefined) return `課題の category_refs にカテゴリーに無い ref があります: ${String(missing)}`;
  }
  return null;
}

type ListGroup = 'types' | 'statuses' | 'categories' | 'milestones' | 'customFields';

/** The statements that add a bundle header's issue types, statuses, categories, milestones and custom fields. */
function listStatements(
  db: D1Database,
  projectId: number,
  header: RequestBody,
  { defaults, orderFrom }: { defaults: boolean; orderFrom: { types: number; statuses: number } }
) {
  const typesIn = list(header.issueTypes);
  const statusesIn = list(header.statuses);
  const types = (defaults && typesIn.length === 0 ? DEFAULT_ISSUE_TYPES : typesIn) as RequestBody[];
  const statuses = (defaults && statusesIn.length === 0 ? DEFAULT_STATUSES : statusesIn) as RequestBody[];
  const categories = (list(header.categories) as (RequestBody | null)[]).filter((c): c is RequestBody => Boolean(c?.name));
  const milestones = (list(header.milestones) as (RequestBody | null)[]).filter((m): m is RequestBody => Boolean(m?.name));
  const seenFields = new Set<string>();
  const customFields = (list(header.customFields) as (RequestBody | null)[]).filter((f): f is RequestBody => {
    if (!f?.name || seenFields.has(String(f.name))) return false;
    seenFields.add(String(f.name));
    return true;
  });

  const insert = (table: string, row: Record<string, unknown>) => {
    const cols = Object.keys(row);
    return db
      .prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .bind(...cols.map((col) => row[col]));
  };
  const groups = {
    types: types.map((t, i) =>
      insert('issue_types', {
        project_id: projectId,
        name: t.name,
        color: isValidHexColor(t.color) ? t.color : '#1C7ED6',
        display_order: orderFrom.types + i + 1,
      })
    ),
    statuses: statuses.map((st, i) =>
      insert('statuses', {
        project_id: projectId,
        name: st.name,
        color: isValidHexColor(st.color) ? st.color : '#3E63DD',
        display_order: orderFrom.statuses + i + 1,
        is_closed: st.is_closed ? 1 : 0,
        hidden_on_board: truthy(st.hidden_on_board) ? 1 : 0,
      })
    ),
    // Without a display order the categories list by name, as they did before ordering existed.
    categories: categories.map((c) =>
      insert('categories', {
        project_id: projectId,
        name: c.name,
        color: isValidHexColor(c.color) ? c.color : '',
        display_order: Number.isInteger(c.display_order) && c.display_order > 0 ? c.display_order : 0,
      })
    ),
    milestones: milestones.map((m) =>
      insert('milestones', {
        project_id: projectId,
        name: m.name,
        description: m.description || '',
        start_date: m.start_date || '',
        release_due_date: m.release_due_date || '',
      })
    ),
    customFields: customFields.map((f, i) =>
      insert('custom_fields', {
        project_id: projectId,
        name: String(f.name),
        field_type: ['text', 'textarea', 'number', 'date', 'select'].includes(f.field_type) ? f.field_type : 'text',
        options_json: JSON.stringify(Array.isArray(f.options) ? f.options.map(String) : []),
        required: f.required ? 1 : 0,
        display_order: i + 1,
      })
    ),
  };
  const names = {
    types: types.map((t) => String(t.name)),
    statuses: statuses.map((st) => String(st.name)),
    categories: categories.map((c) => String(c.name)),
    categoryRefs: categories.map((c) => refOf(c.ref)),
    milestones: milestones.map((m) => String(m.name)),
    customFields: customFields.map((f) => String(f.name)),
  };
  return { groups, names };
}

/**
 * Creates the project a bundle header describes, with its members, lists and settings, and returns their ids by name.
 * When that batch fails, the bare project row is removed again so a retry does not take the next key.
 */
export async function createImportedProject(
  db: D1Database,
  importer: AuthUser,
  header: RequestBody,
  links: UserLinks,
  users: BundleUser[]
): Promise<{ project: ImportedProjectRef; lists: ProjectLists }> {
  const projectKey = await uniqueProjectKey(db, header.project?.project_key);
  const p: RequestBody = header.project || {};
  const name = String(p.name || projectKey);
  const res = await db
    .prepare(
      `INSERT INTO projects (project_key, name, description, icon_color, theme, chart_enabled, subtasking_enabled, wiki_enabled, files_enabled, git_enabled, archived, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      projectKey,
      name,
      String(p.description || ''),
      /^#[0-9a-fA-F]{6}$/.test(String(p.icon_color)) ? p.icon_color : '#4655C4',
      isThemeId(p.theme) ? p.theme : DEFAULT_THEME,
      flag(p.chart_enabled),
      flag(p.subtasking_enabled),
      flag(p.wiki_enabled),
      flag(p.files_enabled),
      flag(p.git_enabled),
      truthy(p.archived) ? 1 : 0,
      importer.id
    )
    .run();
  const projectId = res.meta.last_row_id;

  // Everything after the project row is undone with it, building the statements included.
  let setup: { groups: ReturnType<typeof listStatements>; offsets: Record<ListGroup, number>; results: D1Result[] };
  try {
    const lists = listStatements(db, projectId, header, { defaults: true, orderFrom: { types: 0, statuses: 0 } });
    const statements = [
      db
        .prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned) VALUES (?, ?, ?, 0)')
        .bind(projectId, importer.id, 'admin'),
      ...memberStatements(db, projectId, importer, links, users),
    ];
    const offsets: Record<ListGroup, number> = { types: 0, statuses: 0, categories: 0, milestones: 0, customFields: 0 };
    for (const key of Object.keys(lists.groups) as ListGroup[]) {
      offsets[key] = statements.length;
      statements.push(...lists.groups[key]);
    }
    setup = { groups: lists, offsets, results: await db.batch(statements) };
  } catch (err) {
    await db.prepare('DELETE FROM projects WHERE id = ?').bind(projectId).run();
    throw err;
  }
  const { names } = setup.groups;
  const ids = (key: ListGroup) =>
    new Map(names[key].map((n, i): [string, number] => [n, setup.results[setup.offsets[key] + i].meta.last_row_id]));
  const types = ids('types');
  const statuses = ids('statuses');
  const categoryRefs = new Map<string, number>();
  names.categoryRefs.forEach((ref, i) => {
    if (ref !== null) categoryRefs.set(ref, setup.results[setup.offsets.categories + i].meta.last_row_id);
  });
  // An issue without a type or status takes the first of an object keyed by name, as the import always has: an
  // object lists integer-like names first, so a type named "2" comes before "A" whatever the order of the bundle.
  const first = (byName: Map<string, number>) => Object.values(Object.fromEntries(byName))[0] ?? null;
  return {
    project: { id: projectId, project_key: projectKey, name },
    lists: {
      types,
      statuses,
      categories: ids('categories'),
      categoryRefs,
      milestones: ids('milestones'),
      customFields: ids('customFields'),
      defaultTypeId: first(types),
      defaultStatusId: first(statuses),
    },
  };
}

/**
 * Makes each linked bundle user a member of the project, with the project role the bundle gives (admin, guest, else
 * member). A guest account becomes a member, as everywhere else.
 */
function memberStatements(
  db: D1Database,
  projectId: number,
  importer: AuthUser,
  links: UserLinks,
  users: BundleUser[]
): D1PreparedStatement[] {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned)
       SELECT ?, id, CASE WHEN role = 'guest' THEN 'member' ELSE ? END, 0 FROM users WHERE id = ?`
  );
  const out: D1PreparedStatement[] = [];
  for (const u of users) {
    const memberId = links.byRef.get(u.ref);
    if (memberId === undefined || memberId === importer.id) continue;
    out.push(stmt.bind(projectId, u.project_role === 'admin' || u.project_role === 'guest' ? u.project_role : 'member', memberId));
  }
  return out;
}

/** Who the people a bundle names are in Tasklog. */
export interface People {
  importerId: number;
  /** The user a ref is linked to: for assignees, watchers and checklist items. */
  linked(ref: unknown): number | undefined;
  /** The user a record says wrote it. Only a space admin's import may name someone other than the importer. */
  author(ref: unknown): number | undefined;
  /** Users by display name, for comments that name their author without a ref. */
  byName: Map<string, number>;
}

export function peopleOf(importer: AuthUser, byRef: Map<string, number>, byName = new Map<string, number>()): People {
  const linked = (ref: unknown) => (ref === null || ref === undefined ? undefined : byRef.get(String(ref)));
  return {
    importerId: importer.id,
    linked,
    author(ref) {
      const id = linked(ref);
      return importer.role === 'admin' || id === importer.id ? id : undefined;
    },
    byName,
  };
}

/** An issue of a bundle with the number it is imported under. */
export interface KeyedIssue {
  item: RequestBody;
  keyId: number;
  issueKey: string;
}

export interface CommentRow {
  /** The key id of the issue. */
  k: number;
  c: string;
  l: string;
  a: number;
  /** The bundle's `created_at` as it is, else the time of the import. */
  at: unknown;
}

export interface IssueRows {
  issues: Record<string, unknown>[];
  assignees: { k: number; u: number }[];
  categories: { k: number; c: number }[];
  watchers: { k: number; u: number }[];
  checklists: { k: number; p: number; t: string }[];
  items: Record<string, unknown>[];
}

/** The rows of the issues themselves and of what hangs off them, comments aside. */
export function buildIssueRows(keyed: readonly KeyedIssue[], lists: ProjectLists, people: People, now: string): IssueRows {
  const rows: IssueRows = { issues: [], assignees: [], categories: [], watchers: [], checklists: [], items: [] };
  const hasCustomFields = lists.customFields.size > 0;
  const customFieldValues = (raw: unknown): string => {
    if (!hasCustomFields || !raw || typeof raw !== 'object') return '{}';
    const mapped: Record<string, unknown> = {};
    let count = 0;
    for (const [name, value] of Object.entries(raw)) {
      const id = lists.customFields.get(name);
      if (id !== undefined) {
        mapped[String(id)] = value;
        count++;
      }
    }
    return count === 0 ? '{}' : JSON.stringify(mapped);
  };
  const pushUnique = (target: number[], id: number | undefined) => {
    if (id !== undefined && !target.includes(id)) target.push(id);
  };
  for (const { item, keyId: k, issueKey } of keyed) {
    // The single field leads: a bundle exported before the lists carried it can hold it with an empty list.
    const categoryIds: number[] = [];
    if (Array.isArray(item.category_refs) && lists.categoryRefs.size > 0) {
      for (const ref of item.category_refs) pushUnique(categoryIds, lists.categoryRefs.get(String(ref)));
    } else {
      if (item.category_name) pushUnique(categoryIds, lists.categories.get(String(item.category_name)));
      if (Array.isArray(item.category_names)) {
        for (const n of item.category_names) {
          if (n) pushUnique(categoryIds, lists.categories.get(String(n)));
        }
      }
    }
    const assigneeIds: number[] = [];
    pushUnique(assigneeIds, people.linked(item.assignee_ref));
    if (Array.isArray(item.assignee_refs)) {
      for (const ref of item.assignee_refs) pushUnique(assigneeIds, people.linked(ref));
    }
    const creator = people.author(item.created_by_ref) ?? people.importerId;
    const startDate = String(item.start_date || '');
    const dueDate = String(item.due_date || '');
    rows.issues.push({
      k,
      ik: issueKey,
      t: (item.issue_type_name && lists.types.get(String(item.issue_type_name))) || lists.defaultTypeId,
      s: String(item.summary || '(件名なし)'),
      d: String(item.description || ''),
      st: (item.status_name && lists.statuses.get(String(item.status_name))) || lists.defaultStatusId,
      p: Number(item.priority_id) || 3,
      c: categoryIds[0] ?? null,
      m: (item.milestone_name && lists.milestones.get(String(item.milestone_name))) || null,
      a: assigneeIds[0] ?? null,
      sd: startDate,
      dd: dueDate,
      sh: importedTime(item.start_time, startDate),
      dh: importedTime(item.due_time, dueDate),
      eh: item.estimated_hours ?? null,
      ah: item.actual_hours ?? null,
      r: [0, 1, 2, 3, 4].includes(item.resolution_id) ? item.resolution_id : null,
      cf: customFieldValues(item.custom_fields),
      by: creator,
      ca: item.created_at || now,
      ua: item.updated_at ? String(item.updated_at) : now,
    });
    for (const u of assigneeIds) rows.assignees.push({ k, u });
    for (const c of categoryIds) rows.categories.push({ k, c });
    if (Array.isArray(item.watcher_refs) && item.watcher_refs.length > 0) {
      const watcherIds: number[] = [];
      for (const ref of item.watcher_refs) pushUnique(watcherIds, people.linked(ref));
      for (const u of watcherIds) rows.watchers.push({ k, u });
    }
    if (Array.isArray(item.checklists)) {
      for (let p = 0; p < item.checklists.length; p++) {
        const checklist = item.checklists[p] as RequestBody | null;
        if (!checklist || typeof checklist !== 'object') continue;
        rows.checklists.push({ k, p, t: text(checklist.title) });
        if (!Array.isArray(checklist.items)) continue;
        for (let position = 0; position < checklist.items.length; position++) {
          const it = checklist.items[position] as RequestBody | null;
          if (!it || typeof it !== 'object') continue;
          rows.items.push({
            k,
            cp: p,
            c: text(it.content),
            x: truthy(it.checked) ? 1 : 0,
            a: people.linked(it.assignee_ref) ?? null,
            sd: text(it.start_date),
            dd: text(it.due_date),
            sh: importedTime(it.start_time, it.start_date),
            dh: importedTime(it.due_time, it.due_date),
            p: position,
          });
        }
      }
    }
  }
  return rows;
}

/** Whether a comment carries a non-empty `author_ref` (which takes precedence over `author` name lookup). */
export function hasAuthorRef(cm: RequestBody): boolean {
  return cm.author_ref !== null && cm.author_ref !== undefined && String(cm.author_ref).trim() !== '';
}

/** A comment with an author ref is by that user or the importer; only one without a ref is matched by the author's name. */
function commentAuthor(cm: RequestBody, people: People): number {
  const id = hasAuthorRef(cm) ? people.author(cm.author_ref) : cm.author ? people.byName.get(String(cm.author)) : undefined;
  return id ?? people.importerId;
}

/** Appends the comments of `item` worth keeping onto `out`. */
export function appendCommentRows(out: CommentRow[], k: number, item: RequestBody, people: People, now: string): void {
  if (!Array.isArray(item.comments)) return;
  for (const cm of item.comments as (RequestBody | null)[]) {
    if (!cm || typeof cm !== 'object') continue;
    const changeLog = list(cm.change_log);
    if (!cm.content && changeLog.length === 0) continue;
    const at: unknown = cm.created_at || now;
    out.push({
      k,
      c: String(cm.content || ''),
      l: changeLog.length === 0 ? '[]' : JSON.stringify(changeLog),
      a: commentAuthor(cm, people),
      at,
    });
  }
}

/** The comments of `item` worth keeping: those with text or a change log, by the author the import may record. */
export function commentRows(k: number, item: RequestBody, people: People, now: string): CommentRow[] {
  const out: CommentRow[] = [];
  appendCommentRows(out, k, item, people, now);
  return out;
}

function VALUE(field: string): string {
  return `json_extract(j.value, '$.${field}')`;
}
// CROSS JOIN keeps the rows as the outer loop. Without it, the SQLite of D1 may scan the whole chunk once per issue of
// the project, which grows with the square of the issues. Because `json_each` walks a JSON array in index order and
// every join is a 1-to-1 lookup pinned behind it, rows emit in array order without an extra `ORDER BY j.key` temp B-tree.
const issueOfRow = (v: (field: string) => string) => `CROSS JOIN issues i ON i.project_id = ?1 AND i.key_id = ${v('k')}`;

const INSERT_ISSUES: RowSql = (v) => `INSERT INTO issues (
    project_id, key_id, issue_key, issue_type_id, summary, description,
    status_id, priority_id, category_id, milestone_id, assignee_id, start_date, due_date,
    estimated_hours, actual_hours, resolution_id, custom_fields_json, created_by, updated_by, created_at, updated_at, start_time, due_time
  )
  SELECT ?1, ${['k', 'ik', 't', 's', 'd', 'st', 'p', 'c', 'm', 'a', 'sd', 'dd', 'eh', 'ah', 'r', 'cf', 'by', 'by', 'ca', 'ua', 'sh', 'dh'].map(v).join(', ')}
  FROM json_each(?2) j`;

/** The text columns of an issue and of a comment that take the bundle's `created_at` as it is. */
const ISSUE_TEXT: ReadonlySet<string> = new Set(['ca']);
const COMMENT_TEXT: ReadonlySet<string> = new Set(['at']);

/** The statements that write `rows`: the issues first, then what hangs off them, found by the issue's key id. */
export function issueRowStatements(db: D1Database, projectId: number, rows: IssueRows, now: string): D1PreparedStatement[] {
  return [
    ...rowStatements(db, INSERT_ISSUES, projectId, rows.issues, [], ISSUE_TEXT),
    ...rowStatements(
      db,
      (v) => `INSERT OR IGNORE INTO issue_assignees (issue_id, user_id, role, created_at)
       SELECT i.id, ${v('u')}, 'assignee', ?3 FROM json_each(?2) j ${issueOfRow(v)}`,
      projectId,
      rows.assignees,
      [now]
    ),
    ...rowStatements(
      db,
      (v) => `INSERT OR IGNORE INTO issue_categories (issue_id, category_id) SELECT i.id, ${v('c')} FROM json_each(?2) j ${issueOfRow(v)}`,
      projectId,
      rows.categories
    ),
    ...rowStatements(
      db,
      (v) =>
        `INSERT OR IGNORE INTO issue_watchers (issue_id, user_id, created_at) SELECT i.id, ${v('u')}, ?3 FROM json_each(?2) j ${issueOfRow(v)}`,
      projectId,
      rows.watchers,
      [now]
    ),
    ...rowStatements(
      db,
      (v) => `INSERT INTO issue_checklists (issue_id, title, position, created_at)
       SELECT i.id, ${v('t')}, ${v('p')}, ?3 FROM json_each(?2) j ${issueOfRow(v)}`,
      projectId,
      rows.checklists,
      [now]
    ),
    ...rowStatements(
      db,
      (
        v
      ) => `INSERT INTO issue_checklist_items (checklist_id, content, checked, assignee_id, start_date, due_date, start_time, due_time, position, created_at, updated_at)
       SELECT cl.id, ${['c', 'x', 'a', 'sd', 'dd', 'sh', 'dh', 'p'].map(v).join(', ')}, ?3, ?3
       FROM json_each(?2) j ${issueOfRow(v)}
       CROSS JOIN issue_checklists cl ON cl.issue_id = i.id AND cl.position = ${v('cp')}`,
      projectId,
      rows.items,
      [now]
    ),
  ];
}

/** Writes comments of issues found by key id in a few statements, for imports that keep no record of each comment. */
export function commentRowStatements(db: D1Database, projectId: number, comments: readonly CommentRow[]): D1PreparedStatement[] {
  return rowStatements(
    db,
    (v) => `INSERT INTO issue_comments (issue_id, content, change_log_json, created_by, created_at, updated_at)
     SELECT i.id, ${['c', 'l', 'a', 'at', 'at'].map(v).join(', ')} FROM json_each(?2) j ${issueOfRow(v)}`,
    projectId,
    comments,
    [],
    COMMENT_TEXT
  );
}

/** Sets parents, child key id to parent key id, within the project. */
export function parentStatements(db: D1Database, projectId: number, links: readonly { c: number; p: number }[]): D1PreparedStatement[] {
  if (links.length === 0) return [];
  // One statement per link: an UPDATE cannot keep JSON rows as its outer loop, so a chunked one reads the chunk per issue.
  const stmt = db.prepare(
    `UPDATE issues SET parent_issue_id = (SELECT p.id FROM issues p WHERE p.project_id = ?1 AND p.key_id = ?3)
     WHERE project_id = ?1 AND key_id = ?2`
  );
  return links.map(({ c, p }) => stmt.bind(projectId, c, p));
}

/** Relates issues by key id within the project. */
export function relationStatements(db: D1Database, projectId: number, pairs: readonly { a: number; b: number }[]): D1PreparedStatement[] {
  return rowStatements(
    db,
    (v) => `INSERT OR IGNORE INTO issue_relations (issue_id, related_issue_id)
     SELECT a.id, b.id FROM json_each(?2) j
     CROSS JOIN issues a ON a.project_id = ?1 AND a.key_id = ${v('a')}
     CROSS JOIN issues b ON b.project_id = ?1 AND b.key_id = ${v('b')}
     WHERE a.id <> b.id`,
    projectId,
    pairs
  );
}
