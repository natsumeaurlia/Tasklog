import { parseCsvRows } from '../csv.ts';
import { detectHeader, headerName } from './detect.ts';
import { restoreEmoji } from './emoji.ts';
import { SnapshotUsers, zonedDate } from './model.ts';
import type { JBoard, JChecklist, JDate, JLabel, JList, JTask, JootoSnapshot } from './model.ts';

export interface CsvSource {
  /** The project name, which is also the key of the board. */
  boardName: string;
  text: string;
  /** SHA-256 of the file, in hex. */
  fingerprint: string;
  timeZone: string;
}

/** The project name in a file name the old export gives, `YYYY-MM-DD_HHMMSS_<name>.csv`, or the name without its extension. */
export function boardNameFromFileName(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.csv$/i, '');
  return /^\d{4}-\d{2}-\d{2}_\d{6}_(.+)$/.exec(base)?.[1] ?? base;
}

// The old export escapes these Markdown characters with a backslash; any other backslash is the user's own.
const ESCAPED = /\\([\\`*_{}[\]()#+\-.!>~|])/g;

export const unescapeMarkdown = (text: string): string => text.replace(ESCAPED, '$1');

/** A cell of the old export split at `, `. */
export const splitList = (cell: string): string[] =>
  cell
    .split(', ')
    .map((part) => part.trim())
    .filter(Boolean);

/**
 * A start date or deadline of the old export: `YYYY-MM-DD` for a date alone, ISO 8601 with an offset for a date
 * and time. The instant is read on the calendar of the time zone, so `+09:00` read in `Asia/Tokyo` stays as written.
 */
export function parseOldDate(cell: string, timeZone: string): JDate | undefined {
  const value = cell.trim();
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return { date: value, time: null };
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return undefined;
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? undefined : zonedDate(instant, timeZone);
}

/** A comment cell: `<author>: <body>`. Without `: ` the whole cell is the body and the author is unknown. */
export function splitComment(cell: string): { author: string | null; body: string } {
  const at = cell.indexOf(': ');
  if (at === -1) return { author: null, body: restoreEmoji(cell.trim()) };
  return { author: cell.slice(0, at).trim() || null, body: restoreEmoji(cell.slice(at + 2).trim()) };
}

const COLUMNS = [
  'リスト',
  'タスク番号',
  'タスク名',
  '説明',
  'ラベル',
  '担当者',
  '開始日',
  '締切日',
  'チェックリスト',
  'チェックリスト項目',
  'コメント',
] as const;
type Column = (typeof COLUMNS)[number];

/**
 * Reads the old CSV export of one project. A row with a task number starts a task; the rows after it only add
 * checklist items and comments. An item belongs to the checklist named last. The export leaves out statuses,
 * attachments, item completion, comment times, archived data and Jooto ids, so those are null or empty.
 */
export function readOldCsv(source: CsvSource): JootoSnapshot {
  const rows = parseCsvRows(source.text);
  const header = rows.at(0);
  if (!header || detectHeader(header) !== 'old')
    throw new Error('Jooto の旧エクスポート CSV ではありません（1 列目が「リスト」、2 列目が「タスク番号」）');
  const index = new Map(header.map((cell, i) => [headerName(cell), i]));
  const cell = (row: string[], column: Column): string => {
    const at = index.get(column);
    return at === undefined ? '' : (row[at] ?? '');
  };

  const warnings: string[] = [];
  const users = new SnapshotUsers();
  const lists = new Map<string, JList>();
  const labels = new Map<string, JLabel>();
  const tasks: JTask[] = [];
  const taskKeys = new Set<string>();
  let task: JTask | null = null;
  let checklist: JChecklist | null = null;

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
  const date = (row: string[], column: Column, line: number): JDate => {
    const parsed = parseOldDate(cell(row, column), source.timeZone);
    if (parsed !== undefined) return parsed;
    warnings.push(`${line} 行目: ${column}「${cell(row, column)}」を日付として読めないため空にしました`);
    return null;
  };

  rows.slice(1).forEach((row, i) => {
    const line = i + 2;
    if (row.every((value) => value.trim() === '')) return;
    const numberText = cell(row, 'タスク番号').trim();
    if (numberText) {
      const number = Number(numberText);
      let key = `#${numberText}`;
      if (!Number.isInteger(number) || number <= 0) warnings.push(`${line} 行目: タスク番号「${numberText}」が正の整数ではありません`);
      for (let n = 2; taskKeys.has(key); n++) key = `#${numberText}~${n}`;
      if (key !== `#${numberText}`)
        warnings.push(`${line} 行目: タスク番号 ${numberText} が重複しているため、別のタスクとして番号を振り直します`);
      taskKeys.add(key);
      const labelCell = cell(row, 'ラベル').trim();
      task = {
        key,
        number: key === `#${numberText}` && Number.isInteger(number) && number > 0 ? number : null,
        list_key: listKey(cell(row, 'リスト').trim()),
        title: cell(row, 'タスク名').trim(),
        description: unescapeMarkdown(cell(row, '説明')),
        status: null,
        start: date(row, '開始日', line),
        deadline: date(row, '締切日', line),
        effort: null,
        actual: null,
        archived: false,
        label_keys: labelCell === '指定なし' ? [] : splitList(labelCell).map(labelKey),
        assignee_keys: splitList(cell(row, '担当者')).map((name) => users.byName(name)),
        follower_keys: [],
        creator_key: null,
        created_at: null,
        updated_at: null,
        checklists: [],
        comments: [],
        attachments: [],
      };
      tasks.push(task);
      checklist = null;
    }
    if (!task) {
      warnings.push(`${line} 行目: タスク番号のある行より前の続きの行を読み飛ばしました`);
      return;
    }

    const checklistName = cell(row, 'チェックリスト').trim();
    const item = cell(row, 'チェックリスト項目').trim();
    if (checklistName) {
      checklist = { title: checklistName, items: [] };
      task.checklists.push(checklist);
    }
    if (item) {
      if (!checklist) {
        checklist = { title: '', items: [] };
        task.checklists.push(checklist);
      }
      checklist.items.push({ content: item, checked: null, assignee_keys: [], start: null, deadline: null });
    }

    const comment = cell(row, 'コメント');
    if (comment.trim()) {
      const { author, body } = splitComment(comment);
      task.comments.push({
        key: `${task.key}/cm${task.comments.length + 1}`,
        author_key: author === null ? null : users.byName(author),
        author_name: author ?? '',
        body,
        created_at: null,
        attachment_keys: [],
      });
    }
  });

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
    source: { kind: 'old_csv', id: 'jooto:csv', has_ids: false, fingerprint: source.fingerprint },
    organization: null,
    users: users.all(),
    boards: [board],
    warnings,
  };
}
