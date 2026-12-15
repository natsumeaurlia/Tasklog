import { createHash } from 'node:crypto';
import * as v from 'valibot';
import { UsageError } from '../../../spec/client.ts';
import { isCalendarDate, utcSql, zonedDate } from '../../../importers/jooto/model.ts';
import type { JBoard, JChecklist, JComment, JDate, JTask, JUser } from '../../../importers/jooto/model.ts';
import type { JootoApi } from './api-client.ts';
import type { JootoSource } from './source.ts';

// Fields consumed from https://www.jooto.com/api/reference/request/ (v1).
const id = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const text = v.nullish(v.string());
const status = v.picklist(['to_do', 'in_progress', 'done', 'cancel', 'pending']);
const user = { id, name: v.string(), display_name: text, email: v.string() };
const role = v.picklist(['administrator', 'account_administrator', 'staff', 'guest', 'viewer']);
const board = v.object({ id, title: v.string(), description: text, archived: v.boolean() });
const member = v.object({
  ...user,
  role: v.nullish(v.picklist(['owner', 'member', 'sub_member', 'non_member', 'viewer'])),
  organization_role: v.nullish(role),
});
const list = v.object({
  id,
  name: v.string(),
  order: v.nullish(v.number()),
  color: text,
  archived: v.boolean(),
  auto_task_status: v.nullish(status),
});
const category = v.object({ id, board_id: id, name: v.string(), color: text });
const dates = { start_date_time: text, deadline_date_time: text };
const task = v.object({
  id,
  task_number: id,
  board_id: id,
  list_id: id,
  name: v.string(),
  description: text,
  status,
  creator_id: id,
  assigned_user_ids: v.nullish(v.array(id)),
  categories: v.nullish(v.array(category)),
  effort: text,
  actual: text,
  archived: v.boolean(),
  created_at: v.string(),
  updated_at: v.string(),
  ...dates,
});
const checklist = v.object({ id, title: v.string(), task_id: id });
const item = v.object({ id, content: v.string(), checked: v.nullish(v.boolean()), assigned_user_ids: v.array(id), ...dates });
const fileId = v.union([id, v.pipe(v.string(), v.regex(/^[1-9]\d*$/))]);
const attachment = v.object({
  id,
  board_id: fileId,
  task_id: fileId,
  comment_id: v.nullish(v.union([fileId, v.literal('')])),
  owner_id: v.nullish(v.union([fileId, v.literal('')])),
  name: text,
  content_type: text,
  size: v.union([v.pipe(v.string(), v.regex(/^\d+$/)), v.pipe(v.number(), v.safeInteger(), v.minValue(0))]),
  uploaded_at: v.string(),
});
const comment = v.object({
  id,
  task_id: id,
  content: v.string(),
  created_at: v.string(),
  attachments: v.array(attachment),
  sender: v.nullish(v.object({ id, name: v.string(), display_name: text })),
});
type FileRow = v.InferOutput<typeof attachment>;
type BoardRow = v.InferOutput<typeof board>;

function instant(raw: string): Date {
  const date = new Date(raw);
  if (!isCalendarDate(raw.slice(0, 10)) || !/(?:Z|[+-]\d\d:\d\d)$/i.test(raw) || !Number.isFinite(date.getTime()))
    throw new UsageError('Jooto API の日時を読み取れません');
  return date;
}

const asDate = (value: string | null | undefined, zone: string): JDate => {
  if (!value) return null;
  return isCalendarDate(value) ? { date: value, time: null } : zonedDate(instant(value), zone);
};

function hours(value: string | null | undefined): number | null {
  if (!value?.trim()) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) throw new UsageError('Jooto API の予定または実績を数値として読み取れません');
  return numeric;
}

const userKey = (n: number | string) => `u${n}`;
const badLink = () => new UsageError('Jooto API のプロジェクト・タスク・コメント・添付の対応を確認できません');

async function checklists(api: JootoApi, taskId: number, zone: string): Promise<JChecklist[]> {
  const results: JChecklist[] = [];
  for (const row of await api.list(`tasks/${taskId}/checklists`, checklist)) {
    if (row.task_id !== taskId) throw badLink();
    const items = await api.list(`checklists/${row.id}/items`, item);
    results.push({
      title: row.title,
      items: items.map((i) => ({
        content: i.content,
        checked: i.checked ?? null,
        assignee_keys: i.assigned_user_ids.map(userKey),
        start: asDate(i.start_date_time, zone),
        deadline: asDate(i.deadline_date_time, zone),
      })),
    });
  }
  return results;
}

async function comments(api: JootoApi, taskId: number, files: Map<number, FileRow> | null): Promise<JComment[]> {
  const rows = await api.list(`tasks/${taskId}/comments`, comment);
  return rows.map((row) => {
    if (row.task_id !== taskId) throw badLink();
    if (files)
      for (const file of row.attachments) {
        if (Number(file.task_id) !== taskId || Number(file.comment_id) !== row.id) throw badLink();
        const prev = files.get(file.id);
        if (prev && (Number(prev.task_id) !== taskId || Number(prev.comment_id) !== row.id)) throw badLink();
        files.set(file.id, file);
      }
    return {
      key: `cm${row.id}`,
      author_key: row.sender ? userKey(row.sender.id) : null,
      author_name: row.sender?.display_name || row.sender?.name || '',
      body: row.content,
      created_at: utcSql(instant(row.created_at)),
      attachment_keys: files ? row.attachments.map((f) => `a${f.id}`) : [],
    };
  });
}

interface ApiOptions {
  timeZone: string;
  comments: boolean;
  attachments: boolean;
  trackProgress?: boolean;
}

async function readBoard(
  api: JootoApi,
  head: BoardRow,
  options: ApiOptions,
  users: Map<number, JUser>,
  sizes: Map<string, number>
): Promise<JBoard> {
  const base = `boards/${head.id}`;
  const members = await api.list(`${base}/users`, member);
  for (const m of members) {
    if (!users.has(m.id))
      users.set(m.id, {
        key: userKey(m.id),
        name: m.name,
        display_name: m.display_name ?? '',
        email: m.email,
        org_role: m.organization_role ?? 'guest',
      });
  }
  const lists = [...(await api.list(`${base}/lists`, list, false)), ...(await api.list(`${base}/lists`, list, true))];
  const labels = await api.list(`${base}/categories`, category);
  const rows = [...(await api.list(`${base}/tasks`, task, false)), ...(await api.list(`${base}/tasks`, task, true))];
  const listIds = new Set(lists.map((l) => l.id));
  const labelIds = new Set(labels.map((l) => l.id));
  if (listIds.size !== lists.length || labels.some((l) => l.board_id !== head.id)) throw badLink();
  const files = options.attachments ? new Map((await api.list(`${base}/attachments`, attachment)).map((f) => [f.id, f])) : null;
  const tasks = new Map<number, JTask>();
  const numbers = new Set<number>();
  for (const row of rows) {
    if (
      row.board_id !== head.id ||
      !listIds.has(row.list_id) ||
      tasks.has(row.id) ||
      numbers.has(row.task_number) ||
      row.categories?.some((c) => c.board_id !== head.id || !labelIds.has(c.id))
    )
      throw badLink();
    numbers.add(row.task_number);
    tasks.set(row.id, {
      key: `t${row.id}`,
      number: row.task_number,
      list_key: `l${row.list_id}`,
      title: row.name,
      description: row.description ?? '',
      status: row.status,
      start: asDate(row.start_date_time, options.timeZone),
      deadline: asDate(row.deadline_date_time, options.timeZone),
      effort: hours(row.effort),
      actual: hours(row.actual),
      archived: row.archived,
      creator_key: userKey(row.creator_id),
      label_keys: (row.categories ?? []).map((l) => `c${l.id}`),
      assignee_keys: (row.assigned_user_ids ?? []).map(userKey),
      follower_keys: [],
      created_at: utcSql(instant(row.created_at)),
      updated_at: utcSql(instant(row.updated_at)),
      checklists: await checklists(api, row.id, options.timeZone),
      comments: options.comments ? await comments(api, row.id, files) : [],
      attachments: [],
    });
  }
  for (const f of files?.values() ?? []) {
    const target = tasks.get(Number(f.task_id));
    const size = Number(f.size);
    if (Number(f.board_id) !== head.id || !target || !Number.isSafeInteger(size)) throw badLink();
    const locator = String(f.id);
    sizes.set(locator, size);
    target.attachments.push({
      key: `a${locator}`,
      locator,
      file_name: f.name || `添付 ${locator}`,
      size,
      content_type: f.content_type ?? null,
      uploaded_at: utcSql(instant(f.uploaded_at)),
      owner_key: f.owner_id ? userKey(f.owner_id) : null,
      comment_key: f.comment_id ? `cm${f.comment_id}` : null,
    });
  }
  return {
    key: `b${head.id}`,
    title: head.title,
    description: head.description ?? '',
    archived: head.archived,
    members: members.map((m) => ({ user_key: userKey(m.id), role: m.role ?? 'viewer' })),
    lists: lists.map((l, i) => ({
      key: `l${l.id}`,
      name: l.name,
      position: l.order ?? i,
      color: l.color ?? null,
      auto_status: l.auto_task_status ?? null,
      archived: l.archived,
    })),
    labels: labels.map((l, i) => ({ key: `c${l.id}`, name: l.name, color: l.color ?? null, position: i })),
    tasks: [...tasks.values()],
  };
}

/** Read the catalogue first. For a push, finish the selected projects before the first Tasklog write. */
export async function openApiSource(api: JootoApi, options: ApiOptions): Promise<JootoSource> {
  const heads = await api.list('boards', board);
  const cache = new Map<string, JBoard>();
  const sizes = new Map<string, number>();
  const meta: JootoSource['meta'] = {
    source: { kind: 'api', id: 'jooto:api:v1', has_ids: true, fingerprint: '' },
    organization: null,
    users: [],
    warnings: [],
  };
  return {
    label: 'Jooto API v1',
    meta,
    boards: heads.map((h) => ({ key: `b${h.id}`, title: h.title, archived: h.archived })),
    notes: ['API から移していないもの: アクティビティ（履歴）、フォロー、タスクの手動の並び順'],
    async loadSelected(keys) {
      const users = new Map<number, JUser>();
      // A retry after an edit to a title or a comment must still find the original import.
      // The record is scoped by organization, then by board ID and destination key.
      const organization = options.trackProgress ? await api.organizationId() : undefined;
      if (options.trackProgress && organization === undefined)
        meta.warnings.push('Jooto の組織 ID を取得できないため、元のデータが変わると添付の再開ができません');
      const hash = createHash('sha256').update('jooto-api-v1');
      for (const head of heads) {
        const key = `b${head.id}`;
        if (!keys.includes(key)) continue;
        const result = await readBoard(api, head, options, users, sizes);
        cache.set(key, result);
        if (organization === undefined) hash.update(JSON.stringify(result));
      }
      meta.users = [...users.values()];
      meta.source.fingerprint = hash
        .update(organization === undefined ? JSON.stringify(meta.users) : `:organization:${organization}`)
        .digest('hex');
    },
    async readBoard(key) {
      const result = cache.get(key);
      if (!result) throw badLink();
      return result;
    },
    files: {
      async read(locator, start = 0, end = 25 * 1024 * 1024 + 1) {
        const size = sizes.get(locator);
        if (size === undefined) throw badLink();
        return (await api.download(locator, size, end)).subarray(start, end);
      },
    },
    close() {
      cache.clear();
      sizes.clear();
      return Promise.resolve();
    },
  };
}
