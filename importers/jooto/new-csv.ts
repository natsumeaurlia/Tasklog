import { parseCsvRows } from '../csv.ts';
import { detectHeader, headerName } from './detect.ts';
import type { JootoCsvKind } from './detect.ts';
import { CsvBoard, isCalendarDate, statusFromName, utcSql, zonedInstant } from './model.ts';
import type { JDate, JTask, JootoSnapshot } from './model.ts';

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
  if (!match) return undefined;
  const date = `${match[1]}-${pad(match[2])}-${pad(match[3])}`;
  return isCalendarDate(date) ? date : undefined;
}

/** `h:mm` as `HH:MM`, or undefined when the cell is not such a time. Empty is null. */
export function parseClock(cell: string): string | null | undefined {
  const value = cell.trim();
  if (!value) return null;
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59 || Number(match[3]) > 59) return undefined;
  return `${pad(match[1])}:${match[2]}`;
}

const parseNumber = (cell: string): number | null => {
  const value = cell.trim();
  if (!value) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/** A row that is not blank: where it is, for warnings, and its cell under a column name. */
type Row = { where: string; cell: (column: string) => string };

function readTable(file: { name: string; text: string }): { kind: JootoCsvKind; rows: Row[] } {
  const rows = parseCsvRows(file.text);
  const header = rows.at(0) ?? [];
  const kind = detectHeader(header);
  if (kind === null || kind === 'old')
    throw new Error(`${file.name}: Jooto の新エクスポート CSV（リスト名・タスク名の列がある形）ではありません`);
  const index = new Map(header.map((cell, i) => [headerName(cell), i]));
  const columnIndices = [...index.values()];
  const tableRows: Row[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!columnIndices.some((at) => (row[at] ?? '').trim() !== '')) continue;
    tableRows.push({
      where: `${file.name} ${i + 1} 行目`,
      cell: (column: string) => {
        const at = index.get(column);
        return at === undefined ? '' : (row[at] ?? '');
      },
    });
  }
  return { kind, rows: tableRows };
}

const STATUS_WORDS = ['未着手', '進行中', '完了', '保留', '中止'];

/** The template's second row explains each column; its status cell lists the statuses joined by `、`. */
const isTemplateNote = (status: string): boolean => !STATUS_WORDS.includes(status.trim()) && status.includes('、');

/** The date and time in two columns. One that cannot be read is left out with a warning; without a date there is none. */
function dateTime(board: CsvBoard, { where, cell }: Row, dateColumn: string, timeColumn: string): JDate {
  const date = parseSlashDate(cell(dateColumn));
  const time = parseClock(cell(timeColumn));
  if (date === undefined) board.warnings.push(`${where}: ${dateColumn}「${cell(dateColumn)}」を日付として読めないため空にしました`);
  if (time === undefined) board.warnings.push(`${where}: ${timeColumn}「${cell(timeColumn)}」を時刻として読めないため空にしました`);
  return date ? { date, time: time ?? null } : null;
}

/** Escape the separator inside either name so a comment can identify exactly one pair. */
function taskName(cell: Row['cell']): string {
  const part = (value: string) => value.trim().replaceAll('%', '%25').replaceAll('/', '%2F');
  return `list:${part(cell('リスト名'))}/task:${part(cell('タスク名'))}`;
}

/** The task a row starts, keyed by its list and name (`name`), numbered in the order tasks appear. */
function taskOf(board: CsvBoard, row: Row, name: string): JTask {
  const { where, cell } = row;
  const listName = cell('リスト名').trim();
  const title = cell('タスク名').trim();
  if (!title) throw new Error(`${where}: タスク名が空です`);
  const key = board.taskKey(name, (n) => `${name}#${n}`);
  if (key !== name)
    board.warnings.push(`${where}: リスト「${listName}」に同じ名前のタスク「${title}」が複数あるため、別のタスクとして取り込みます`);
  const statusText = cell('ステータス').trim();
  const status = statusText ? statusFromName(statusText) : null;
  if (statusText && status === null)
    board.warnings.push(`${where}: ステータス「${statusText}」は未着手・進行中・完了・保留・中止のどれでもありません`);
  return board.addTask({
    key,
    number: board.tasks.length + 1,
    list_key: board.list(listName),
    title,
    description: cell('説明欄') || cell('説明'),
    status,
    start: dateTime(board, row, 'タスク開始日', 'タスク開始時間'),
    deadline: dateTime(board, row, 'タスク締切日', 'タスク締切時間'),
    effort: parseNumber(cell('予定')),
    actual: parseNumber(cell('実績')),
    label_keys: splitNames(cell('ラベル')).map(board.label),
    assignee_keys: splitNames(cell('タスク担当者')).map(board.user),
  });
}

/** The checklist item of a row, added to the checklist the row names, or to the task's last one when it names none. */
function addItem(board: CsvBoard, task: JTask, row: Row): void {
  const checklistName = row.cell('チェックリスト名').trim();
  const item = row.cell('アイテム名').trim();
  let checklist = checklistName ? task.checklists.find((candidate) => candidate.title === checklistName) : task.checklists.at(-1);
  if (!checklist && (checklistName || item)) {
    checklist = { title: checklistName, items: [] };
    task.checklists.push(checklist);
  }
  if (!item || !checklist) return;
  const done = row.cell('アイテム完了フラグ').trim();
  checklist.items.push({
    content: item,
    checked: done === '1' ? true : done === '0' ? false : null,
    assignee_keys: splitNames(row.cell('アイテム担当者')).map(board.user),
    start: dateTime(board, row, 'アイテム開始日', 'アイテム開始時間'),
    deadline: dateTime(board, row, 'アイテム締切日', 'アイテム締切時間'),
  });
}

/** Item rows can repeat the task details or leave them blank. A conflicting value starts a new task. */
function continuesTask(first: Row, row: Row): boolean {
  if (!row.cell('チェックリスト名').trim() && !row.cell('アイテム名').trim()) return false;
  return [
    '説明',
    '説明欄',
    'ステータス',
    'ラベル',
    'タスク担当者',
    'タスク開始日',
    'タスク開始時間',
    'タスク締切日',
    'タスク締切時間',
    '予定',
    '実績',
  ].every((col) => !row.cell(col).trim() || row.cell(col) === first.cell(col));
}

/**
 * Reads the new CSV export of one project, or a file in the shape of the import template. Adjacent item rows with the same list,
 * task name and matching details belong to one task. The comment file is joined on list and
 * task name. There is no task number, so tasks are numbered in the order they appear.
 */
export function readNewCsv(source: NewCsvSource): JootoSnapshot {
  const tables = source.files.map(readTable);
  const taskTables = tables.filter((table) => table.kind !== 'new_comments');
  const commentTables = tables.filter((table) => table.kind === 'new_comments');
  if (taskTables.length !== 1 || commentTables.length > 1)
    throw new Error('新エクスポート CSV は、タスクの CSV（形式①か③）を 1 つと、必要ならコメントの CSV（形式②）を 1 つ指定してください');

  const board = new CsvBoard();
  const firstByName = new Map<string, JTask>();
  const [taskTable] = taskTables;
  let previous: { name: string; task: JTask; first: Row } | null = null;
  for (const row of taskTable.rows) {
    if (isTemplateNote(row.cell('ステータス'))) continue;
    const name = taskName(row.cell);
    let task: JTask | null =
      taskTable.kind !== 'new_tasks' && previous?.name === name && continuesTask(previous.first, row) ? previous.task : null;
    if (!task) {
      task = taskOf(board, row, name);
      if (!firstByName.has(name)) firstByName.set(name, task);
      previous = { name, task, first: row };
    }
    addItem(board, task, row);
  }

  let unmatched = 0;
  for (const { where, cell } of commentTables.flatMap((table) => table.rows)) {
    const task = firstByName.get(taskName(cell));
    if (!task) {
      unmatched++;
      continue;
    }
    const date = parseSlashDate(cell('コメント投稿日'));
    const time = parseClock(cell('コメント投稿時間'));
    if (date === undefined || time === undefined) board.warnings.push(`${where}: コメントの投稿日時を読めないため、取り込み時刻にします`);
    const created = date && time !== undefined ? utcSql(zonedInstant(date, time ?? '00:00', source.timeZone)) : null;
    board.addComment(task, cell('コメント投稿者').trim(), cell('コメント投稿内容').trim(), created);
  }
  if (unmatched > 0) board.warnings.push(`コメント ${unmatched} 件は、同じリスト名・タスク名のタスクが無いため取り込みません`);
  board.warnings.push('新エクスポート CSV の読み取りは、Jooto のヘルプの列定義に合わせたもので、実物では確かめていません');
  return board.snapshot('new_csv', source.boardName, source.fingerprint);
}
