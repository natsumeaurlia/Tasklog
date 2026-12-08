import { DEFAULT_ISSUE_TYPES, DEFAULT_STATUSES } from './db.ts';
import { isValidHexColor, sanitizeProjectKey } from './http.ts';
import type { BundleUser, UserLinks } from './import-export.ts';
import { DEFAULT_THEME } from './themes.ts';
import { importedTime } from './time-of-day.ts';
import type { AuthUser, RequestBody } from './types.ts';

/**
 * The parts of an import both import paths share: creating the project from a bundle's header, and turning bundle
 * issues into rows that a handful of `INSERT ... SELECT ... FROM json_each(?)` statements write, one per table.
 * The bundle is untrusted input; every field is read defensively.
 */

/** A bound value stays under this many bytes; D1 refuses one over 2MB. */
const MAX_JSON_BYTES = 900_000;

const utf8Encoder = new TextEncoder();
export const utf8Length = (text: string) => utf8Encoder.encode(text).byteLength;

/** `rows` as JSON arrays of at most `MAX_JSON_BYTES` each. */
export function jsonChunks(rows: readonly unknown[]): string[] {
  const out: string[] = [];
  let part: string[] = [];
  let size = 2;
  for (const row of rows) {
    const text = JSON.stringify(row);
    const bytes = utf8Length(text) + 1;
    if (part.length > 0 && size + bytes > MAX_JSON_BYTES) {
      out.push(`[${part.join(',')}]`);
      part = [];
      size = 2;
    }
    part.push(text);
    size += bytes;
  }
  if (part.length > 0) out.push(`[${part.join(',')}]`);
  return out;
}

/**
 * The rows bound as `?2`, as a table. With `open`, a SQL condition, the table is empty unless it holds when the
 * statement runs, so a write that comes after its import closed writes nothing.
 */
export const rowsOf = (open?: string) => (open ? `json_each(CASE WHEN ${open} THEN ?2 ELSE '[]' END)` : 'json_each(?2)');

/** One statement per JSON chunk of `rows`, bound as `?1` = project id, `?2` = the rows, then `extra`. */
function rowStatements(
  db: D1Database,
  sql: string,
  projectId: number,
  rows: readonly unknown[],
  ...extra: unknown[]
): D1PreparedStatement[] {
  return jsonChunks(rows).map((json) => db.prepare(sql).bind(projectId, json, ...extra));
}

export const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

/** The longest source key an import keeps. Keys are kept whole, so two keys that differ only at the end stay apart. */
export const MAX_SOURCE_KEY_CHARS = 2000;
/** A source key as an import looks it up and stores it: the text of a string or number, trimmed. */
export const sourceKeyOf = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const truthy = (value: unknown) => value === true || value === 1 || value === '1' || value === 'true';
const unique = <T>(items: T[]): T[] => [...new Set(items)];

/** The ids of a project's lists by name, as bundle issues name them. */
export interface ProjectLists {
  types: Map<string, number>;
  statuses: Map<string, number>;
  categories: Map<string, number>;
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
export function freeProjectKey(requested: unknown, taken: ReadonlySet<string>): string {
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

const LIST_KEYS = ['issueTypes', 'statuses', 'categories', 'milestones', 'customFields'] as const;
type ListGroup = 'types' | 'statuses' | 'categories' | 'milestones' | 'customFields';

/**
 * Why a bundle header's lists cannot be imported, or null: each list that is there is an array of objects, and an
 * issue type or status has a name. Checked before anything is written.
 */
export function headerListsError(header: RequestBody): string | null {
  for (const key of LIST_KEYS) {
    const items: unknown = header[key];
    if (items === undefined || items === null) continue;
    if (!Array.isArray(items)) return `${key} は配列で指定してください`;
    for (const item of items as unknown[]) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return `${key} の要素はオブジェクトで指定してください`;
      const name: unknown = (item as RequestBody).name;
      if (
        (key === 'issueTypes' || key === 'statuses') &&
        ((typeof name !== 'string' && typeof name !== 'number') || String(name).trim() === '')
      ) {
        return `${key} の要素には name を指定してください`;
      }
    }
  }
  return null;
}

/**
 * The statements that add a bundle header's issue types, statuses, categories, milestones and custom fields. With
 * `onlyMissing`, each adds its row only while the project has none of that name, so two requests adding the same
 * list at once add it once.
 */
function listStatements(
  db: D1Database,
  projectId: number,
  header: RequestBody,
  { defaults, orderFrom, onlyMissing = false }: { defaults: boolean; orderFrom: { types: number; statuses: number }; onlyMissing?: boolean }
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
    const missing = onlyMissing ? ` WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE project_id = ? AND name = ?)` : '';
    return db
      .prepare(`INSERT INTO ${table} (${cols.join(', ')}) SELECT ${cols.map(() => '?').join(', ')}${missing}`)
      .bind(...cols.map((col) => row[col]), ...(onlyMissing ? [projectId, row.name] : []));
  };
  const groups = {
    types: types.map((t, i) =>
      insert('issue_types', {
        project_id: projectId,
        name: String(t.name),
        color: isValidHexColor(t.color) ? t.color : '#1C7ED6',
        display_order: orderFrom.types + i + 1,
      })
    ),
    statuses: statuses.map((st, i) =>
      insert('statuses', {
        project_id: projectId,
        name: String(st.name),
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
        name: String(c.name),
        color: isValidHexColor(c.color) ? c.color : '',
        display_order: Number.isInteger(c.display_order) && c.display_order > 0 ? c.display_order : 0,
      })
    ),
    milestones: milestones.map((m) =>
      insert('milestones', {
        project_id: projectId,
        name: String(m.name),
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
    milestones: milestones.map((m) => String(m.name)),
    customFields: customFields.map((f) => String(f.name)),
  };
  return { groups, names };
}

/**
 * Creates the project a bundle header describes, with its members, lists and settings, and returns their ids by name.
 * `finalize` adds statements to the same batch, which the import API uses to record the import. When that batch fails,
 * the bare project row is removed again so a retry does not take the next key.
 */
export async function createImportedProject(
  db: D1Database,
  importer: AuthUser,
  header: RequestBody,
  links: UserLinks,
  users: BundleUser[],
  finalize: (projectId: number) => D1PreparedStatement[] = () => []
): Promise<{ project: ImportedProjectRef; lists: ProjectLists; finalizeResults: D1Result[] }> {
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
      typeof p.theme === 'string' && p.theme ? p.theme : DEFAULT_THEME,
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
  let setup: { groups: ReturnType<typeof listStatements>; offsets: Record<ListGroup, number>; finalizeStart: number; results: D1Result[] };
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
    const finalizeStart = statements.length;
    statements.push(...finalize(projectId));
    setup = { groups: lists, offsets, finalizeStart, results: await db.batch(statements) };
  } catch (err) {
    await db.prepare('DELETE FROM projects WHERE id = ?').bind(projectId).run();
    throw err;
  }
  const { names } = setup.groups;
  const ids = (key: ListGroup) =>
    new Map(names[key].map((n, i): [string, number] => [n, setup.results[setup.offsets[key] + i].meta.last_row_id]));
  const types = ids('types');
  const statuses = ids('statuses');
  return {
    project: { id: projectId, project_key: projectKey, name },
    lists: {
      types,
      statuses,
      categories: ids('categories'),
      milestones: ids('milestones'),
      customFields: ids('customFields'),
      defaultTypeId: [...types.values()][0] ?? null,
      defaultStatusId: [...statuses.values()][0] ?? null,
    },
    finalizeResults: setup.results.slice(setup.finalizeStart),
  };
}

/** Makes each linked bundle user a member of the project, an admin when the bundle says so, a guest account a member. */
export function memberStatements(
  db: D1Database,
  projectId: number,
  importer: AuthUser,
  links: UserLinks,
  users: BundleUser[]
): D1PreparedStatement[] {
  return users.flatMap((u) => {
    const memberId = links.byRef.get(u.ref);
    if (memberId === undefined || memberId === importer.id) return [];
    return [
      db
        .prepare(
          `INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned)
             SELECT ?, id, CASE WHEN role = 'guest' THEN 'member' ELSE ? END, 0 FROM users WHERE id = ?`
        )
        .bind(projectId, u.project_role === 'admin' ? 'admin' : 'member', memberId),
    ];
  });
}

/** Reads the ids of a project's lists by name; the first type and status are the defaults, as on creation. */
export async function readProjectLists(db: D1Database, projectId: number): Promise<ProjectLists> {
  const [types, statuses, categories, milestones, customFields] = await db.batch(projectListStatements(db, projectId));
  return projectListsFrom([types, statuses, categories, milestones, customFields]);
}

export function projectListStatements(db: D1Database, projectId: number): D1PreparedStatement[] {
  return [
    db.prepare('SELECT id, name FROM issue_types WHERE project_id = ? ORDER BY display_order, id').bind(projectId),
    db.prepare('SELECT id, name FROM statuses WHERE project_id = ? ORDER BY display_order, id').bind(projectId),
    db.prepare('SELECT id, name FROM categories WHERE project_id = ? ORDER BY id').bind(projectId),
    db.prepare('SELECT id, name FROM milestones WHERE project_id = ? ORDER BY id').bind(projectId),
    db.prepare('SELECT id, name FROM custom_fields WHERE project_id = ? ORDER BY id').bind(projectId),
  ];
}

export function projectListsFrom(results: D1Result[]): ProjectLists {
  const byName = (r: D1Result) => new Map((r.results as { id: number; name: string }[]).map((row): [string, number] => [row.name, row.id]));
  const [types, statuses, categories, milestones, customFields] = results;
  const firstId = (r: D1Result) => (r.results[0] as { id: number } | undefined)?.id ?? null;
  return {
    types: byName(types),
    statuses: byName(statuses),
    categories: byName(categories),
    milestones: byName(milestones),
    customFields: byName(customFields),
    defaultTypeId: firstId(types),
    defaultStatusId: firstId(statuses),
  };
}

/**
 * Statements that add the lists of a bundle header that the project lacks by name, after the ones it has.
 * Returning the statements lets the caller write them in one batch alongside member and source updates.
 */
export async function missingListStatements(db: D1Database, projectId: number, header: RequestBody): Promise<D1PreparedStatement[]> {
  const [types, statuses, categories, milestones, customFields, order] = await db.batch([
    ...projectListStatements(db, projectId),
    db
      .prepare(
        `SELECT (SELECT COALESCE(MAX(display_order), 0) FROM issue_types WHERE project_id = ?1) AS types,
                (SELECT COALESCE(MAX(display_order), 0) FROM statuses WHERE project_id = ?1) AS statuses`
      )
      .bind(projectId),
  ]);
  const have = (r: D1Result) => new Set((r.results as { name: string }[]).map((row) => row.name));
  const missing = (items: unknown, names: Set<string>) =>
    (list(items) as (RequestBody | null)[]).filter((x): x is RequestBody => Boolean(x?.name) && !names.has(String(x!.name)));
  const partial: RequestBody = {
    issueTypes: missing(header.issueTypes, have(types)),
    statuses: missing(header.statuses, have(statuses)),
    categories: missing(header.categories, have(categories)),
    milestones: missing(header.milestones, have(milestones)),
    customFields: missing(header.customFields, have(customFields)),
  };
  const from = order.results[0] as { types: number; statuses: number };
  const { groups } = listStatements(db, projectId, partial, { defaults: false, orderFrom: from, onlyMissing: true });
  return Object.values(groups).flat();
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
  at: string;
  /** The comment's key at its source, when it has one. */
  sk: string | null;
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
  const customFieldValues = (raw: unknown) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries(raw && typeof raw === 'object' ? raw : {})
          .filter(([name]) => lists.customFields.has(name))
          .map(([name, value]) => [String(lists.customFields.get(name)), value])
      )
    );
  for (const { item, keyId: k, issueKey } of keyed) {
    // The single field leads: a bundle exported before the lists carried it can hold it with an empty list.
    const categoryNames = [item.category_name, ...list(item.category_names)];
    const categoryIds = unique(categoryNames.flatMap((n) => (n ? (lists.categories.get(String(n)) ?? []) : [])));
    const assigneeRefs = [item.assignee_ref, ...list(item.assignee_refs)];
    const assigneeIds = unique(assigneeRefs.flatMap((ref) => people.linked(ref) ?? []));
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
      ca: item.created_at ? String(item.created_at) : now,
      ua: item.updated_at ? String(item.updated_at) : now,
    });
    for (const u of assigneeIds) rows.assignees.push({ k, u });
    for (const c of categoryIds) rows.categories.push({ k, c });
    for (const u of unique(list(item.watcher_refs).flatMap((ref) => people.linked(ref) ?? []))) rows.watchers.push({ k, u });
    (list(item.checklists) as (RequestBody | null)[]).forEach((checklist, p) => {
      if (!checklist || typeof checklist !== 'object') return;
      rows.checklists.push({ k, p, t: text(checklist.title) });
      (list(checklist.items) as (RequestBody | null)[]).forEach((it, position) => {
        if (!it || typeof it !== 'object') return;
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
      });
    });
  }
  return rows;
}

/** The comments of `item` worth keeping: those with text or a change log, by the author the import may record. */
export function commentRows(k: number, item: RequestBody, people: People, now: string): CommentRow[] {
  return (list(item.comments) as (RequestBody | null)[]).flatMap((cm) => {
    if (!cm || typeof cm !== 'object') return [];
    const changeLog = list(cm.change_log);
    if (!cm.content && changeLog.length === 0) return [];
    const at = cm.created_at ? String(cm.created_at) : now;
    return [
      {
        k,
        c: String(cm.content || ''),
        l: JSON.stringify(changeLog),
        a: people.author(cm.author_ref) ?? (cm.author ? people.byName.get(String(cm.author)) : undefined) ?? people.importerId,
        at,
        sk: sourceKeyOf(cm.source_key) || null,
      },
    ];
  });
}

const VALUE = (field: string) => `json_extract(j.value, '$.${field}')`;
const ISSUE_OF_ROW = `JOIN issues i ON i.project_id = ?1 AND i.key_id = ${VALUE('k')}`;

const insertIssues = (rows: string) => `INSERT INTO issues (
    project_id, key_id, issue_key, issue_type_id, summary, description,
    status_id, priority_id, category_id, milestone_id, assignee_id, start_date, due_date,
    estimated_hours, actual_hours, resolution_id, custom_fields_json, created_by, updated_by, created_at, updated_at, start_time, due_time
  )
  SELECT ?1, ${['k', 'ik', 't', 's', 'd', 'st', 'p', 'c', 'm', 'a', 'sd', 'dd', 'eh', 'ah', 'r', 'cf', 'by', 'by', 'ca', 'ua', 'sh', 'dh'].map(VALUE).join(', ')}
  FROM ${rows} j ORDER BY j.key`;

/**
 * The statements that write `rows`: the issues first, then what hangs off them, found by the issue's key id. With
 * `open`, they write only while it holds (see `rowsOf`).
 */
export function issueRowStatements(db: D1Database, projectId: number, rows: IssueRows, now: string, open?: string): D1PreparedStatement[] {
  const from = rowsOf(open);
  return [
    ...rowStatements(db, insertIssues(from), projectId, rows.issues),
    ...rowStatements(
      db,
      `INSERT OR IGNORE INTO issue_assignees (issue_id, user_id, role, created_at)
       SELECT i.id, ${VALUE('u')}, 'assignee', ?3 FROM ${from} j ${ISSUE_OF_ROW} ORDER BY j.key`,
      projectId,
      rows.assignees,
      now
    ),
    ...rowStatements(
      db,
      `INSERT OR IGNORE INTO issue_categories (issue_id, category_id) SELECT i.id, ${VALUE('c')} FROM ${from} j ${ISSUE_OF_ROW}`,
      projectId,
      rows.categories
    ),
    ...rowStatements(
      db,
      `INSERT OR IGNORE INTO issue_watchers (issue_id, user_id, created_at) SELECT i.id, ${VALUE('u')}, ?3 FROM ${from} j ${ISSUE_OF_ROW}`,
      projectId,
      rows.watchers,
      now
    ),
    ...rowStatements(
      db,
      `INSERT INTO issue_checklists (issue_id, title, position, created_at)
       SELECT i.id, ${VALUE('t')}, ${VALUE('p')}, ?3 FROM ${from} j ${ISSUE_OF_ROW} ORDER BY j.key`,
      projectId,
      rows.checklists,
      now
    ),
    ...rowStatements(
      db,
      `INSERT INTO issue_checklist_items (checklist_id, content, checked, assignee_id, start_date, due_date, start_time, due_time, position, created_at, updated_at)
       SELECT cl.id, ${['c', 'x', 'a', 'sd', 'dd', 'sh', 'dh', 'p'].map(VALUE).join(', ')}, ?3, ?3
       FROM ${from} j ${ISSUE_OF_ROW}
       JOIN issue_checklists cl ON cl.issue_id = i.id AND cl.position = ${VALUE('cp')}
       ORDER BY j.key`,
      projectId,
      rows.items,
      now
    ),
  ];
}

/** Records the source key of each issue written by key id, so a later request knows it is imported. */
export function issueRefStatements(
  db: D1Database,
  projectId: number,
  refs: readonly { k: number; sk: string }[],
  open?: string
): D1PreparedStatement[] {
  return rowStatements(
    db,
    `INSERT INTO import_refs (project_id, kind, source_key, target_id)
     SELECT ?1, 'issue', ${VALUE('sk')}, i.id FROM ${rowsOf(open)} j ${ISSUE_OF_ROW}`,
    projectId,
    refs
  );
}

/** Writes comments of issues found by key id in a few statements, for imports that keep no record of each comment. */
export function commentRowStatements(db: D1Database, projectId: number, comments: readonly CommentRow[]): D1PreparedStatement[] {
  return rowStatements(
    db,
    `INSERT INTO issue_comments (issue_id, content, change_log_json, created_by, created_at, updated_at)
     SELECT i.id, ${['c', 'l', 'a', 'at', 'at'].map(VALUE).join(', ')} FROM json_each(?2) j ${ISSUE_OF_ROW} ORDER BY j.key`,
    projectId,
    comments
  );
}

/** Sets parents, child key id to parent key id, within the project. */
export function parentStatements(db: D1Database, projectId: number, links: readonly { c: number; p: number }[]): D1PreparedStatement[] {
  return rowStatements(
    db,
    `UPDATE issues SET parent_issue_id = (
       SELECT p.id FROM json_each(?2) j JOIN issues p ON p.project_id = ?1 AND p.key_id = ${VALUE('p')}
       WHERE ${VALUE('c')} = issues.key_id
     )
     WHERE project_id = ?1 AND key_id IN (SELECT ${VALUE('c')} FROM json_each(?2) j)`,
    projectId,
    links
  );
}

/** Relates issues by key id within the project. */
export function relationStatements(db: D1Database, projectId: number, pairs: readonly { a: number; b: number }[]): D1PreparedStatement[] {
  return rowStatements(
    db,
    `INSERT OR IGNORE INTO issue_relations (issue_id, related_issue_id)
     SELECT a.id, b.id FROM json_each(?2) j
     JOIN issues a ON a.project_id = ?1 AND a.key_id = ${VALUE('a')}
     JOIN issues b ON b.project_id = ?1 AND b.key_id = ${VALUE('b')}
     WHERE a.id <> b.id`,
    projectId,
    pairs
  );
}
