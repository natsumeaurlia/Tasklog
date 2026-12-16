import type { DatabaseSync } from 'node:sqlite';

/**
 * Jooto documents export.sqlite and the exported entities, but does not give a SQL schema.
 * Construct a read plan from the columns present, using the field names in the public v1 definitions.
 * Required tables and relationships are checked together before any project is sent.
 */
export interface SqliteProfile {
  id: string;
  /** Table name to the columns the queries read. */
  requires: Readonly<Record<string, readonly string[]>>;
  queries: {
    /** `id`, `name`: one row. */
    organization: string;
    /** `id`, `name`, `display_name`, `email`, `org_role`. */
    users: string;
    /** `id`, `title`, `description`, `archived`. */
    boards: string;
    /** (board id) `user_id`, `role`. */
    boardMembers: string;
    /** (board id) `id`, `name`, `position`, `color`, `auto_status`, `archived`. */
    lists: string;
    /** (board id) `id`, `name`, `color`, `position`. */
    labels: string;
    /**
     * (board id, last task id read, page size) `id`, `number`, `list_id`, `title`, `description`, `status`, `start`,
     * `deadline`, `effort`, `actual`, `archived`, `creator_id`, `created_at`, `updated_at`, in id order.
     */
    tasks: string;
    /** (board id) `task_id`, `label_id`. */
    taskLabels: string;
    /** (board id) `task_id`, `user_id`. */
    taskAssignees: string;
    /** (board id) `task_id`, `user_id`; null when the export has no followers. */
    taskFollowers: string | null;
    /** (board id) `id`, `task_id`, `title`. */
    checklists: string;
    /** (board id) `id`, `checklist_id`, `content`, `checked`, `start`, `deadline`. */
    items: string;
    /** (board id) `item_id`, `user_id`. */
    itemAssignees: string;
    /** (board id) `id`, `task_id`, `author_id`, `author_name`, `body`, `created_at`. */
    comments: string;
    /** (board id) `id`, `task_id`, `comment_id`, `owner_id`, `file_name`, `content_type`, `size`, `uploaded_at`. */
    attachments: string;
    /** (board id) `task_id`, `created_at`, `creator_id`, `updated_at` from the activity log, for tasks that lack them. */
    taskTimes: string | null;
  };
  /** Whether a start or deadline value has a time of day (stored in UTC) rather than being a date alone. */
  isTimed(value: string): boolean;
  /** Where an attachment's file may be, relative to the attachment folder, most likely first. */
  attachmentPaths(attachment: { id: string; file_name: string }): string[];
}

/** A relationship can be a table of IDs or a JSON column with the API field of the same meaning. */
export function profileFor(schema: Schema): SqliteProfile {
  const has = (table: string, field: string) => schema.get(table)?.some((c) => c.name === field) ?? false;
  const taskUsers = has('tasks', 'assigned_user_ids') && !schema.has('task_assignees');
  const itemUsers = has('items', 'assigned_user_ids') && !schema.has('item_assignees');
  const categories = has('tasks', 'categories') && !schema.has('task_categories');
  const sender = has('comments', 'sender') && !has('comments', 'sender_id');
  const senderId = sender ? "json_extract(cm.sender, '$.id')" : 'cm.sender_id';
  const activities = schema.has('activities');
  const taskField = (name: 'created_at' | 'updated_at' | 'creator_id') => (has('tasks', name) ? name : `NULL AS ${name}`);
  return {
    id: taskUsers || itemUsers || categories || sender ? 'sqlite-json-fields' : 'sqlite-relations',
    requires: {
      organizations: ['id', 'name'],
      users: ['id', 'name', 'display_name', 'email', 'role'],
      boards: ['id', 'title', 'description', 'archived'],
      board_users: ['board_id', 'user_id', 'role'],
      lists: ['id', 'board_id', 'name', 'order', 'color', 'archived', 'auto_task_status'],
      categories: ['id', 'board_id', 'name', 'color'],
      tasks: [
        'id',
        'board_id',
        'list_id',
        'task_number',
        'name',
        'description',
        'status',
        'start_date_time',
        'deadline_date_time',
        'effort',
        'actual',
        'archived',
        ...(!activities ? ['creator_id', 'created_at', 'updated_at'] : []),
        ...(taskUsers ? ['assigned_user_ids'] : []),
        ...(categories ? ['categories'] : []),
      ],
      ...(!taskUsers ? { task_assignees: ['task_id', 'user_id'] } : {}),
      ...(!categories ? { task_categories: ['task_id', 'category_id'] } : {}),
      checklists: ['id', 'task_id', 'title'],
      items: [
        'id',
        'checklist_id',
        'content',
        'checked',
        'start_date_time',
        'deadline_date_time',
        ...(itemUsers ? ['assigned_user_ids'] : []),
      ],
      ...(!itemUsers ? { item_assignees: ['item_id', 'user_id'] } : {}),
      comments: ['id', 'task_id', sender ? 'sender' : 'sender_id', 'content', 'created_at'],
      attachments: ['id', 'board_id', 'task_id', 'comment_id', 'owner_id', 'name', 'content_type', 'size', 'uploaded_at'],
      ...(activities ? { activities: ['id', 'board_id', 'task_id', 'sender_id', 'created_at'] } : {}),
    },
    queries: {
      organization: 'SELECT id, name FROM organizations ORDER BY id LIMIT 1',
      users: 'SELECT id, name, display_name, email, role AS org_role FROM users ORDER BY id',
      boards: 'SELECT id, title, description, archived FROM boards ORDER BY id',
      boardMembers: 'SELECT user_id, role FROM board_users WHERE board_id = ? ORDER BY user_id',
      lists:
        'SELECT id, name, "order" AS position, color, auto_task_status AS auto_status, archived FROM lists WHERE board_id = ? ORDER BY "order", id',
      labels: 'SELECT id, name, color, id AS position FROM categories WHERE board_id = ? ORDER BY id',
      tasks: `SELECT id, task_number AS number, list_id, name AS title, description, status,
              start_date_time AS start, deadline_date_time AS deadline, effort, actual, archived,
              ${taskField('creator_id')}, ${taskField('created_at')}, ${taskField('updated_at')}
              FROM tasks WHERE board_id = ? AND id > ? ORDER BY id LIMIT ?`,
      taskLabels: categories
        ? `SELECT t.id AS task_id, json_extract(c.value,'$.id') AS label_id
        FROM tasks t, json_each(t.categories) c WHERE t.board_id = ? ORDER BY t.id, c.key`
        : `SELECT tc.task_id, tc.category_id AS label_id FROM task_categories tc
                   JOIN tasks t ON t.id = tc.task_id WHERE t.board_id = ? ORDER BY tc.task_id, tc.category_id`,
      taskAssignees: taskUsers
        ? `SELECT t.id AS task_id, u.value AS user_id FROM tasks t, json_each(t.assigned_user_ids) u
         WHERE t.board_id = ? ORDER BY t.id, u.key`
        : `SELECT ta.task_id, ta.user_id FROM task_assignees ta
                      JOIN tasks t ON t.id = ta.task_id WHERE t.board_id = ? ORDER BY ta.task_id, ta.user_id`,
      taskFollowers: null,
      checklists: `SELECT c.id, c.task_id, c.title FROM checklists c
                   JOIN tasks t ON t.id = c.task_id WHERE t.board_id = ? ORDER BY c.id`,
      items: `SELECT i.id, i.checklist_id, i.content, i.checked, i.start_date_time AS start, i.deadline_date_time AS deadline
              FROM items i JOIN checklists c ON c.id = i.checklist_id JOIN tasks t ON t.id = c.task_id
              WHERE t.board_id = ? ORDER BY i.id`,
      itemAssignees: itemUsers
        ? `SELECT i.id AS item_id, u.value AS user_id FROM items i
         JOIN checklists c ON c.id = i.checklist_id JOIN tasks t ON t.id = c.task_id, json_each(i.assigned_user_ids) u
         WHERE t.board_id = ? ORDER BY i.id, u.key`
        : `SELECT ia.item_id, ia.user_id FROM item_assignees ia
                      JOIN items i ON i.id = ia.item_id JOIN checklists c ON c.id = i.checklist_id JOIN tasks t ON t.id = c.task_id
                      WHERE t.board_id = ? ORDER BY ia.item_id, ia.user_id`,
      comments: `SELECT cm.id, cm.task_id, ${senderId} AS author_id, COALESCE(NULLIF(u.display_name, ''), u.name) AS author_name,
                 cm.content AS body, cm.created_at
                 FROM comments cm JOIN tasks t ON t.id = cm.task_id LEFT JOIN users u ON u.id = ${senderId}
                 WHERE t.board_id = ? ORDER BY cm.created_at, cm.id`,
      attachments: `SELECT id, task_id, comment_id, owner_id, name AS file_name, content_type, size, uploaded_at
                    FROM attachments WHERE board_id = ? ORDER BY id`,
      // The times come from the project's activities; the creator is the first sender among every activity of the task,
      // on whatever project it was. Each is one pass with window functions, as activities may have no index on task_id.
      taskTimes: !activities
        ? null
        : `WITH project_times AS (
             SELECT task_id, MIN(created_at) AS created_at, MAX(created_at) AS updated_at
               FROM activities WHERE board_id = ? AND task_id IS NOT NULL GROUP BY task_id
           ), senders AS (
             SELECT task_id, sender_id AS creator_id,
                    ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY created_at, id) AS rn
               FROM activities WHERE task_id IN (SELECT task_id FROM project_times)
           )
           SELECT t.task_id, t.created_at, t.updated_at, c.creator_id
             FROM project_times t LEFT JOIN senders c ON c.task_id = t.task_id AND c.rn = 1`,
    },
    isTimed: (value) => /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(value),
    attachmentPaths: ({ id, file_name }) => [`${id}/${file_name}`, `${id}_${file_name}`, file_name],
  };
}

/** The tables of a database, each with its columns and their declared types. */
export type Schema = Map<string, { name: string; type: string }[]>;

/** What a profile lacks of a schema: whole tables, and columns of the tables that are there. */
export function missingFor(profile: SqliteProfile, schema: Schema): { tables: string[]; columns: Record<string, string[]> } {
  const tables: string[] = [];
  const columns: Record<string, string[]> = {};
  for (const [table, needed] of Object.entries(profile.requires)) {
    const present = schema.get(table);
    if (!present) {
      tables.push(table);
      continue;
    }
    const names = new Set(present.map((column) => column.name));
    const lacking = needed.filter((column) => !names.has(column));
    if (lacking.length > 0) columns[table] = lacking;
  }
  return { tables, columns };
}

/** A plan is usable only if all of the columns its queries need are present. */
export function matchProfile(schema: Schema): SqliteProfile | null {
  const profile = profileFor(schema);
  const missing = missingFor(profile, schema);
  return missing.tables.length === 0 && Object.keys(missing.columns).length === 0 ? profile : null;
}

export const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The tables and views of a database with their columns. */
export function readSchema(db: DatabaseSync): Schema {
  const schema: Schema = new Map();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all();
  for (const { name } of tables) {
    if (typeof name !== 'string') throw new Error('テーブル名を取得できません');
    const columns = db.prepare(`PRAGMA table_info(${quoteName(name)})`).all();
    schema.set(
      name,
      columns.map((column) => {
        if (typeof column.name !== 'string' || typeof column.type !== 'string') throw new Error(`カラム情報を取得できません: ${name}`);
        return { name: column.name, type: column.type };
      })
    );
  }
  return schema;
}

/** Why no profile fits the database, with the tables and columns it has, for the report a person sends back. */
export function mismatchMessage(schema: Schema, input: string): string {
  const lines = ['export.sqlite の形が、この CLI の知っているどの形とも合いません。何も取り込んでいません。'];
  const profile = profileFor(schema);
  const missing = missingFor(profile, schema);
  lines.push(`プロファイル ${profile.id} に足りないもの:`);
  if (missing.tables.length > 0) lines.push(`  テーブル: ${missing.tables.join(', ')}`);
  for (const [table, columns] of Object.entries(missing.columns)) lines.push(`  ${table} の列: ${columns.join(', ')}`);
  lines.push('export.sqlite にあるテーブルと列:');
  for (const [table, columns] of schema) lines.push(`  ${table}: ${columns.map((column) => column.name).join(', ')}`);
  lines.push(
    `tasklog import jooto --inspect -- '${input.replaceAll("'", "'\"'\"'")}' の出力を添えて、Tasklog の開発元に知らせてください。`,
    'その出力は、データベースの値を含みません。入力のファイル名、最上位のファイル名とフォルダ名、README の本文はそのまま出るので、共有する前に氏名やメールアドレスが無いか確かめてください。'
  );
  return lines.join('\n');
}
