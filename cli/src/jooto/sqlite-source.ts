import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { statusFromName, zonedDate } from '../../../importers/jooto/model.ts';
import type {
  JAttachment,
  JBoard,
  JBoardMember,
  JChecklist,
  JComment,
  JDate,
  JStatus,
  JTask,
  JUser,
} from '../../../importers/jooto/model.ts';
import { PROFILES, matchProfile, missingFor } from './profiles.ts';
import type { Schema, SqliteProfile } from './profiles.ts';
import type { JootoSource } from './source.ts';
import { findByName, openExport } from './zip.ts';
import type { ExportArchive, ExportEntry } from './zip.ts';

/** The part of `node:sqlite` the reader uses. */
export interface SqliteModule {
  DatabaseSync: typeof DatabaseSync;
}
export type LoadSqlite = () => Promise<SqliteModule>;

/** The export cannot be read: the runtime lacks `node:sqlite`, or the database is not in a shape this CLI knows. */
export class ExportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExportError';
  }
}

export const SQLITE_REQUIRED = '組織情報のエクスポート ZIP の取り込みには Node.js 22.13 以降が必要です';

/**
 * Loads `node:sqlite` only when an export is read, so that the CSV import and the other commands run on older
 * Node.js. `load` stands in for the import in tests.
 */
export function sqliteLoader(load: () => Promise<SqliteModule> = () => import('node:sqlite')): LoadSqlite {
  return async () => {
    try {
      return await load();
    } catch (err) {
      throw new ExportError(`${SQLITE_REQUIRED}（今の Node.js: ${process.version}）`, { cause: err });
    }
  };
}

type Row = Record<string, SQLOutputValue>;

const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The tables and views of a database with their columns. */
export function readSchema(db: DatabaseSync): Schema {
  const schema: Schema = new Map();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
    .all() as { name: string }[];
  for (const { name } of tables) {
    const columns = db.prepare(`PRAGMA table_info(${quoteName(name)})`).all() as { name: string; type: string }[];
    schema.set(
      name,
      columns.map((column) => ({ name: column.name, type: column.type }))
    );
  }
  return schema;
}

/** Why no profile fits the database, with the tables and columns it has, for the report a person sends back. */
export function mismatchMessage(schema: Schema, input: string): string {
  const lines = ['export.sqlite の形が、この CLI の知っているどの形とも合いません。何も取り込んでいません。'];
  for (const profile of PROFILES) {
    const missing = missingFor(profile, schema);
    lines.push(`プロファイル ${profile.id} に足りないもの:`);
    if (missing.tables.length > 0) lines.push(`  テーブル: ${missing.tables.join(', ')}`);
    for (const [table, columns] of Object.entries(missing.columns)) lines.push(`  ${table} の列: ${columns.join(', ')}`);
  }
  lines.push('export.sqlite にあるテーブルと列:');
  for (const [table, columns] of schema) lines.push(`  ${table}: ${columns.map((column) => column.name).join(', ')}`);
  lines.push(
    `tasklog import jooto ${JSON.stringify(input)} --inspect の出力を添えて、Tasklog の開発元に知らせてください。`,
    'その出力は、データベースの値を含みません。入力のファイル名、最上位のファイル名とフォルダ名、README の本文はそのまま出るので、共有する前に氏名やメールアドレスが無いか確かめてください。'
  );
  return lines.join('\n');
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const STATUSES: ReadonlySet<string> = new Set(['to_do', 'in_progress', 'done', 'cancel', 'pending']);
const ORG_ROLES: ReadonlySet<string> = new Set(['administrator', 'account_administrator', 'staff', 'guest', 'viewer']);
const BOARD_ROLES: ReadonlySet<string> = new Set(['owner', 'member', 'sub_member', 'non_member', 'viewer']);

const isBlank = (value: SQLOutputValue): value is null | '' => value === null || value === '';
const text = (value: SQLOutputValue): string => (value === null ? '' : value instanceof Uint8Array ? '' : String(value));
const textOrNull = (value: SQLOutputValue): string | null => (isBlank(value) ? null : text(value));

function flag(value: SQLOutputValue): boolean {
  if (typeof value === 'string') return /^(1|t|true)$/i.test(value.trim());
  return value === 1 || value === 1n;
}

function numberOrNull(value: SQLOutputValue): number | null {
  if (isBlank(value) || value instanceof Uint8Array) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

const OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** The instant a stored timestamp names: ISO 8601 or `YYYY-MM-DD HH:MM:SS`, read as UTC unless it states an offset. */
function instantOf(value: SQLOutputValue): Date | null {
  if (typeof value === 'number' || typeof value === 'bigint') {
    const number = Number(value);
    return new Date(number > 1e11 ? number : number * 1000);
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(trimmed)) return null;
  const iso = trimmed
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d+/, '$1')
    .replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const time = Date.parse(OFFSET.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(time) ? null : new Date(time);
}

/** Counts of the values the reader could not use in one project, reported once as warnings. */
class Problems {
  private readonly counts = new Map<string, number>();

  add(what: string): void {
    this.counts.set(what, (this.counts.get(what) ?? 0) + 1);
  }

  lines(board: string): string[] {
    return [...this.counts].map(([what, count]) => `「${board}」: ${what}（${count} 件）`);
  }
}

function groupBy<T>(rows: Iterable<Row>, keyOf: (row: Row) => string, valueOf: (row: Row) => T): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(valueOf(row));
    else groups.set(key, [valueOf(row)]);
  }
  return groups;
}

const TASK_PAGE = 500;
const RETIRED_USER = '退会したユーザー';
const ZIP_NOTES = ['組織情報のエクスポートから移していないもの: アクティビティ（履歴）、リスト内の手動の並び順、プロジェクトのフォルダ'];

interface BoardRow {
  id: SQLOutputValue;
  key: string;
  title: string;
  description: string;
  archived: boolean;
}

/** An organisation export read through a profile, one project at a time. */
class SqliteSource implements JootoSource {
  readonly label: string;
  readonly meta: JootoSource['meta'];
  readonly boards: JootoSource['boards'];
  readonly files: JootoSource['files'];
  readonly notes = ZIP_NOTES;
  private readonly db: DatabaseSync;
  private readonly archive: ExportArchive;
  private readonly profile: SqliteProfile;
  private readonly timeZone: string;
  private readonly rows: Map<string, BoardRow>;
  private readonly attachmentEntries: Map<string, ExportEntry>;
  private readonly attachmentFolders: string[];
  private readonly warned = new Set<string>();

  constructor(input: {
    label: string;
    db: DatabaseSync;
    archive: ExportArchive;
    profile: SqliteProfile;
    timeZone: string;
    fingerprint: string;
  }) {
    this.label = input.label;
    this.db = input.db;
    this.archive = input.archive;
    this.profile = input.profile;
    this.timeZone = input.timeZone;
    const { queries } = input.profile;

    const organization = this.all(queries.organization).at(0);
    let unknownRoles = 0;
    const users = this.all(queries.users).map((row): JUser => {
      const role = text(row.org_role);
      if (!ORG_ROLES.has(role)) unknownRoles++;
      return {
        key: `u${text(row.id)}`,
        name: text(row.name),
        display_name: text(row.display_name),
        email: text(row.email).trim(),
        // A role this reader does not know is taken as a guest, so no one gets more rights than Jooto gave.
        org_role: ORG_ROLES.has(role) ? (role as JUser['org_role']) : 'guest',
      };
    });

    const warnings: string[] = [];
    if (unknownRoles > 0) warnings.push(`組織での権限が読めないユーザー ${unknownRoles} 人を、ゲストとして扱います`);
    this.meta = {
      source: {
        kind: 'org_zip',
        id: `jooto:org:${organization ? text(organization.id) : input.fingerprint}`,
        has_ids: input.profile.hasIds,
        fingerprint: input.fingerprint,
      },
      organization: organization ? { name: text(organization.name) } : null,
      users,
      warnings,
    };

    this.rows = new Map(
      this.all(queries.boards).map((row): [string, BoardRow] => {
        const key = `b${text(row.id)}`;
        return [key, { id: row.id, key, title: text(row.title), description: text(row.description), archived: flag(row.archived) }];
      })
    );
    this.boards = [...this.rows.values()].map(({ key, title, archived }) => ({ key, title, archived }));

    const entries = input.archive.entries();
    const root = path.posix.dirname(findByName(entries, ['export.sqlite'])?.path ?? 'export.sqlite');
    const prefix = root === '.' ? '' : `${root}/`;
    this.attachmentFolders = [`${prefix}attachment/`, `${prefix}attachments/`];
    this.attachmentEntries = new Map(
      entries
        .filter((entry) => !entry.isDirectory && this.attachmentFolders.some((folder) => entry.path.startsWith(folder)))
        .map((entry) => [entry.path, entry])
    );
    this.files = {
      read: (locator, start, end) => input.archive.read(locator, start, end),
      pieces: (locator, size) => input.archive.pieces(locator, size),
    };
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params);
  }

  private iterate(sql: string, ...params: SQLInputValue[]): IterableIterator<Row> {
    return this.db.prepare(sql).iterate(...params) as IterableIterator<Row>;
  }

  private date(value: SQLOutputValue, problems: Problems): JDate {
    if (isBlank(value)) return null;
    const raw = text(value).trim();
    if (this.profile.isTimed(raw)) {
      const instant = instantOf(raw);
      if (instant) return zonedDate(instant, this.timeZone);
    } else {
      const day = /^\d{4}-\d{2}-\d{2}$/.exec(raw);
      if (day) return { date: day[0], time: null };
    }
    problems.add('読めない開始日・締切日を空にしました');
    return null;
  }

  private timestamp(value: SQLOutputValue, problems: Problems): string | null {
    if (isBlank(value)) return null;
    const instant = instantOf(value);
    if (instant) return instant.toISOString().slice(0, 19).replace('T', ' ');
    problems.add('読めない日時を空にしました');
    return null;
  }

  private status(value: SQLOutputValue, problems: Problems): JStatus | null {
    if (isBlank(value)) return null;
    const raw = text(value).trim();
    if (STATUSES.has(raw)) return raw as JStatus;
    const named = statusFromName(raw);
    if (named === null) problems.add('読めないステータスを空にしました');
    return named;
  }

  /** The attachment files by their path in composed form, built the first time a path is not found as it is. */
  private composedEntries: Map<string, ExportEntry[]> | null = null;

  /**
   * The file of an attachment: by its path as it is, else by the path in composed form (NFC), as an archiver may write
   * names decomposed. Two files that are one name in composed form cannot be told apart, and are reported.
   */
  private locate(attachment: { id: string; file_name: string }, problems: Problems): ExportEntry | undefined {
    const paths = this.attachmentFolders.flatMap((folder) =>
      this.profile.attachmentPaths(attachment).map((candidate) => `${folder}${candidate}`)
    );
    for (const candidate of paths) {
      const entry = this.attachmentEntries.get(candidate);
      if (entry) return entry;
    }
    if (this.composedEntries === null) {
      this.composedEntries = new Map();
      for (const [entryPath, entry] of this.attachmentEntries) {
        const key = entryPath.normalize('NFC');
        const list = this.composedEntries.get(key);
        if (list) list.push(entry);
        else this.composedEntries.set(key, [entry]);
      }
    }
    for (const candidate of paths) {
      const found = this.composedEntries.get(candidate.normalize('NFC'));
      if (found?.length === 1) return found[0];
      if (found && found.length > 1) {
        problems.add('同じ名前のファイルが文字の表し方（NFC と NFD）違いで複数あり、どれか決められない添付をファイルが無いものとしました');
        return undefined;
      }
    }
    return undefined;
  }

  readBoard(key: string): Promise<JBoard> {
    const board = this.rows.get(key);
    if (!board) return Promise.reject(new ExportError(`プロジェクトがありません: ${key}`));
    const problems = new Problems();
    const { queries } = this.profile;
    const id = board.id;
    const userKey = (value: SQLOutputValue): string | null => (isBlank(value) ? null : `u${text(value)}`);

    const members = this.all(queries.boardMembers, id).map((row): JBoardMember => {
      const role = text(row.role);
      if (BOARD_ROLES.has(role)) return { user_key: `u${text(row.user_id)}`, role: role as JBoardMember['role'] };
      // A role this reader does not know is taken as a viewer, who is left out unless --include-viewers is given.
      problems.add('プロジェクトでの役割が読めないメンバーを閲覧者として扱いました');
      return { user_key: `u${text(row.user_id)}`, role: 'viewer' };
    });
    const lists = this.all(queries.lists, id).map((row, index) => ({
      key: `l${text(row.id)}`,
      name: text(row.name),
      position: numberOrNull(row.position) ?? index,
      color: textOrNull(row.color),
      auto_status: this.status(row.auto_status, problems),
      archived: flag(row.archived),
    }));
    const labels = this.all(queries.labels, id).map((row, index) => ({
      key: `c${text(row.id)}`,
      name: text(row.name),
      color: textOrNull(row.color),
      position: numberOrNull(row.position) ?? index,
    }));

    const taskOf = (row: Row) => text(row.task_id);
    const labelKeys = groupBy(this.iterate(queries.taskLabels, id), taskOf, (row) => `c${text(row.label_id)}`);
    const assigneeKeys = groupBy(this.iterate(queries.taskAssignees, id), taskOf, (row) => `u${text(row.user_id)}`);
    const followerKeys =
      queries.taskFollowers === null
        ? new Map<string, string[]>()
        : groupBy(this.iterate(queries.taskFollowers, id), taskOf, (row) => `u${text(row.user_id)}`);
    const itemAssignees = groupBy(
      this.iterate(queries.itemAssignees, id),
      (row) => text(row.item_id),
      (row) => `u${text(row.user_id)}`
    );
    const itemsOf = groupBy(
      this.iterate(queries.items, id),
      (row) => text(row.checklist_id),
      (row) => ({
        content: text(row.content),
        checked: flag(row.checked),
        assignee_keys: itemAssignees.get(text(row.id)) ?? [],
        start: this.date(row.start, problems),
        deadline: this.date(row.deadline, problems),
      })
    );
    itemAssignees.clear();
    const checklistsOf = groupBy(this.iterate(queries.checklists, id), taskOf, (row): JChecklist => ({
      title: text(row.title),
      items: itemsOf.get(text(row.id)) ?? [],
    }));
    itemsOf.clear();
    const commentsOf = groupBy(this.iterate(queries.comments, id), taskOf, (row): JComment => ({
      key: `cm${text(row.id)}`,
      author_key: userKey(row.author_id),
      author_name: isBlank(row.author_id) ? '' : (textOrNull(row.author_name) ?? RETIRED_USER),
      body: text(row.body),
      created_at: this.timestamp(row.created_at, problems),
      attachment_keys: [],
    }));
    // Index comments only for tasks that actually have a comment attachment, so exports without them allocate nothing.
    let commentsByTaskAndKey: Map<string, Map<string, JComment>> | null = null;
    const findComment = (task: string, commentKey: string): JComment | undefined => {
      commentsByTaskAndKey ??= new Map();
      let byKey = commentsByTaskAndKey.get(task);
      if (!byKey) {
        byKey = new Map((commentsOf.get(task) ?? []).map((comment) => [comment.key, comment]));
        commentsByTaskAndKey.set(task, byKey);
      }
      return byKey.get(commentKey);
    };

    const attachmentsOf = new Map<string, JAttachment[]>();
    for (const row of this.iterate(queries.attachments, id)) {
      if (isBlank(row.task_id)) {
        problems.add('タスクに付いていない添付ファイルは取り込みません');
        continue;
      }
      const attachment = { id: text(row.id), file_name: text(row.file_name) };
      // An attachment whose file the export lacks stays, so the import can name it among what it could not move.
      const entry = this.locate(attachment, problems);
      const commentKey = isBlank(row.comment_id) ? null : `cm${text(row.comment_id)}`;
      const found: JAttachment = {
        key: `a${attachment.id}`,
        file_name: attachment.file_name || (entry ? path.posix.basename(entry.path) : `添付 ${attachment.id}`),
        content_type: textOrNull(row.content_type),
        size: entry?.size ?? null,
        uploaded_at: this.timestamp(row.uploaded_at, problems),
        owner_key: userKey(row.owner_id),
        comment_key: commentKey,
        locator: entry?.path ?? null,
      };
      const task = text(row.task_id);
      let bucket = attachmentsOf.get(task);
      if (!bucket) {
        bucket = [];
        attachmentsOf.set(task, bucket);
      }
      bucket.push(found);
      if (commentKey !== null) {
        const comment = findComment(task, commentKey);
        if (comment) comment.attachment_keys.push(found.key);
      }
    }
    const times = new Map<string, Row>();
    for (const row of this.iterate(queries.taskTimes, id)) times.set(text(row.task_id), row);

    const tasks: JTask[] = [];
    const statement = this.db.prepare(queries.tasks);
    let after: SQLInputValue = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const page = statement.all(id, after, TASK_PAGE) as Row[];
      for (const row of page) {
        const task = text(row.id);
        const time = times.get(task);
        tasks.push({
          key: `t${task}`,
          number: numberOrNull(row.number),
          list_key: `l${text(row.list_id)}`,
          title: text(row.title),
          description: text(row.description),
          status: this.status(row.status, problems),
          start: this.date(row.start, problems),
          deadline: this.date(row.deadline, problems),
          effort: numberOrNull(row.effort),
          actual: numberOrNull(row.actual),
          archived: flag(row.archived),
          label_keys: labelKeys.get(task) ?? [],
          assignee_keys: assigneeKeys.get(task) ?? [],
          follower_keys: followerKeys.get(task) ?? [],
          creator_key: userKey(row.creator_id) ?? (time ? userKey(time.creator_id) : null),
          created_at: this.timestamp(row.created_at, problems) ?? (time ? this.timestamp(time.created_at, problems) : null),
          updated_at: this.timestamp(row.updated_at, problems) ?? (time ? this.timestamp(time.updated_at, problems) : null),
          checklists: checklistsOf.get(task) ?? [],
          comments: commentsOf.get(task) ?? [],
          attachments: attachmentsOf.get(task) ?? [],
        });
      }
      const last = page.at(-1);
      if (page.length < TASK_PAGE || last === undefined) break;
      after = last.id;
    }

    // A project is read once for the plan and again for the run; its warnings are reported once.
    if (!this.warned.has(key)) {
      this.warned.add(key);
      this.meta.warnings.push(...problems.lines(board.title));
    }
    return Promise.resolve({
      key,
      title: board.title,
      description: board.description,
      archived: board.archived,
      members,
      lists,
      labels,
      tasks,
    });
  }

  async close(): Promise<void> {
    this.db.close();
    await this.archive.close();
  }
}

/** Opens an organisation export (a ZIP or the folder it unpacks to) and checks that its database has a known shape. */
export async function openExportSource(input: string, options: { timeZone: string; loadSqlite: LoadSqlite }): Promise<JootoSource> {
  const sqlite = await options.loadSqlite();
  const archive = await openExport(input);
  try {
    const file = await archive.sqlitePath();
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      const schema = readSchema(db);
      const profile = matchProfile(schema);
      if (!profile) throw new ExportError(mismatchMessage(schema, input));
      return new SqliteSource({
        label: input.toLowerCase().endsWith('.zip') ? '組織情報のエクスポート ZIP' : '組織情報のエクスポート（展開したフォルダ）',
        db,
        archive,
        profile,
        timeZone: options.timeZone,
        fingerprint: await hashFile(file),
      });
    } catch (err) {
      db.close();
      throw err;
    }
  } catch (err) {
    await archive.close();
    throw err;
  }
}
