import { parseCsvRows } from '../csv.ts';
import { detectHeader, headerName } from './detect.ts';
import type { JootoCsvKind } from './detect.ts';
import { SnapshotUsers, statusFromName, utcSql, zonedInstant } from './model.ts';
import type { JBoard, JDate, JLabel, JList, JTask, JootoSnapshot } from './model.ts';

export interface NewCsvSource {
  /** The project name, which is also the key of the board. */
  boardName: string;
  /** The task file (with or without checklist items), and optionally the comment file. */
  files: { name: string; text: string }[];
  /** SHA-256 of the files, in hex. */
  fingerprint: string;
  timeZone: string;
}

/** A cell split at the full-width comma the new export and the template use between names. */
const splitNames = (cell: string): string[] =>
  cell
    .split('、')
    .map((part) => part.trim())
    .filter(Boolean);

const pad = (value: string): string => value.padStart(2, '0');

/** `YYYY/M/D` as `YYYY-MM-DD`, or undefined when the cell is not such a date. Empty is null. */
export function parseSlashDate(cell: string): string | null | undefined {
  const value = cell.trim();
  if (!value) return null;
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value);
  return match ? `${match[1]}-${pad(match[2])}-${pad(match[3])}` : undefined;
}

/** `h:mm` as `HH:MM`, or undefined when the cell is not such a time. Empty is null. */
export function parseClock(cell: string): string | null | undefined {
  const value = cell.trim();
  if (!value) return null;
  const match = /^(\d{1,2}):(\d{2})(:\d{2})?$/.exec(value);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return undefined;
  return `${pad(match[1])}:${match[2]}`;
}

const parseNumber = (cell: string): number | null => {
  const value = cell.trim();
  if (!value) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

interface Table {
  kind: JootoCsvKind;
  name: string;
  rows: { line: number; cell: (column: string) => string }[];
}

function readTable(file: { name: string; text: string }): Table {
  const rows = parseCsvRows(file.text);
  const header = rows.at(0) ?? [];
  const kind = detectHeader(header);
  if (kind === null || kind === 'old')
    throw new Error(`${file.name}: Jooto の新エクスポート CSV（リスト名・タスク名の列がある形）ではありません`);
  const index = new Map(header.map((cell, i) => [headerName(cell), i]));
  const columnIndices = [...index.values()];
  const tableRows: Table['rows'] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!columnIndices.some((at) => (row[at] ?? '').trim() !== '')) continue;
    tableRows.push({
      line: i + 1,
      cell: (column: string) => {
        const at = index.get(column);
        return at === undefined ? '' : (row[at] ?? '');
      },
    });
  }
  return { kind, name: file.name, rows: tableRows };
}

const STATUS_WORDS = ['未着手', '進行中', '完了', '保留', '中止'];

/** The template's second row explains each column; its status cell lists the statuses joined by `、`. */
const isTemplateNote = (status: string): boolean => !STATUS_WORDS.includes(status.trim()) && status.includes('、');

/**
 * Reads the new CSV export of one project, or a file in the shape of the import template. Rows with the same list and
 * task name next to each other are one task with one checklist item per row. The comment file is joined on list and
 * task name. There is no task number, so tasks are numbered in the order they appear.
 */
export function readNewCsv(source: NewCsvSource): JootoSnapshot {
  const tables = source.files.map(readTable);
  const taskTables = tables.filter((table) => table.kind !== 'new_comments');
  const commentTables = tables.filter((table) => table.kind === 'new_comments');
  if (taskTables.length !== 1 || commentTables.length > 1)
    throw new Error('新エクスポート CSV は、タスクの CSV（形式①か③）を 1 つと、必要ならコメントの CSV（形式②）を 1 つ指定してください');

  const warnings: string[] = [];
  const users = new SnapshotUsers();
  const lists = new Map<string, JList>();
  const labels = new Map<string, JLabel>();
  const tasks: JTask[] = [];
  const taskKeys = new Set<string>();
  const firstByName = new Map<string, JTask>();

  const listKey = (name: string): string => {
    const key = `list:${name}`;
    if (!lists.has(key)) lists.set(key, { key, name, position: lists.size + 1, color: null, auto_status: null, archived: false });
    return key;
  };
  const labelKey = (name: string): string => {
    const key = `label:${name}`;
    if (!labels.has(key)) labels.set(key, { key, name, color: null, position: labels.size + 1 });
    return key;
  };
  const dateTime = (cell: (column: string) => string, dateColumn: string, timeColumn: string, where: string): JDate => {
    const date = parseSlashDate(cell(dateColumn));
    const time = parseClock(cell(timeColumn));
    if (date === undefined) warnings.push(`${where}: ${dateColumn}「${cell(dateColumn)}」を日付として読めないため空にしました`);
    if (time === undefined) warnings.push(`${where}: ${timeColumn}「${cell(timeColumn)}」を時刻として読めないため空にしました`);
    if (!date) return null;
    return { date, time: time ?? null };
  };

  const [taskTable] = taskTables;
  let previous: { name: string; task: JTask } | null = null;
  for (const { line, cell } of taskTable.rows) {
    const where = `${taskTable.name} ${line} 行目`;
    const status = cell('ステータス');
    if (isTemplateNote(status)) continue;
    const listName = cell('リスト名').trim();
    const title = cell('タスク名').trim();
    const name = `list:${listName}/task:${title}`;

    let task: JTask | null = taskTable.kind !== 'new_tasks' && previous?.name === name ? previous.task : null;
    if (!task) {
      let key = name;
      for (let n = 2; taskKeys.has(key); n++) key = `${name}#${n}`;
      taskKeys.add(key);
      if (key !== name)
        warnings.push(`${where}: リスト「${listName}」に同じ名前のタスク「${title}」が複数あるため、別のタスクとして取り込みます`);
      const statusText = status.trim();
      const jStatus = statusText ? statusFromName(statusText) : null;
      if (statusText && jStatus === null)
        warnings.push(`${where}: ステータス「${statusText}」は未着手・進行中・完了・保留・中止のどれでもありません`);
      task = {
        key,
        number: tasks.length + 1,
        list_key: listKey(listName),
        title,
        description: cell('説明欄') || cell('説明'),
        status: jStatus,
        start: dateTime(cell, 'タスク開始日', 'タスク開始時間', where),
        deadline: dateTime(cell, 'タスク締切日', 'タスク締切時間', where),
        effort: parseNumber(cell('予定')),
        actual: parseNumber(cell('実績')),
        archived: false,
        label_keys: splitNames(cell('ラベル')).map(labelKey),
        assignee_keys: splitNames(cell('タスク担当者')).map((person) => users.byName(person)),
        follower_keys: [],
        creator_key: null,
        created_at: null,
        updated_at: null,
        checklists: [],
        comments: [],
        attachments: [],
      };
      tasks.push(task);
      if (!firstByName.has(name)) firstByName.set(name, task);
      previous = { name, task };
    }

    const checklistName = cell('チェックリスト名').trim();
    const item = cell('アイテム名').trim();
    // A row names its checklist; a row that names none adds to the task's last one.
    let checklist = checklistName ? task.checklists.find((candidate) => candidate.title === checklistName) : task.checklists.at(-1);
    if (!checklist && (checklistName || item)) {
      checklist = { title: checklistName, items: [] };
      task.checklists.push(checklist);
    }
    if (item && checklist) {
      const done = cell('アイテム完了フラグ').trim();
      checklist.items.push({
        content: item,
        checked: done === '1' ? true : done === '0' ? false : null,
        assignee_keys: splitNames(cell('アイテム担当者')).map((person) => users.byName(person)),
        start: dateTime(cell, 'アイテム開始日', 'アイテム開始時間', where),
        deadline: dateTime(cell, 'アイテム締切日', 'アイテム締切時間', where),
      });
    }
  }

  let unmatched = 0;
  for (const table of commentTables) {
    for (const { line, cell } of table.rows) {
      const where = `${table.name} ${line} 行目`;
      const task = firstByName.get(`list:${cell('リスト名').trim()}/task:${cell('タスク名').trim()}`);
      if (!task) {
        unmatched++;
        continue;
      }
      const date = parseSlashDate(cell('コメント投稿日'));
      const time = parseClock(cell('コメント投稿時間'));
      if (date === undefined || time === undefined) warnings.push(`${where}: コメントの投稿日時を読めないため、取り込み時刻にします`);
      const author = cell('コメント投稿者').trim();
      task.comments.push({
        key: `${task.key}/cm${task.comments.length + 1}`,
        author_key: author ? users.byName(author) : null,
        author_name: author,
        body: cell('コメント投稿内容').trim(),
        created_at: date ? utcSql(zonedInstant(date, time ?? '00:00', source.timeZone)) : null,
        attachment_keys: [],
      });
    }
  }
  if (unmatched > 0) warnings.push(`コメント ${unmatched} 件は、同じリスト名・タスク名のタスクが無いため取り込みません`);
  warnings.push('新エクスポート CSV の読み取りは、Jooto のヘルプの列定義に合わせたもので、実物では確かめていません');

  const board: JBoard = {
    key: source.boardName,
    title: source.boardName,
    description: '',
    archived: false,
    members: [],
    lists: [...lists.values()],
    labels: [...labels.values()],
    tasks,
  };
  return {
    source: { kind: 'new_csv', id: 'jooto:csv', has_ids: false, fingerprint: source.fingerprint },
    organization: null,
    users: users.all(),
    boards: [board],
    warnings,
  };
}
