/**
 * What a Jooto export holds, whatever it was read from: the organisation export ZIP, the old CSV export or the
 * new CSV export, or the public API. Every adapter fills this shape and knows nothing of Tasklog; `to-bundle.ts` maps it to Tasklog.
 * A value the source does not carry is null.
 */

export type JStatus = 'to_do' | 'in_progress' | 'done' | 'cancel' | 'pending';
/** A date and time on the calendar of `--timezone`. A date given without a time has `time: null`. */
export type JDate = { date: string /* YYYY-MM-DD */; time: string | null /* HH:MM */ } | null;
export type JSourceKind = 'org_zip' | 'old_csv' | 'new_csv' | 'api';

export interface JootoSnapshot {
  source: { kind: JSourceKind; id: string; has_ids: boolean; fingerprint: string };
  organization: { name: string } | null;
  users: JUser[];
  boards: JBoard[];
  warnings: string[];
}
export interface JUser {
  key: string;
  name: string;
  display_name: string;
  email: string;
  org_role: 'administrator' | 'account_administrator' | 'staff' | 'guest' | 'viewer' | null;
}
export interface JBoardMember {
  user_key: string;
  role: 'owner' | 'member' | 'sub_member' | 'non_member' | 'viewer';
}
export interface JBoard {
  key: string;
  title: string;
  description: string;
  archived: boolean;
  members: JBoardMember[];
  lists: JList[];
  labels: JLabel[];
  tasks: JTask[];
}
export interface JList {
  key: string;
  name: string;
  position: number;
  color: string | null;
  auto_status: JStatus | null;
  archived: boolean;
}
export interface JLabel {
  key: string;
  name: string;
  color: string | null;
  position: number;
}
export interface JTask {
  key: string;
  number: number | null;
  list_key: string;
  title: string;
  description: string;
  status: JStatus | null;
  start: JDate;
  deadline: JDate;
  effort: number | null;
  actual: number | null;
  archived: boolean;
  label_keys: string[];
  assignee_keys: string[];
  follower_keys: string[];
  creator_key: string | null;
  /** UTC, `YYYY-MM-DD HH:MM:SS`. */
  created_at: string | null;
  /** UTC, `YYYY-MM-DD HH:MM:SS`. */
  updated_at: string | null;
  checklists: JChecklist[];
  comments: JComment[];
  attachments: JAttachment[];
}
export interface JChecklistItem {
  content: string;
  checked: boolean | null;
  assignee_keys: string[];
  start: JDate;
  deadline: JDate;
}
export interface JChecklist {
  title: string;
  items: JChecklistItem[];
}
export interface JComment {
  key: string;
  author_key: string | null;
  author_name: string;
  body: string;
  /** UTC, `YYYY-MM-DD HH:MM:SS`. */
  created_at: string | null;
  attachment_keys: string[];
}
export interface JAttachment {
  key: string;
  file_name: string;
  content_type: string | null;
  size: number | null;
  /** UTC, `YYYY-MM-DD HH:MM:SS`. */
  uploaded_at: string | null;
  owner_key: string | null;
  comment_key: string | null;
  /** Where the file is inside the export: a path in the ZIP or the unpacked folder. Null when the export holds no file. */
  locator: string | null;
}

export const DEFAULT_TIMEZONE = 'Asia/Tokyo';

const STATUS_NAMES: Readonly<Record<JStatus, string>> = {
  to_do: '未着手',
  in_progress: '進行中',
  done: '完了',
  cancel: '中止',
  pending: '保留',
};

/** The Japanese name Jooto shows for a status. */
export const statusName = (status: JStatus): string => STATUS_NAMES[status];

/** The status a Japanese status name stands for, or null when it names none. */
export function statusFromName(name: string): JStatus | null {
  const found = Object.entries(STATUS_NAMES).find(([, label]) => label === name.trim());
  return found ? (found[0] as JStatus) : null;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Whether the runtime knows the IANA time zone name. */
export function isTimeZone(name: string): boolean {
  try {
    formatterFor(name);
    return true;
  } catch (err) {
    if (err instanceof RangeError) return false;
    throw err;
  }
}

/** Reject dates that JavaScript would silently roll into the next month. */
export function isCalendarDate(date: string): boolean {
  const instant = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === date;
}

const SV_DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

/** The date and time an instant falls on in a time zone. */
export function zonedDate(instant: Date, timeZone: string): { date: string; time: string } {
  const formatter = formatterFor(timeZone);
  const formatted = formatter.format(instant);
  if (SV_DATE_TIME.test(formatted)) return { date: formatted.slice(0, 10), time: formatted.slice(11, 16) };
  let year = '';
  let month = '';
  let day = '';
  let hour = '';
  let minute = '';
  for (const part of formatter.formatToParts(instant)) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
    else if (part.type === 'hour') hour = part.value;
    else if (part.type === 'minute') minute = part.value;
  }
  return { date: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

/** The instant a wall-clock date and time (`YYYY-MM-DD`, `HH:MM`) names in a time zone. */
export function zonedInstant(date: string, time: string, timeZone: string): Date {
  const wall = Date.parse(`${date}T${time}:00Z`);
  let instant = wall;
  // The zone's offset can differ on either side of the guess (daylight saving), so the guess is corrected twice.
  for (let step = 0; step < 2; step++) {
    const shown = zonedDate(new Date(instant), timeZone);
    instant += wall - Date.parse(`${shown.date}T${shown.time}:00Z`);
  }
  return new Date(instant);
}

/** An instant as UTC `YYYY-MM-DD HH:MM:SS`, the form Tasklog stores. */
export function utcSql(instant: Date): string {
  return instant.toISOString().slice(0, 19).replace('T', ' ');
}

type CsvLeavesOut = 'archived' | 'follower_keys' | 'creator_key' | 'created_at' | 'updated_at' | 'checklists' | 'comments' | 'attachments';

/**
 * The one board a CSV is read into. A CSV knows people, lists and labels only by name, so each name becomes one entry
 * keyed by it (`name:`, `list:`, `label:`), numbered in the order it first appears.
 */
export class CsvBoard {
  readonly warnings: string[] = [];
  readonly tasks: JTask[] = [];
  private readonly users = new Map<string, JUser>();
  private readonly lists = new Map<string, JList>();
  private readonly labels = new Map<string, JLabel>();
  private readonly taskKeys = new Set<string>();

  readonly user = (name: string): string => {
    const key = `name:${name}`;
    if (!this.users.has(key)) this.users.set(key, { key, name, display_name: name, email: '', org_role: null });
    return key;
  };

  readonly list = (name: string): string => {
    const key = `list:${name}`;
    if (!this.lists.has(key))
      this.lists.set(key, { key, name, position: this.lists.size + 1, color: null, auto_status: null, archived: false });
    return key;
  };

  readonly label = (name: string): string => {
    const key = `label:${name}`;
    if (!this.labels.has(key)) this.labels.set(key, { key, name, color: null, position: this.labels.size + 1 });
    return key;
  };

  /** `key`, or when a task has it the first of `numbered(2)`, `numbered(3)`... that none has, kept for a new task. */
  taskKey(key: string, numbered: (n: number) => string): string {
    let free = key;
    for (let n = 2; this.taskKeys.has(free); n++) free = numbered(n);
    this.taskKeys.add(free);
    return free;
  }

  /** Adds a task with none of what a CSV leaves out: archiving, followers, creator, times and files. */
  addTask(fields: Omit<JTask, CsvLeavesOut>): JTask {
    const task = {
      ...fields,
      archived: false,
      follower_keys: [],
      creator_key: null,
      created_at: null,
      updated_at: null,
      checklists: [],
      comments: [],
      attachments: [],
    };
    this.tasks.push(task);
    return task;
  }

  addComment(task: JTask, author: string | null, body: string, created_at: string | null): void {
    task.comments.push({
      key: `${task.key}/cm${task.comments.length + 1}`,
      author_key: author ? this.user(author) : null,
      author_name: author ?? '',
      body,
      created_at,
      attachment_keys: [],
    });
  }

  snapshot(kind: 'old_csv' | 'new_csv', name: string, fingerprint: string): JootoSnapshot {
    // CSV has no membership list. Only assignments imply participation, not a past comment.
    const assigned = new Set(
      this.tasks.flatMap((task) => [
        ...task.assignee_keys,
        ...task.checklists.flatMap((list) => list.items.flatMap((item) => item.assignee_keys)),
      ])
    );
    const board: JBoard = {
      key: name,
      title: name,
      description: '',
      archived: false,
      members: [...assigned].map((user_key) => ({ user_key, role: 'member' })),
      lists: [...this.lists.values()],
      labels: [...this.labels.values()],
      tasks: this.tasks,
    };
    return {
      source: { kind, id: 'jooto:csv', has_ids: false, fingerprint },
      organization: null,
      users: [...this.users.values()],
      boards: [board],
      warnings: this.warnings,
    };
  }
}
