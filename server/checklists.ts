import * as v from 'valibot';
import { DATE_TIME_PAIRS, isIssueDate, isTimeOfDay } from './time-of-day.ts';
import { INVALID_TIME_RANGE, reversedTimes, type IssueSchedule } from '../spec/issue-dates.ts';
import type { IssueChecklistItemRow, IssueChecklistRow, RequestBody } from './types.ts';

export type ChecklistItem = Pick<
  IssueChecklistItemRow,
  'id' | 'content' | 'checked' | 'assignee_id' | 'start_date' | 'due_date' | 'start_time' | 'due_time' | 'position'
> & { assignee_name: string | null; assignee_color: string | null };
export type Checklist = Pick<IssueChecklistRow, 'id' | 'title' | 'position'> & { items: ChecklistItem[] };

export type ChecklistJoinRow = {
  checklist_id: number;
  title: string;
  checklist_position: number;
  item_id: number | null;
  content: string | null;
  checked: number | null;
  assignee_id: number | null;
  assignee_name: string | null;
  assignee_color: string | null;
  start_date: string | null;
  due_date: string | null;
  start_time: string | null;
  due_time: string | null;
  item_position: number | null;
};

/** For a query whose `page` CTE holds the issue ids. */
export const CHECKLIST_COUNTS_JOIN = `LEFT JOIN (
  SELECT cl.issue_id, COUNT(*) AS checklist_total, SUM(ci.checked) AS checklist_done
    FROM issue_checklists cl JOIN issue_checklist_items ci ON ci.checklist_id = cl.id
    WHERE cl.issue_id IN (SELECT id FROM page) GROUP BY cl.issue_id
) clc ON clc.issue_id = i.id`;
export const CHECKLIST_COUNT_COLUMNS =
  'COALESCE(clc.checklist_total, 0) AS checklist_total, COALESCE(clc.checklist_done, 0) AS checklist_done';

const INVALID_TIME_MSG = '時刻は HH:MM の形式で入力してください（例: 09:30）';
const CHECKLIST_SELECT = `cl.id AS checklist_id, cl.title, cl.position AS checklist_position,
  it.id AS item_id, it.content, it.checked, it.assignee_id, u.name AS assignee_name,
  u.avatar_color AS assignee_color, it.start_date, it.due_date, it.start_time, it.due_time, it.position AS item_position`;

export function settleItemTimes(
  set: Partial<Record<'start_date' | 'due_date' | 'start_time' | 'due_time', string>>,
  current: IssueSchedule = {}
): { error: null } | { error: string; code: 'TIME_WITHOUT_DATE' | 'INVALID_TIME_RANGE' } {
  let touched = false;
  for (const { date, time, label } of DATE_TIME_PAIRS) {
    if (set[date] === undefined && set[time] === undefined) continue;
    touched = true;
    if (!(set[date] ?? current[date])) {
      if (set[time]) return { error: `${label}時刻を付けるには${label}日を入力してください`, code: 'TIME_WITHOUT_DATE' };
      set[time] = '';
    }
  }
  if (touched && reversedTimes({ ...current, ...set })) return { error: INVALID_TIME_RANGE, code: 'INVALID_TIME_RANGE' };
  return { error: null };
}

export function checklistsStatement(db: D1Database, issueId: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT ${CHECKLIST_SELECT}
       FROM issue_checklists cl
       LEFT JOIN issue_checklist_items it ON it.checklist_id = cl.id
       LEFT JOIN users u ON u.id = it.assignee_id
       WHERE cl.issue_id = ?
       ORDER BY cl.position, cl.id, it.position, it.id`
    )
    .bind(issueId);
}

export function projectChecklistsStatement(db: D1Database, projectId: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT i.issue_key, ${CHECKLIST_SELECT}
       FROM issue_checklists cl JOIN issues i ON i.id = cl.issue_id
       LEFT JOIN issue_checklist_items it ON it.checklist_id = cl.id LEFT JOIN users u ON u.id = it.assignee_id
       WHERE i.project_id = ? ORDER BY i.key_id, cl.position, cl.id, it.position, it.id`
    )
    .bind(projectId);
}

const toItem = (r: ChecklistJoinRow): ChecklistItem => ({
  id: r.item_id!,
  content: r.content ?? '',
  checked: r.checked ?? 0,
  assignee_id: r.assignee_id,
  assignee_name: r.assignee_name,
  assignee_color: r.assignee_color,
  start_date: r.start_date ?? '',
  due_date: r.due_date ?? '',
  start_time: r.start_time ?? '',
  due_time: r.due_time ?? '',
  position: r.item_position ?? 0,
});

function groupChecklists(rows: readonly (ChecklistJoinRow & { issue_key?: string })[]) {
  const byIssue = new Map<string, Checklist[]>();
  const lists = new Map<number, Checklist>();
  for (const r of rows) {
    let list = lists.get(r.checklist_id);
    if (!list) {
      list = { id: r.checklist_id, title: r.title, position: r.checklist_position, items: [] };
      lists.set(r.checklist_id, list);
      if (r.issue_key) {
        const arr = byIssue.get(r.issue_key) ?? [];
        arr.push(list);
        byIssue.set(r.issue_key, arr);
      }
    }
    if (r.item_id !== null) list.items.push(toItem(r));
  }
  return { checklists: [...lists.values()], byIssue };
}

export const checklistsFromResult = (res: D1Result): Checklist[] => groupChecklists(res.results as ChecklistJoinRow[]).checklists;
export const projectChecklistsFromResult = (res: D1Result): Map<string, Checklist[]> =>
  groupChecklists(res.results as (ChecklistJoinRow & { issue_key: string })[]).byIssue;

export async function readChecklists(db: D1Database, issueId: number): Promise<Checklist[]> {
  return checklistsFromResult(await checklistsStatement(db, issueId).all());
}

export async function batchWithChecklists(db: D1Database, issueId: number, writeStmt: D1PreparedStatement) {
  const [res, listRes] = await db.batch([writeStmt, checklistsStatement(db, issueId)]);
  return { changes: res.meta.changes, lastRowId: res.meta.last_row_id, checklists: checklistsFromResult(listRes) };
}

export const findChecklistItem = (checklists: readonly Checklist[], itemId: number): ChecklistItem | null =>
  checklists.flatMap((list) => list.items).find((it) => it.id === itemId) ?? null;

type Parsed<T> = { error: string; code: 'ERROR' | 'INVALID_TIME'; value?: undefined } | { error: null; value: T };
function parsed<S extends v.GenericSchema>(schema: S, input: unknown): Parsed<v.InferOutput<S>> {
  const result = v.safeParse(schema, input);
  if (result.success) return { error: null, value: result.output };
  const message = result.issues[0].message;
  return { error: message, code: message === INVALID_TIME_MSG ? 'INVALID_TIME' : 'ERROR' };
}

const trimmed = (msg: string) =>
  v.pipe(
    v.unknown(),
    v.transform((val) => (val == null ? '' : typeof val === 'string' ? val.trim() : null)),
    v.string(msg)
  );
const Title = v.pipe(
  trimmed('チェックリスト名を入力してください'),
  v.nonEmpty('チェックリスト名を入力してください'),
  v.maxLength(255, 'チェックリスト名は255文字以内で入力してください')
);
const Content = v.pipe(
  trimmed('項目の内容を入力してください'),
  v.nonEmpty('項目の内容を入力してください'),
  v.maxLength(1000, '項目の内容は1000文字以内で入力してください')
);
const dateOf = (label: string) => {
  const msg = `${label}には YYYY-MM-DD 形式の日付を入力してください`;
  return v.pipe(
    trimmed(msg),
    v.check((date) => date === '' || isIssueDate(date), msg)
  );
};
const Time = v.pipe(
  v.unknown(),
  v.transform((val) => (val === null ? '' : val)),
  v.string(INVALID_TIME_MSG),
  v.check((val) => val === '' || isTimeOfDay(val), INVALID_TIME_MSG)
);
const Checked = v.pipe(
  v.unknown(),
  v.transform((val) => {
    if (typeof val === 'boolean') return val ? 1 : 0;
    if (val === 0 || val === 1) return val;
    if (typeof val === 'string') {
      const s = val.trim().toLowerCase();
      if (s === 'true' || s === '1') return 1;
      if (s === 'false' || s === '0') return 0;
    }
    return null;
  }),
  v.number('完了状態には true または false を指定してください')
);
const Position = v.message(
  v.pipe(
    v.unknown(),
    v.transform((raw) => (typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN)),
    v.integer(),
    v.minValue(0)
  ),
  '並び順には 0 以上の整数を指定してください'
);
const Assignee = v.pipe(
  v.unknown(),
  v.transform((raw) =>
    raw === null || raw === '' || raw === 0 || raw === '0' ? null : typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN
  ),
  v.nullable(v.message(v.pipe(v.number(), v.integer(), v.minValue(1)), '担当者のIDが正しくありません'))
);

const ChecklistPatch = v.partial(v.object({ title: Title, position: Position }));
const ItemPatch = v.partial(
  v.object({
    content: Content,
    checked: Checked,
    start_date: dateOf('開始日'),
    due_date: dateOf('期限日'),
    start_time: Time,
    due_time: Time,
    position: Position,
    assignee_id: Assignee,
  })
);
const NewItem = v.object({ ...ItemPatch.entries, content: v.optional(Content, '') });

export const parseChecklistTitle = (body: RequestBody) => parsed(Title, body.title);
export const parseChecklistPatch = (body: RequestBody) => parsed(ChecklistPatch, body);
export const parseChecklistItemFields = (body: RequestBody, requireContent: boolean) => parsed(requireContent ? NewItem : ItemPatch, body);

export interface NormalizedImportChecklist {
  title: string;
  position: number;
  items: {
    content: string;
    checked: number;
    assignee_ref: unknown;
    start_date: string;
    due_date: string;
    start_time: string;
    due_time: string;
    position: number;
  }[];
}

export function parseImportedChecklists(raw: unknown): NormalizedImportChecklist[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('チェックリストの形式が正しくありません');
  return raw.map((cl, clIdx) => {
    if (!cl || typeof cl !== 'object') throw new Error('チェックリストの形式が正しくありません');
    const c = cl as RequestBody;
    const title = parseChecklistTitle(c);
    if (title.error !== null) throw new Error(title.error);
    const pos = c.position === undefined ? { error: null, value: clIdx } : parsed(Position, c.position);
    if (pos.error !== null) throw new Error(pos.error);
    if (c.items !== undefined && !Array.isArray(c.items)) throw new Error('チェックリスト項目の形式が正しくありません');
    const items = (Array.isArray(c.items) ? c.items : []).map((rawIt, itIdx) => {
      if (!rawIt || typeof rawIt !== 'object') throw new Error('チェックリスト項目の形式が正しくありません');
      const it = rawIt as RequestBody;
      const fields = parsed(NewItem, {
        content: it.content,
        checked: it.checked === undefined ? 0 : it.checked,
        start_date: it.start_date === undefined ? '' : it.start_date,
        due_date: it.due_date === undefined ? '' : it.due_date,
        start_time: it.start_time === undefined ? '' : it.start_time,
        due_time: it.due_time === undefined ? '' : it.due_time,
        position: it.position === undefined ? itIdx : it.position,
      });
      if (fields.error !== null) throw new Error(fields.error);
      const times = settleItemTimes(fields.value);
      if (times.error !== null) throw new Error(times.error);
      return {
        content: fields.value.content,
        checked: fields.value.checked ?? 0,
        assignee_ref: it.assignee_ref,
        start_date: fields.value.start_date ?? '',
        due_date: fields.value.due_date ?? '',
        start_time: fields.value.start_time ?? '',
        due_time: fields.value.due_time ?? '',
        position: fields.value.position ?? itIdx,
      };
    });
    return { title: title.value, position: pos.value, items };
  });
}

export const ASSIGNABLE_USER_SQL =
  "EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND (u.role = 'admin' OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ? AND pm.user_id = u.id)))";

export function isAssignableUserStatement(db: D1Database, projectId: number, userId: number): D1PreparedStatement {
  return db.prepare(`SELECT 1 AS ok WHERE ${ASSIGNABLE_USER_SQL}`).bind(userId, projectId);
}

export function assignments(
  set: Record<string, string | number | null | undefined>,
  clauses: Partial<Record<string, string>> = {}
): { sql: string; values: (string | number | null)[] } {
  const cols = Object.keys(set).filter((col) => set[col] !== undefined);
  return { sql: cols.map((col) => clauses[col] ?? `${col} = ?`).join(', '), values: cols.map((col) => set[col] as string | number | null) };
}
