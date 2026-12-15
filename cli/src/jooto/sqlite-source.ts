import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite';
import { isCalendarDate, statusFromName, utcSql, zonedDate } from '../../../importers/jooto/model.ts';
import type {
  JAttachment,
  JBoard,
  JBoardMember,
  JChecklist,
  JComment,
  JDate,
  JLabel,
  JList,
  JStatus,
  JTask,
  JUser,
} from '../../../importers/jooto/model.ts';
import { matchProfile, mismatchMessage, readSchema } from './profiles.ts';
import type { SqliteProfile } from './profiles.ts';
import type { JootoSource } from './source.ts';
import { attachmentFolders, isSqlitePath, openExport } from './zip.ts';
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

export const SQLITE_REQUIRED = '組織情報のエクスポート（ZIP / SQLite）の取り込みには Node.js 22.13 以降が必要です';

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
    const date = new Date(number > 1e11 ? number : number * 1000);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(trimmed)) return null;
  if (!isCalendarDate(trimmed.slice(0, 10))) return null;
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

function pushTo<T>(groups: Map<string, T[]>, key: string, value: T): void {
  const group = groups.get(key);
  if (group) group.push(value);
  else groups.set(key, [value]);
}

function groupBy<R, T>(rows: Iterable<R>, keyOf: (row: R) => string, valueOf: (row: R) => T): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) pushTo(groups, keyOf(row), valueOf(row));
  return groups;
}

/** Finds a task's comment by key, indexing that task's comments the first time; a repeated key gives the last. */
function commentFinder(comments: Map<string, JComment[]>): (task: string, key: string) => JComment | undefined {
  const index = new Map<string, Map<string, JComment>>();
  return (task, key) => {
    let byKey = index.get(task);
    if (!byKey) {
      byKey = new Map((comments.get(task) ?? []).map((comment) => [comment.key, comment]));
      index.set(task, byKey);
    }
    return byKey.get(key);
  };
}

const userKey = (value: SQLOutputValue): string | null => (isBlank(value) ? null : `u${text(value)}`);
const userOf = (row: Row): string => `u${text(row.user_id)}`;
const taskOf = (row: Row): string => text(row.task_id);

const TASK_PAGE = 500;
const RETIRED_USER = '退会したユーザー';
const ZIP_NOTES = [
  'SQLite は公開 API の項目と対応を確認できる構成に限り読み取ります。Jooto が出力した実ファイルでは未検証です。',
  '組織情報のエクスポートから移していないもの: アクティビティ（履歴）、リスト内の手動の並び順、プロジェクトのフォルダ',
];

type BoardRow = { id: SQLOutputValue } & Pick<JBoard, 'key' | 'title' | 'description' | 'archived'>;

/** An organisation export read through a profile, one project at a time. */
class SqliteSource implements JootoSource {
  readonly label: string;
  readonly meta: JootoSource['meta'];
  readonly boards: JootoSource['boards'];
  readonly files: JootoSource['files'];
  readonly notes = ZIP_NOTES;
  private readonly db: DatabaseSync;
  // On Node 22.13 the iterator alone does not keep its statement alive during garbage collection.
  private readonly statements = new Map<string, StatementSync>();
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
    this.meta = this.readMeta(input.fingerprint);
    this.rows = new Map(
      this.all(input.profile.queries.boards).map((row): [string, BoardRow] => {
        const key = `b${text(row.id)}`;
        return [key, { id: row.id, key, title: text(row.title), description: text(row.description), archived: flag(row.archived) }];
      })
    );
    this.boards = [...this.rows.values()].map(({ key, title, archived }) => ({ key, title, archived }));

    const entries = input.archive.entries();
    this.attachmentFolders = attachmentFolders(entries);
    this.attachmentEntries = new Map(
      entries
        .filter((entry) => !entry.isDirectory && this.attachmentFolders.some((folder) => entry.path.startsWith(folder)))
        .map((entry) => [entry.path, entry])
    );
    this.files = {
      read: (locator, start, end) => input.archive.read(locator, start, end),
    };
  }

  /** The organisation and its users. */
  private readMeta(fingerprint: string): JootoSource['meta'] {
    const { queries } = this.profile;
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
    const id = organization ? text(organization.id) : fingerprint;
    return {
      source: { kind: 'org_zip', id: `jooto:org:${id}`, has_ids: true, fingerprint },
      organization: organization ? { name: text(organization.name) } : null,
      users,
      warnings: unknownRoles > 0 ? [`組織での権限が読めないユーザー ${unknownRoles} 人を、ゲストとして扱います`] : [],
    };
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params);
  }

  private iterate(sql: string, ...params: SQLInputValue[]): IterableIterator<Row> {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement.iterate(...params) as IterableIterator<Row>;
  }

  private date(value: SQLOutputValue, problems: Problems): JDate {
    if (isBlank(value)) return null;
    const raw = text(value).trim();
    if (this.profile.isTimed(raw)) {
      const instant = instantOf(raw);
      if (instant) return zonedDate(instant, this.timeZone);
    } else {
      const day = /^\d{4}-\d{2}-\d{2}$/.exec(raw);
      if (day && isCalendarDate(day[0])) return { date: day[0], time: null };
    }
    problems.add('読めない開始日・締切日を空にしました');
    return null;
  }

  private timestamp(value: SQLOutputValue, problems: Problems): string | null {
    if (isBlank(value)) return null;
    const instant = instantOf(value);
    if (instant) return utcSql(instant);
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
      this.composedEntries ??= groupBy(
        this.attachmentEntries.values(),
        (entry) => entry.path.normalize('NFC'),
        (entry) => entry
      );
      const found = this.composedEntries.get(candidate.normalize('NFC'));
      if (found?.length === 1) return found[0];
      if (found && found.length > 1) {
        problems.add('同じ名前のファイルが文字の表し方（NFC と NFD）違いで複数あり、どれか決められない添付をファイルが無いものとしました');
        return undefined;
      }
    }
    return undefined;
  }

  private members(id: SQLOutputValue, problems: Problems): JBoardMember[] {
    return this.all(this.profile.queries.boardMembers, id).map((row): JBoardMember => {
      const role = text(row.role);
      if (BOARD_ROLES.has(role)) return { user_key: userOf(row), role: role as JBoardMember['role'] };
      // A role this reader does not know is taken as a viewer, who is left out unless --include-viewers is given.
      problems.add('プロジェクトでの役割が読めないメンバーを閲覧者として扱いました');
      return { user_key: userOf(row), role: 'viewer' };
    });
  }

  private lists(id: SQLOutputValue, problems: Problems): JList[] {
    return this.all(this.profile.queries.lists, id).map((row, index) => ({
      key: `l${text(row.id)}`,
      name: text(row.name),
      position: numberOrNull(row.position) ?? index,
      color: textOrNull(row.color),
      auto_status: this.status(row.auto_status, problems),
      archived: flag(row.archived),
    }));
  }

  private labels(id: SQLOutputValue): JLabel[] {
    return this.all(this.profile.queries.labels, id).map((row, index) => ({
      key: `c${text(row.id)}`,
      name: text(row.name),
      color: textOrNull(row.color),
      position: numberOrNull(row.position) ?? index,
    }));
  }

  /** The checklists of each task, with their items. */
  private checklists(id: SQLOutputValue, problems: Problems): Map<string, JChecklist[]> {
    const { queries } = this.profile;
    const assignees = groupBy(this.iterate(queries.itemAssignees, id), (row) => text(row.item_id), userOf);
    const items = groupBy(
      this.iterate(queries.items, id),
      (row) => text(row.checklist_id),
      (row) => ({
        content: text(row.content),
        checked: flag(row.checked),
        assignee_keys: assignees.get(text(row.id)) ?? [],
        start: this.date(row.start, problems),
        deadline: this.date(row.deadline, problems),
      })
    );
    assignees.clear();
    return groupBy(this.iterate(queries.checklists, id), taskOf, (row) => ({
      title: text(row.title),
      items: items.get(text(row.id)) ?? [],
    }));
  }

  private comments(id: SQLOutputValue, problems: Problems): Map<string, JComment[]> {
    return groupBy(this.iterate(this.profile.queries.comments, id), taskOf, (row) => ({
      key: `cm${text(row.id)}`,
      author_key: userKey(row.author_id),
      author_name: isBlank(row.author_id) ? '' : (textOrNull(row.author_name) ?? RETIRED_USER),
      body: text(row.body),
      created_at: this.timestamp(row.created_at, problems),
      attachment_keys: [],
    }));
  }

  /** The attachments of each task. One posted with a comment is named in that comment too. */
  private attachments(id: SQLOutputValue, problems: Problems, comments: Map<string, JComment[]>): Map<string, JAttachment[]> {
    const byTask = new Map<string, JAttachment[]>();
    const findComment = commentFinder(comments);
    for (const row of this.iterate(this.profile.queries.attachments, id)) {
      if (isBlank(row.task_id)) {
        problems.add('タスクに付いていない添付ファイルは取り込みません');
        continue;
      }
      const attachment = { id: text(row.id), file_name: text(row.file_name) };
      // An attachment whose file the export lacks stays, so the import can name it among what it could not move.
      const entry = this.locate(attachment, problems);
      const found: JAttachment = {
        key: `a${attachment.id}`,
        file_name: attachment.file_name || (entry ? path.posix.basename(entry.path) : `添付 ${attachment.id}`),
        content_type: textOrNull(row.content_type),
        size: entry?.size ?? null,
        uploaded_at: this.timestamp(row.uploaded_at, problems),
        owner_key: userKey(row.owner_id),
        comment_key: isBlank(row.comment_id) ? null : `cm${text(row.comment_id)}`,
        locator: entry?.path ?? null,
      };
      const task = taskOf(row);
      pushTo(byTask, task, found);
      const comment = found.comment_key && findComment(task, found.comment_key);
      if (comment) comment.attachment_keys.push(found.key);
    }
    return byTask;
  }

  /** A task without what the other tables hold for it. A time the task row lacks comes from the times table. */
  private task(row: Row, time: Row | undefined, problems: Problems) {
    return {
      key: `t${text(row.id)}`,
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
      creator_key: userKey(row.creator_id) ?? (time ? userKey(time.creator_id) : null),
      created_at: this.timestamp(row.created_at, problems) ?? (time ? this.timestamp(time.created_at, problems) : null),
      updated_at: this.timestamp(row.updated_at, problems) ?? (time ? this.timestamp(time.updated_at, problems) : null),
    };
  }

  /** The tasks of a project, read a page at a time, with what the other tables hold for each. */
  private tasks(id: SQLOutputValue, problems: Problems): JTask[] {
    const { queries } = this.profile;
    const labels = groupBy(this.iterate(queries.taskLabels, id), taskOf, (row) => `c${text(row.label_id)}`);
    const assignees = groupBy(this.iterate(queries.taskAssignees, id), taskOf, userOf);
    const followers =
      queries.taskFollowers === null ? new Map<string, string[]>() : groupBy(this.iterate(queries.taskFollowers, id), taskOf, userOf);
    const checklists = this.checklists(id, problems);
    const comments = this.comments(id, problems);
    const attachments = this.attachments(id, problems, comments);
    const times = new Map<string, Row>();
    if (queries.taskTimes) for (const row of this.iterate(queries.taskTimes, id)) times.set(taskOf(row), row);
    const tasks: JTask[] = [];
    const statement = this.db.prepare(queries.tasks);
    for (let after: SQLInputValue = Number.MIN_SAFE_INTEGER; ;) {
      const page = statement.all(id, after, TASK_PAGE) as Row[];
      for (const row of page) {
        const key = text(row.id);
        tasks.push({
          ...this.task(row, times.get(key), problems),
          label_keys: labels.get(key) ?? [],
          assignee_keys: assignees.get(key) ?? [],
          follower_keys: followers.get(key) ?? [],
          checklists: checklists.get(key) ?? [],
          comments: comments.get(key) ?? [],
          attachments: attachments.get(key) ?? [],
        });
      }
      const last = page.at(-1);
      if (page.length < TASK_PAGE || last === undefined) return tasks;
      after = last.id;
    }
  }

  readBoard(key: string): Promise<JBoard> {
    const board = this.rows.get(key);
    if (!board) return Promise.reject(new ExportError(`プロジェクトがありません: ${key}`));
    const { id, ...head } = board;
    const problems = new Problems();
    const read = {
      ...head,
      members: this.members(id, problems),
      lists: this.lists(id, problems),
      labels: this.labels(id),
      tasks: this.tasks(id, problems),
    };
    // A project is read once for the plan and again for the run; its warnings are reported once.
    if (!this.warned.has(key)) {
      this.warned.add(key);
      this.meta.warnings.push(...problems.lines(board.title));
    }
    return Promise.resolve(read);
  }

  async close(): Promise<void> {
    try {
      this.db.close();
    } finally {
      this.statements.clear();
      await this.archive.close();
    }
  }
}

/** Opens an organisation export (ZIP, unpacked folder or SQLite file) and checks that its database has a known shape. */
export async function openExportSource(input: string, options: { timeZone: string; loadSqlite: LoadSqlite }): Promise<JootoSource> {
  const sqlite = await options.loadSqlite();
  const archive = await openExport(input);
  try {
    const file = await archive.sqlitePath();
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      // The preflight and send passes must see the same data even if another connection writes to the export.
      db.exec('BEGIN');
      const schema = readSchema(db);
      const profile = matchProfile(schema);
      if (!profile) throw new ExportError(mismatchMessage(schema, input));
      return new SqliteSource({
        label: isSqlitePath(input)
          ? '組織情報のエクスポート SQLite'
          : input.toLowerCase().endsWith('.zip')
            ? '組織情報のエクスポート ZIP'
            : '組織情報のエクスポート（展開したフォルダ）',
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
