import type { CloudContext } from 'void';
import {
  buildPeopleSyncStatements,
  currentIssuePeopleStatements,
  formatUserNames,
  hydrateIssuesWithPeople,
  loadUserNameMap,
  parseCurrentIssuePeople,
  parsePeopleInput,
  sameIdList,
  validatePeopleMembership,
} from './assignees.ts';
import type { CurrentIssuePeople, HydratedIssue, ParsedPeopleInput } from './assignees.ts';
import { requireAuth } from './auth.ts';
import {
  attachCategories,
  buildCategorySyncStatements,
  categoryHydrationStatement,
  parseCategoryIds,
  sameCategories,
} from './categories.ts';
import type { CategoryHydrationRow } from './categories.ts';
import { apiContext, rawParam } from './context.ts';
import { CONFLICT_MESSAGE, conflict, error, extractMentions, json, nextUpdatedAt, nowSql, parseBody, safeJsonParse } from './http.ts';
import { recordActivity, notifyUsersAndEmail, PRIORITIES, RESOLUTIONS } from './db.ts';
import type { BackgroundContext, WriteGuard } from './db.ts';
import { claimInlineAttachments } from './files.ts';
import { reindexIssue, touchIssueSearchUpdatedAt, upsertSearchIndex } from './jp-search.ts';
import { gatherIssueParticipants } from './notification-prefs.ts';
import { isGuestRole, isProjectGuest, parseBoolFlag, projectRole } from './projects.ts';
import { DATE_TIME_PAIRS, resolveTimes, timeSetSql } from './time-of-day.ts';
import type { TimeField } from './time-of-day.ts';
import { dispatchProjectWebhooks } from './webhooks.ts';
import type {
  AuthUser,
  CustomFieldRow,
  Env,
  IssueRow,
  IssueTypeRow,
  ProjectRow,
  RequestBody,
  StatusRow,
  UserRole,
  UserRow,
} from './types.ts';

export const PRIORITY_MAP: Record<number, string> = Object.fromEntries(PRIORITIES.map((p) => [p.id, p.name]));
export const RESOLUTION_MAP: Record<number, string> = Object.fromEntries(RESOLUTIONS.map((r) => [r.id, r.name]));

export interface ChangeLogEntry {
  field: keyof IssueRow | 'reviewer_ids' | 'ball_holder_id';
  label: string;
  old: unknown;
  new: unknown;
}

type NameRow = { name: string };

/** Custom field values of one issue, keyed by the custom field id as a string. */
export type CustomFieldValues = Partial<Record<string, string | number>>;

/**
 * Applies the `custom_fields` object of a request to `current` against the project's definitions:
 * an empty value clears the field, a value must fit the field's type and options, and every required
 * field must hold a value afterwards. Values of fields that no longer exist are dropped.
 */
export async function mergeCustomFields(
  db: D1Database,
  projectId: number,
  input: unknown,
  current: CustomFieldValues
): Promise<CustomFieldCheck> {
  const { results: fields } = await db
    .prepare('SELECT * FROM custom_fields WHERE project_id = ? ORDER BY display_order ASC, id ASC')
    .bind(projectId)
    .all<CustomFieldRow>();
  return checkCustomFields(fields, input, current);
}

type CustomFieldCheck =
  { values: CustomFieldValues; fields: CustomFieldRow[]; error: null } | { values: null; fields: null; error: string };

/** `mergeCustomFields` against definitions already loaded. */
export function checkCustomFields(fields: CustomFieldRow[], input: unknown, current: CustomFieldValues): CustomFieldCheck {
  const fail = (message: string) => ({ values: null, fields: null, error: message });
  const given = input ?? {};
  if (typeof given !== 'object' || Array.isArray(given))
    return fail('custom_fields はカスタム属性IDをキーにしたオブジェクトで指定してください');

  const merged: CustomFieldValues = {};
  for (const field of fields) {
    if (current[field.id] !== undefined) merged[field.id] = current[field.id];
  }
  for (const [key, raw] of Object.entries(given as Record<string, unknown>)) {
    const field = fields.find((f) => String(f.id) === key);
    if (!field) return fail(`このプロジェクトにないカスタム属性です: ${key}`);
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      delete merged[key];
      continue;
    }
    const text = String(raw).trim();
    if (field.field_type === 'number') {
      const n = Number(text);
      if (!Number.isFinite(n)) return fail(`「${field.name}」には数値を入力してください`);
      merged[key] = n;
    } else if (field.field_type === 'date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return fail(`「${field.name}」には YYYY-MM-DD 形式の日付を入力してください`);
      merged[key] = text;
    } else if (field.field_type === 'select') {
      const options: unknown[] = safeJsonParse(field.options_json, []);
      if (!options.map(String).includes(text)) return fail(`「${field.name}」の選択肢にない値です: ${text}`);
      merged[key] = text;
    } else {
      merged[key] = field.field_type === 'textarea' ? String(raw) : text;
    }
  }
  const missing = fields.find((f) => f.required && merged[f.id] === undefined);
  if (missing) return fail(`「${missing.name}」は必須です`);
  return { values: merged, fields, error: null };
}

/**
 * Why `parentId` cannot be the parent of an issue in the project (of `childId` when it exists), or null when it can:
 * the project must use parent and child issues, and the parent must be another issue of the same project
 * that is not itself a child of the issue.
 */
export async function parentIssueError(
  db: D1Database,
  projectId: number,
  parentId: number,
  childId: number | null
): Promise<string | null> {
  const [projRes, parentRes] = await db.batch([
    db.prepare('SELECT subtasking_enabled FROM projects WHERE id = ?').bind(projectId),
    db.prepare('SELECT id, project_id, parent_issue_id FROM issues WHERE id = ?').bind(parentId),
  ]);
  const project = projRes.results[0] as Pick<ProjectRow, 'subtasking_enabled'> | undefined;
  if (!project?.subtasking_enabled) return 'このプロジェクトでは親子課題を使用しない設定になっています';
  const parent = parentRes.results[0] as Pick<IssueRow, 'id' | 'project_id' | 'parent_issue_id'> | undefined;
  if (!parent || parent.project_id !== projectId) return '親課題には同じプロジェクトの課題を指定してください';
  if (childId !== null && (parent.id === childId || parent.parent_issue_id === childId))
    return 'この課題自身やその子課題は親課題にできません';
  return null;
}

const PROJECT_OWNED = [
  { field: 'status_id', table: 'statuses', label: '状態' },
  { field: 'issue_type_id', table: 'issue_types', label: '種別' },
  { field: 'milestone_id', table: 'milestones', label: 'マイルストーン' },
] as const;

/**
 * Why an issue of `projectId` cannot take what `body` names, or null: a status, type, category, or milestone must
 * belong to the project, and assignees, reviewers, and the ball holder must be able to open it. With `current`,
 * a value the issue already holds passes, so an issue whose member has since left the project can still be edited.
 */
async function issueReferenceError(
  db: D1Database,
  projectId: number,
  body: RequestBody,
  current: IssueRow | null,
  people: ParsedPeopleInput,
  currentPeople: CurrentIssuePeople | null,
  categoryIds: number[] | undefined,
  currentCategoryIds: readonly number[]
): Promise<string | null> {
  const checks: { stmt: D1PreparedStatement; message: string }[] = [];
  for (const { field, table, label } of PROJECT_OWNED) {
    const id = Number(body[field]) || null;
    if (id !== null && id !== current?.[field]) {
      checks.push({
        stmt: db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND project_id = ?`).bind(id, projectId),
        message: `${label}にはこのプロジェクトのものを指定してください`,
      });
    }
  }
  const newCategoryIds = (categoryIds ?? []).filter((id) => !currentCategoryIds.includes(id));
  if (newCategoryIds.length > 0) {
    // The query answers a row only when every named category is one of the project's.
    checks.push({
      stmt: db
        .prepare(
          'SELECT 1 WHERE (SELECT COUNT(*) FROM categories WHERE project_id = ?1 AND id IN (SELECT value FROM json_each(?2))) = json_array_length(?2)'
        )
        .bind(projectId, JSON.stringify(newCategoryIds)),
      message: 'カテゴリーにはこのプロジェクトのものを指定してください',
    });
  }
  if (checks.length > 0) {
    const results = await db.batch(checks.map((c) => c.stmt));
    const failed = results.findIndex((r) => r.results.length === 0);
    if (failed !== -1) return checks[failed].message;
  }
  return validatePeopleMembership(db, projectId, people, currentPeople);
}

declare const checkedIssueInput: unique symbol;
/** The body of a new issue after `checkIssueInput` found that everything it names belongs to the project. */
export type CheckedIssueInput = RequestBody & { readonly [checkedIssueInput]: true };

/** Checks what the body of a new issue names against the project: status, type, category, milestone, assignees, reviewers, ball holder, and parent issue. */
export async function checkIssueInput(
  db: D1Database,
  projectId: number,
  body: RequestBody
): Promise<{ error: string; input: null } | { error: null; input: CheckedIssueInput }> {
  const parsedPeople = parsePeopleInput(body);
  if (parsedPeople.error !== null) return { error: parsedPeople.error, input: null };
  const parsedCategories = parseCategoryIds(body);
  if (parsedCategories.error !== null) return { error: parsedCategories.error, input: null };
  const referenceError = await issueReferenceError(db, projectId, body, null, parsedPeople.value, null, parsedCategories.ids, []);
  if (referenceError) return { error: referenceError, input: null };
  if (body.parent_issue_id) {
    const parentError = await parentIssueError(db, projectId, Number(body.parent_issue_id), null);
    if (parentError) return { error: parentError, input: null };
  }
  return { error: null, input: body as CheckedIssueInput };
}

async function resolveMentionHandles(db: D1Database, handles: string[]): Promise<number[]> {
  if (handles.length === 0) return [];
  const { results } = await db
    .prepare('SELECT id FROM users WHERE LOWER(user_id) IN (SELECT LOWER(value) FROM json_each(?))')
    .bind(JSON.stringify(handles))
    .all<Pick<UserRow, 'id'>>();
  return results.map((r) => r.id);
}

async function resolveMentionUserIds(db: D1Database, text: string): Promise<number[]> {
  return resolveMentionHandles(db, extractMentions(text));
}

export async function getIssueByKeyOrId(db: D1Database, keyOrId: string | number): Promise<IssueRow | null> {
  if (/^\d+$/.test(String(keyOrId))) {
    return db.prepare('SELECT * FROM issues WHERE id = ?').bind(Number(keyOrId)).first<IssueRow>();
  }
  return db.prepare('SELECT * FROM issues WHERE issue_key = UPPER(?)').bind(String(keyOrId)).first<IssueRow>();
}

/**
 * Either a response to return as-is, or the signed-in user, the issue named by `:key`, and the user's project role.
 * Destructure it so that returning `denied` narrows `user`, `issue`, and `role` to non-null.
 */
export type IssueGuard =
  { denied: Response; user: null; issue: null; role: null } | { denied: null; user: AuthUser; issue: IssueRow; role: UserRole };

/** The checks every `/api/issues/:key(/...)` request passes first: sign-in, the issue lookup, then membership of its project. */
export async function requireIssue(c: CloudContext): Promise<IssueGuard> {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return { denied, user: null, issue: null, role: null };

  const issue = await getIssueByKeyOrId(env.DB, decodeURIComponent(rawParam(c, 'key')));
  const role = issue ? await projectRole(env.DB, user, issue.project_id) : null;
  if (!issue || !role) {
    return { denied: error('課題が見つかりません', 404, 'NOT_FOUND'), user: null, issue: null, role: null };
  }
  return { denied: null, user, issue, role };
}

export type IssueConflictSnapshot = IssueRow & {
  custom_fields: CustomFieldValues;
  status_name: string | null;
  issue_type_name: string | null;
  assignee_name: string | null;
  updated_by_name: string | null;
};

async function loadIssueConflictSnapshot(db: D1Database, issueId: number, fallback: IssueRow): Promise<IssueConflictSnapshot> {
  const row = await db
    .prepare(
      `SELECT i.*,
              st.name as status_name,
              it.name as issue_type_name,
              u.name as assignee_name,
              uu.name as updated_by_name
       FROM issues i
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       LEFT JOIN users u ON u.id = i.assignee_id
       LEFT JOIN users uu ON uu.id = i.updated_by
       WHERE i.id = ?`
    )
    .bind(issueId)
    .first<
      IssueRow & {
        status_name: string | null;
        issue_type_name: string | null;
        assignee_name: string | null;
        updated_by_name: string | null;
      }
    >();
  const base = row ?? { ...fallback, status_name: null, issue_type_name: null, assignee_name: null, updated_by_name: null };
  return {
    ...base,
    custom_fields: safeJsonParse(base.custom_fields_json, {}),
  };
}

/** PATCH /api/issues/:keyOrId, also reached from POST /api/issues/:keyOrId/comments with a rebuilt request. */
export async function updateIssue(
  request: Request,
  env: Env,
  ctx: BackgroundContext,
  user: AuthUser,
  issue: IssueRow,
  role?: UserRole
): Promise<Response> {
  const result = await applyIssueUpdate(env, ctx, user, issue, await parseBody(request), new URL(request.url).origin, role);
  if (result.conflict) return conflict(result.current, result.error);
  if (result.error !== null) return error(result.error, result.status ?? 400, result.code ?? 'ERROR');
  return json({ issue: result.issue, changeLog: result.changeLog, commentId: result.commentId });
}

export type IssueUpdateResult =
  | { error: string; status?: number; code?: string; conflict?: false; current?: undefined; issue: null; changeLog: null; commentId: null }
  | {
      error: string;
      status?: number;
      code?: string;
      conflict: true;
      current: IssueConflictSnapshot;
      issue: null;
      changeLog: null;
      commentId: null;
    }
  | {
      error: null;
      conflict?: false;
      current?: undefined;
      issue: HydratedIssue<IssueRow>;
      changeLog: ChangeLogEntry[];
      commentId: number | null;
    };

type LookupTable = 'statuses' | 'issue_types' | 'users' | 'categories' | 'milestones';

const FK_FIELD_SPECS: { field: keyof IssueRow; label: string; table?: LookupTable }[] = [
  { field: 'status_id', label: '状態', table: 'statuses' },
  { field: 'issue_type_id', label: '種別', table: 'issue_types' },
  { field: 'milestone_id', label: 'マイルストーン', table: 'milestones' },
  { field: 'parent_issue_id', label: '親課題' },
];

const TEXT_FIELD_SPECS: { field: keyof IssueRow; label: string }[] = [
  { field: 'summary', label: '件名' },
  { field: 'description', label: '詳細' },
  { field: 'start_date', label: '開始日' },
  { field: 'start_time', label: '開始時刻' },
  { field: 'due_date', label: '期限日' },
  { field: 'due_time', label: '期限時刻' },
];

const FIELDS_BEFORE_CATEGORY = new Set<keyof IssueRow>([...TEXT_FIELD_SPECS.map((spec) => spec.field), 'status_id', 'issue_type_id']);

const NULLABLE_NUM_FIELDS: { field: keyof IssueRow; label: string; format?: (v: unknown) => unknown }[] = [
  { field: 'resolution_id', label: '完了理由', format: (v) => (v == null ? '未設定' : RESOLUTION_MAP[v as number] || String(v)) },
  { field: 'estimated_hours', label: '予定時間' },
  { field: 'actual_hours', label: '実績時間' },
];

/**
 * Changes the fields `body` names, records the change log comment, the activity, notifications and the webhook.
 * `commentId` is null when nothing changed and no comment was given, so nothing was recorded.
 */
export async function applyIssueUpdate(
  env: Env,
  ctx: BackgroundContext,
  user: AuthUser,
  issue: IssueRow,
  body: RequestBody,
  /** The site origin that links in notification mail point to. */
  origin: string,
  role?: UserRole
): Promise<IssueUpdateResult> {
  const isInternal = parseBoolFlag(body.is_internal);
  if (isInternal) {
    const guest = role ? isGuestRole(user, role) : await isProjectGuest(env.DB, user, issue.project_id);
    if (guest) {
      return {
        error: 'ゲストユーザーは社内メモを投稿できません',
        status: 403,
        code: 'FORBIDDEN',
        issue: null,
        changeLog: null,
        commentId: null,
      };
    }
  }
  const expectedUpdatedAt =
    typeof body.expected_updated_at === 'string' && body.expected_updated_at.length > 0 ? body.expected_updated_at : null;
  if (expectedUpdatedAt !== null && issue.updated_at !== expectedUpdatedAt) {
    const current = await loadIssueConflictSnapshot(env.DB, issue.id, issue);
    return { error: CONFLICT_MESSAGE, conflict: true, current, issue: null, changeLog: null, commentId: null };
  }
  const parsedPeople = parsePeopleInput(body);
  if (parsedPeople.error !== null) return { error: parsedPeople.error, issue: null, changeLog: null, commentId: null };
  const people = parsedPeople.value;
  const parsedCategories = parseCategoryIds(body);
  if (parsedCategories.error !== null) return { error: parsedCategories.error, issue: null, changeLog: null, commentId: null };
  const nextCategoryIds = parsedCategories.ids;
  const peopleStmts = currentIssuePeopleStatements(env.DB, issue.id);
  const currentRes = await env.DB.batch(
    nextCategoryIds === undefined ? peopleStmts : [...peopleStmts, categoryHydrationStatement(env.DB, JSON.stringify([issue.id]))]
  );
  const currentPeople = parseCurrentIssuePeople(issue, currentRes[0], currentRes[1]);
  const currentCategoryIds =
    nextCategoryIds === undefined ? [] : attachCategories([issue], currentRes[2].results as CategoryHydrationRow[])[0].category_ids;

  const referenceError = await issueReferenceError(
    env.DB,
    issue.project_id,
    body,
    issue,
    people,
    currentPeople,
    nextCategoryIds,
    currentCategoryIds
  );
  if (referenceError) return { error: referenceError, issue: null, changeLog: null, commentId: null };
  if (body.parent_issue_id && Number(body.parent_issue_id) !== issue.parent_issue_id) {
    const parentError = await parentIssueError(env.DB, issue.project_id, Number(body.parent_issue_id), issue.id);
    if (parentError) return { error: parentError, issue: null, changeLog: null, commentId: null };
  }

  const updates: string[] = [];
  const vals: unknown[] = [];
  const pendingChanges: {
    field: keyof IssueRow;
    label: string;
    oldVal: unknown;
    newVal: unknown;
    table?: LookupTable;
    format?: (v: unknown) => unknown;
  }[] = [];

  const stageChange = (
    field: keyof IssueRow,
    label: string,
    newVal: unknown,
    storeVal: unknown,
    opts?: { table?: LookupTable; format?: (v: unknown) => unknown },
    setSql = `${field} = ?`
  ) => {
    if (newVal === undefined) return;
    const rawOld = issue[field];
    const normNew = newVal === '' ? null : newVal;
    const normOld = rawOld === '' ? null : rawOld;
    if (String(normNew ?? '') !== String(normOld ?? '')) {
      updates.push(setSql);
      vals.push(storeVal);
      pendingChanges.push({ field, label, oldVal: normOld, newVal: normNew, ...opts });
    }
  };

  // The times are settled first: emptying a date takes its time off, and that is logged like any change.
  const times = resolveTimes(issue, body);
  if (times.error !== null) {
    return { error: times.error.message, status: 400, code: times.error.code, issue: null, changeLog: null, commentId: null };
  }
  const textBody: RequestBody = { ...body, ...times.value };
  for (const { field, label } of TEXT_FIELD_SPECS) {
    if (textBody[field] === undefined) continue;
    const setSql =
      field === 'start_time' || field === 'due_time'
        ? timeSetSql(field, body[field === 'start_time' ? 'start_date' : 'due_date'] !== undefined)
        : undefined;
    stageChange(field, label, textBody[field], String(textBody[field] || ''), undefined, setSql);
  }
  // Emptying a date takes its time off even when the time read empty: another request may have set one since. Only a
  // time that changed from what was read goes into the change log.
  for (const { date, time } of DATE_TIME_PAIRS) {
    const emptied = textBody[date] !== undefined && String(textBody[date] ?? '') === '';
    if (emptied && pendingChanges.some((ch) => ch.field === date) && !pendingChanges.some((ch) => ch.field === time)) {
      updates.push(`${time} = ''`);
    }
  }
  for (const { field, label, table } of FK_FIELD_SPECS) {
    if (body[field] !== undefined) {
      const n = body[field] ? Number(body[field]) : null;
      stageChange(field, label, n, n, table ? { table } : undefined);
    }
  }
  if (body.priority_id !== undefined) {
    const p = Number(body.priority_id);
    stageChange('priority_id', '優先度', p, p, { format: (v) => PRIORITY_MAP[v as number] || '未設定' });
  }
  for (const { field, label, format } of NULLABLE_NUM_FIELDS) {
    if (body[field] !== undefined) {
      const n = body[field] === '' || body[field] === null ? null : Number(body[field]);
      stageChange(field, label, n, n, format ? { format } : undefined);
    }
  }

  const nextAssigneeIds = people.assigneeIds ?? currentPeople.assigneeIds;
  const nextReviewerIds = people.reviewerIds ?? currentPeople.reviewerIds;
  const nextBallHolderId = people.ballHolderId !== undefined ? people.ballHolderId : currentPeople.ballHolderId;
  const assigneesChanged = people.assigneeIds !== undefined && !sameIdList(currentPeople.assigneeIds, people.assigneeIds);
  const reviewersChanged = people.reviewerIds !== undefined && !sameIdList(currentPeople.reviewerIds, people.reviewerIds);
  const ballChanged = people.ballHolderId !== undefined && currentPeople.ballHolderId !== people.ballHolderId;
  const nextPrimaryAssigneeId = nextAssigneeIds[0] ?? null;
  if (people.assigneeIds !== undefined && nextPrimaryAssigneeId !== issue.assignee_id) {
    updates.push('assignee_id = ?');
    vals.push(nextPrimaryAssigneeId);
  }
  const categoriesChanged = nextCategoryIds !== undefined && !sameCategories(currentCategoryIds, nextCategoryIds);
  // The column is written with the list, even when it already holds that category: another request may have changed it
  // since it was read, and the column must lead the list this request writes.
  if (categoriesChanged) {
    updates.push('category_id = ?');
    vals.push(nextCategoryIds[0] ?? null);
  }

  const extraCustomLogs: ChangeLogEntry[] = [];
  if (body.custom_fields !== undefined) {
    const current: CustomFieldValues = safeJsonParse(issue.custom_fields_json, {});
    const merged = await mergeCustomFields(env.DB, issue.project_id, body.custom_fields, current);
    if (merged.error !== null) return { error: merged.error, issue: null, changeLog: null, commentId: null };
    for (const field of merged.fields) {
      const before = current[field.id] ?? null;
      const after = merged.values[field.id] ?? null;
      if (String(before ?? '') !== String(after ?? '')) {
        extraCustomLogs.push({ field: 'custom_fields_json', label: field.name, old: before ?? '未設定', new: after ?? '未設定' });
      }
    }
    if (JSON.stringify(merged.values) !== JSON.stringify(current)) {
      updates.push('custom_fields_json = ?');
      vals.push(JSON.stringify(merged.values));
    }
  }

  const peopleChanged = assigneesChanged || reviewersChanged || ballChanged;
  const commentText = String(body.comment || '').trim();
  const hasActivity = pendingChanges.length > 0 || peopleChanged || categoriesChanged || extraCustomLogs.length > 0 || Boolean(commentText);
  const statusIdForWebhook = body.status_id ?? issue.status_id;
  const needWebhookStatus = hasActivity && !pendingChanges.some((c) => c.field === 'status_id') && Boolean(statusIdForWebhook);

  const lookupKeys = new Map<string, { table: LookupTable; id: unknown }>();
  const queueLookup = (table: LookupTable, id: unknown) => {
    if (id) lookupKeys.set(`${table}:${String(id)}`, { table, id });
  };
  for (const ch of pendingChanges) {
    if (ch.table) {
      queueLookup(ch.table, ch.oldVal);
      queueLookup(ch.table, ch.newVal);
    }
  }
  if (needWebhookStatus) queueLookup('statuses', statusIdForWebhook);
  if (categoriesChanged) for (const id of [...currentCategoryIds, ...nextCategoryIds]) queueLookup('categories', id);

  const nameMap = new Map<string, string>();
  if (lookupKeys.size > 0) {
    const entries = [...lookupKeys.entries()];
    const res = await env.DB.batch(entries.map(([, { table, id }]) => env.DB.prepare(`SELECT name FROM ${table} WHERE id = ?`).bind(id)));
    entries.forEach(([key, { id }], idx) => {
      const r = res[idx].results[0] as NameRow | undefined;
      nameMap.set(key, r?.name || String(id));
    });
  }

  const peopleUserIds: (number | null)[] = [];
  if (assigneesChanged) peopleUserIds.push(...currentPeople.assigneeIds, ...nextAssigneeIds);
  if (reviewersChanged) peopleUserIds.push(...currentPeople.reviewerIds, ...nextReviewerIds);
  if (ballChanged) peopleUserIds.push(currentPeople.ballHolderId, nextBallHolderId);
  const userNames = await loadUserNameMap(env.DB, peopleUserIds);

  const peopleChangeLogs: ChangeLogEntry[] = [];
  if (assigneesChanged) {
    peopleChangeLogs.push({
      field: 'assignee_id',
      label: '担当者',
      old: formatUserNames(currentPeople.assigneeIds, userNames),
      new: formatUserNames(nextAssigneeIds, userNames),
    });
  }
  if (reviewersChanged) {
    peopleChangeLogs.push({
      field: 'reviewer_ids',
      label: '確認者',
      old: formatUserNames(currentPeople.reviewerIds, userNames),
      new: formatUserNames(nextReviewerIds, userNames),
    });
  }
  if (ballChanged) {
    peopleChangeLogs.push({
      field: 'ball_holder_id',
      label: 'ボール持ち',
      old:
        currentPeople.ballHolderId !== null ? (userNames.get(currentPeople.ballHolderId) ?? String(currentPeople.ballHolderId)) : '未設定',
      new: nextBallHolderId !== null ? (userNames.get(nextBallHolderId) ?? String(nextBallHolderId)) : '未設定',
    });
  }

  const resolveFk = (table: LookupTable, v: unknown) => (v ? (nameMap.get(`${table}:${String(v)}`) ?? String(v)) : '未設定');
  const categoryNames = (ids: readonly number[]) => (ids.length ? ids.map((id) => resolveFk('categories', id)).join('、') : '未設定');
  const fieldChangeLogs: ChangeLogEntry[] = pendingChanges.map((ch) => ({
    field: ch.field,
    label: ch.label,
    old: ch.table ? resolveFk(ch.table, ch.oldVal) : ch.format ? ch.format(ch.oldVal) : (ch.oldVal ?? '未設定'),
    new: ch.table ? resolveFk(ch.table, ch.newVal) : ch.format ? ch.format(ch.newVal) : (ch.newVal ?? '未設定'),
  }));
  if (categoriesChanged) {
    // The category entry keeps its place among the fields: after the text fields, the status and the type.
    const at = pendingChanges.filter((ch) => FIELDS_BEFORE_CATEGORY.has(ch.field)).length;
    fieldChangeLogs.splice(at, 0, {
      field: 'category_id',
      label: 'カテゴリー',
      old: categoryNames(currentCategoryIds),
      new: categoryNames(nextCategoryIds),
    });
  }
  const changeLog: ChangeLogEntry[] = [...fieldChangeLogs, ...peopleChangeLogs, ...extraCustomLogs];

  const now = nextUpdatedAt(issue.updated_at);
  let updated: IssueRow = issue;
  if (updates.length > 0 || peopleChanged || categoriesChanged) {
    updates.push('updated_by = ?', 'updated_at = ?');
    vals.push(user.id, now, issue.id);
    const whereClause = expectedUpdatedAt !== null ? 'WHERE id = ? AND updated_at = ?' : 'WHERE id = ?';
    if (expectedUpdatedAt !== null) vals.push(expectedUpdatedAt);
    // The lists go first, each under the condition the row is updated on, and the row last: in one batch they all
    // apply, or none do when the issue changed in the meantime or a statement fails.
    const guard: WriteGuard =
      expectedUpdatedAt !== null
        ? { sql: 'EXISTS (SELECT 1 FROM issues WHERE id = ? AND updated_at = ?)', binds: [issue.id, expectedUpdatedAt] }
        : { sql: 'EXISTS (SELECT 1 FROM issues WHERE id = ?)', binds: [issue.id] };
    const listStmts = buildPeopleSyncStatements(
      env.DB,
      issue.id,
      {
        assigneeIds: assigneesChanged ? nextAssigneeIds : undefined,
        reviewerIds: reviewersChanged ? nextReviewerIds : undefined,
        ballHolderId: ballChanged ? nextBallHolderId : undefined,
      },
      now,
      guard
    );
    if (categoriesChanged) listStmts.push(...buildCategorySyncStatements(env.DB, issue.id, nextCategoryIds, guard));
    const written = await env.DB.batch([
      ...listStmts,
      env.DB.prepare(`UPDATE issues SET ${updates.join(', ')} ${whereClause} RETURNING *`).bind(...vals),
    ]);
    const saved = (written[written.length - 1].results[0] as IssueRow | undefined) ?? null;
    if (!saved) {
      const current = await loadIssueConflictSnapshot(env.DB, issue.id, issue);
      return { error: CONFLICT_MESSAGE, conflict: true, current, issue: null, changeLog: null, commentId: null };
    }
    updated = saved;
  }
  if (body.description !== undefined) {
    await claimInlineAttachments(env.DB, {
      projectId: issue.project_id,
      userId: user.id,
      text: String(body.description),
      issueId: issue.id,
    });
  }

  let commentId: number | null = null;
  if (changeLog.length > 0 || commentText) {
    const storeInternal = isInternal ? 1 : 0;
    const cmRes = await env.DB.prepare(
      'INSERT INTO issue_comments (issue_id, content, change_log_json, is_internal, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(issue.id, commentText, JSON.stringify(changeLog), storeInternal, user.id, now, now)
      .run();
    commentId = cmRes.meta.last_row_id;

    const activityContent: Record<string, unknown> = {
      issue_key: issue.issue_key,
      summary: body.summary || issue.summary,
      comment: commentText.slice(0, 140),
      change_log: changeLog,
    };
    if (isInternal) activityContent.is_internal = 1;

    const activityId = await recordActivity(env.DB, {
      projectId: issue.project_id,
      type: changeLog.length > 0 ? 2 : 3,
      issueId: issue.id,
      commentId,
      content: activityContent,
      userId: user.id,
    });

    const descChanged = changeLog.some((c) => c.field === 'description');
    const prevDescHandles = descChanged ? new Set(extractMentions(issue.description).map((h) => h.toLowerCase())) : null;
    const newDescHandles = descChanged
      ? extractMentions(String(body.description || '')).filter((h) => !prevDescHandles!.has(h.toLowerCase()))
      : [];
    const mentionHandles = [...new Set([...extractMentions(commentText), ...newDescHandles])];
    const mentioned = await resolveMentionHandles(env.DB, mentionHandles);
    const notifyIds = await gatherIssueParticipants(env.DB, {
      issueId: issue.id,
      createdBy: issue.created_by,
      assigneeIds: [
        ...nextAssigneeIds,
        ...nextReviewerIds,
        ...(nextBallHolderId !== null ? [nextBallHolderId] : []),
        updated.assignee_id,
        issue.assignee_id,
      ],
      explicitNotifyIds: Array.isArray(body.notify_user_ids) ? body.notify_user_ids.map(Number) : [],
      mentionedIds: mentioned,
    });

    const newlyAssignedIds = assigneesChanged ? nextAssigneeIds.filter((id) => !currentPeople.assigneeIds.includes(id)) : [];
    const newlyReviewedIds = reviewersChanged ? nextReviewerIds.filter((id) => !currentPeople.reviewerIds.includes(id)) : [];

    await notifyUsersAndEmail(env, ctx, {
      userIds: notifyIds,
      sender: user,
      origin,
      projectId: issue.project_id,
      issueId: issue.id,
      issueKey: issue.issue_key,
      summary: body.summary || issue.summary,
      commentId,
      commentText,
      changes: changeLog,
      activityId,
      reason: commentText ? 'comment' : 'update',
      mentionedIds: mentioned,
      assignedIds: newlyAssignedIds,
      reviewerIds: newlyReviewedIds,
      ballHolderId: ballChanged ? nextBallHolderId : null,
      excludeGuests: isInternal,
    });

    if (!isInternal) {
      const statusName =
        changeLog.find((c) => c.field === 'status_id')?.new || (statusIdForWebhook ? resolveFk('statuses', statusIdForWebhook) : '未設定');
      dispatchProjectWebhooks(env, ctx, {
        projectId: issue.project_id,
        event: commentText && changeLog.length === 0 ? 'issue.commented' : 'issue.updated',
        actor: user,
        payload: {
          issue_id: issue.id,
          issue_key: issue.issue_key,
          summary: body.summary || issue.summary,
          status_name: statusName,
          comment: commentText,
          change_log: changeLog,
        },
      });
    }
  }

  const textChanged = body.summary !== undefined || body.description !== undefined || Boolean(commentText);
  if (textChanged) {
    await reindexIssue(env.DB, issue.id);
  } else if (updates.length > 0) {
    await touchIssueSearchUpdatedAt(env.DB, issue.id, now);
  }

  const [hydrated] = await hydrateIssuesWithPeople(env.DB, [updated]);
  return { error: null, issue: hydrated, changeLog, commentId };
}

/**
 * Adds an issue to `project` with the next key, then records its activity, notifies the assignees, reviewers,
 * ball holder, chosen users and those mentioned in the description, and sends the `issue.created` webhook.
 * `customFields` must already be checked with `mergeCustomFields`.
 */
export async function createIssue(
  env: Env,
  ctx: BackgroundContext,
  user: AuthUser,
  project: Pick<ProjectRow, 'id' | 'project_key'>,
  body: CheckedIssueInput,
  /** The site origin that links in notification mail point to. */
  origin: string,
  customFields: CustomFieldValues = {},
  /** The times of the dates, from `resolveTimes`. Only the issue form sends them, so other ways in pass none. */
  times: Partial<Record<TimeField, string>> = {}
): Promise<HydratedIssue<IssueRow>> {
  const summary = String(body.summary || '').trim();
  const description = String(body.description || '');
  const now = nowSql();
  const parsedPeople = parsePeopleInput(body);
  const assigneeIds = parsedPeople.value?.assigneeIds ?? [];
  const reviewerIds = parsedPeople.value?.reviewerIds ?? [];
  const ballHolderId = parsedPeople.value?.ballHolderId ?? null;
  const primaryAssigneeId = assigneeIds[0] ?? null;
  const categoryIds = parseCategoryIds(body).ids ?? [];

  let issueTypeId = body.issue_type_id ? Number(body.issue_type_id) : null;
  let statusId = body.status_id ? Number(body.status_id) : null;
  const initStmts: D1PreparedStatement[] = [
    env.DB.prepare('UPDATE projects SET issue_seq = issue_seq + 1, updated_at = ? WHERE id = ? RETURNING issue_seq').bind(now, project.id),
  ];
  const needTypeIdx = !issueTypeId
    ? initStmts.push(
        env.DB.prepare('SELECT id FROM issue_types WHERE project_id = ? ORDER BY display_order ASC LIMIT 1').bind(project.id)
      ) - 1
    : -1;
  const needStatusIdx = !statusId
    ? initStmts.push(env.DB.prepare('SELECT id FROM statuses WHERE project_id = ? ORDER BY display_order ASC LIMIT 1').bind(project.id)) - 1
    : -1;
  const initRes = await env.DB.batch(initStmts);
  const nextSeq = (initRes[0].results[0] as Pick<ProjectRow, 'issue_seq'>).issue_seq;
  if (needTypeIdx !== -1) issueTypeId = (initRes[needTypeIdx].results[0] as Pick<IssueTypeRow, 'id'> | undefined)?.id ?? null;
  if (needStatusIdx !== -1) statusId = (initRes[needStatusIdx].results[0] as Pick<StatusRow, 'id'> | undefined)?.id ?? null;

  const issueKey = `${project.project_key}-${nextSeq}`;
  const hours = (v: unknown) => (v !== '' && v != null ? Number(v) : null);
  const created = (await env.DB.prepare(
    `INSERT INTO issues (
      project_id, key_id, issue_key, parent_issue_id, issue_type_id, summary, description,
      status_id, priority_id, assignee_id, category_id, milestone_id,
      start_date, due_date, start_time, due_time, estimated_hours, actual_hours, custom_fields_json,
      created_by, updated_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING *`
  )
    .bind(
      project.id,
      nextSeq,
      issueKey,
      body.parent_issue_id ? Number(body.parent_issue_id) : null,
      issueTypeId,
      summary,
      description,
      statusId,
      body.priority_id ? Number(body.priority_id) : 3,
      primaryAssigneeId,
      categoryIds[0] ?? null,
      body.milestone_id ? Number(body.milestone_id) : null,
      String(body.start_date || ''),
      String(body.due_date || ''),
      times.start_time ?? '',
      times.due_time ?? '',
      hours(body.estimated_hours),
      hours(body.actual_hours),
      JSON.stringify(customFields),
      user.id,
      user.id,
      now,
      now
    )
    .first<IssueRow>())!;

  const issueId = created.id;
  const syncStmts = buildPeopleSyncStatements(
    env.DB,
    issueId,
    {
      assigneeIds: assigneeIds.length > 0 ? assigneeIds : undefined,
      reviewerIds: reviewerIds.length > 0 ? reviewerIds : undefined,
      ballHolderId: ballHolderId !== null ? ballHolderId : undefined,
    },
    now
  );
  if (categoryIds.length > 0) syncStmts.push(...buildCategorySyncStatements(env.DB, issueId, categoryIds));
  if (syncStmts.length > 0) await env.DB.batch(syncStmts);

  await upsertSearchIndex(env.DB, {
    entityType: 'issue',
    entityId: issueId,
    projectId: project.id,
    entityKey: issueKey,
    title: summary,
    body: description,
    updatedAt: created.updated_at,
  });
  await claimInlineAttachments(env.DB, { projectId: project.id, userId: user.id, text: description, issueId });
  const activityId = await recordActivity(env.DB, {
    projectId: project.id,
    type: 1,
    issueId,
    content: { issue_key: issueKey, summary, description: description.slice(0, 140) },
    userId: user.id,
  });

  const notifyList: number[] = [...assigneeIds, ...reviewerIds];
  if (ballHolderId !== null) notifyList.push(ballHolderId);
  if (created.created_by) notifyList.push(created.created_by);
  if (Array.isArray(body.notify_user_ids)) notifyList.push(...body.notify_user_ids.map(Number));
  const mentioned = await resolveMentionUserIds(env.DB, `${summary}\n${description}`);
  notifyList.push(...mentioned);
  await notifyUsersAndEmail(env, ctx, {
    userIds: notifyList,
    sender: user,
    origin,
    projectId: project.id,
    issueId,
    issueKey,
    summary,
    description,
    activityId,
    reason: 'create',
    mentionedIds: mentioned,
    assignedIds: assigneeIds,
    reviewerIds,
    ballHolderId,
  });

  dispatchProjectWebhooks(env, ctx, {
    projectId: project.id,
    event: 'issue.created',
    actor: user,
    payload: { issue_id: issueId, issue_key: issueKey, summary, description: description.slice(0, 500) },
  });

  const [hydrated] = await hydrateIssuesWithPeople(env.DB, [created]);
  return hydrated;
}
