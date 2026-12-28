import { refreshDiagramMentions } from './diagrams/mentions.ts';
import { and, asc, eq, exists, sql, type SQL } from 'drizzle-orm';
import type { CloudContext } from 'void';
import {
  buildPeopleSyncStatements,
  formatUserNames,
  hydrateIssuesWithPeople,
  loadUserNameMap,
  parsePeopleInput,
  readCurrentIssuePeople,
  sameIdList,
  validatePeopleMembership,
} from './assignees.ts';
import type { CurrentIssuePeople, HydratedIssue, ParsedPeopleInput } from './assignees.ts';
import { guardedAuditLog, type AuditLogInput } from './audit.ts';
import { requireAuth } from './auth.ts';
import {
  attachCategories,
  buildCategorySyncStatements,
  insertCategoriesOfNewIssue,
  CATEGORIES_JSON_COLUMN,
  categoryChangeLog,
  parseCategoryIds,
  readCategoryChange,
} from './categories.ts';
import type { IssueCategoryHydration } from './categories.ts';
import { REPLY_MAIL_DELAY_MS } from './comment-reply-mail.ts';
import { queueReplyWebhooks } from './comment-reply-webhooks.ts';
import { commitIssueChange, commitRawIssueChange, dispatchEvents, type QueuedEvent } from './connector/events.ts';
import { apiContext, rawParam } from './context.ts';
import {
  asText,
  CONFLICT_MESSAGE,
  conflict,
  error,
  extractMentions,
  json,
  nextUpdatedAt,
  nowSql,
  parseBody,
  safeJsonParse,
} from './http.ts';
import { notificationTargets, recipientAccess, recordActivity, notifyUsersAndEmail, PRIORITIES, RESOLUTIONS } from './db.ts';
import type { BackgroundContext } from './db.ts';
import { claimInlineAttachments } from './files.ts';
import { reindexIssue, touchIssueSearchUpdatedAt, upsertSearchIndex } from './jp-search.ts';
import { gatherIssueParticipants, wantsReplyNotification } from './notification-prefs.ts';
import { orm, rawBatchItem } from './orm.ts';
import { connectorWriteWhere, hidesInternal, isGuestRole, isProjectGuest, parseBoolFlag, projectRole } from './projects.ts';
import {
  activities,
  commentInboxReplies,
  commentReplyRequests,
  customFields,
  issueComments,
  issueTypes,
  issues,
  notifications,
  projects,
  users,
} from './schema.ts';
import { DATE_TIME_PAIRS, isIssueDate, resolveTimes } from './time-of-day.ts';
import type { TimeField } from './time-of-day.ts';
import { dispatchProjectWebhooks } from './webhooks.ts';
import type { AuthUser, CustomFieldRow, Env, IssueRow, ProjectRow, RequestBody, StatusRow, UserRole } from './types.ts';

export const PRIORITY_MAP: Record<number, string> = Object.fromEntries(PRIORITIES.map((p) => [p.id, p.name]));
export const RESOLUTION_MAP: Record<number, string> = Object.fromEntries(RESOLUTIONS.map((r) => [r.id, r.name]));

export interface ChangeLogEntry {
  field: keyof IssueRow | 'reviewer_ids' | 'ball_holder_id';
  label: string;
  old: unknown;
  new: unknown;
  old_id?: number | null;
  new_id?: number | null;
}

type NameRow = { name: string };

/** SQL over `issue_comments` aliased `cm` that keeps the comments the reader is shown. */
export function visibleCommentsSql(user: AuthUser, role: UserRole | null): string {
  if (!hidesInternal(user, role)) return '';
  // What the GitHub webhook writes names a commit or pull request of the repository, which a link is not shown.
  const fromGithub = "cm.content LIKE '**GitHub Commit `%`**: %' OR cm.content LIKE '**GitHub PR #% (%)**: %'";
  return `AND cm.is_internal = 0 ${user.link ? `AND NOT (${fromGithub})` : ''}`;
}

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
  const fields = await orm(db)
    .select()
    .from(customFields)
    .where(eq(customFields.project_id, projectId))
    .orderBy(asc(customFields.display_order), asc(customFields.id));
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
    if (raw !== null && typeof raw === 'object') {
      return fail(`「${field.name}」の値が正しくありません`);
    }
    const rawText = asText(raw);
    if (!rawText.trim()) {
      delete merged[key];
      continue;
    }
    const text = rawText.trim();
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
      merged[key] = field.field_type === 'textarea' ? rawText : text;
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
  d1: D1Database,
  projectId: number,
  parentId: number,
  childId: number | null
): Promise<string | null> {
  const db = orm(d1);
  const [[project = null], [parent = null]] = await db.batch([
    db.select({ subtasking_enabled: projects.subtasking_enabled }).from(projects).where(eq(projects.id, projectId)),
    db
      .select({ id: issues.id, project_id: issues.project_id, parent_issue_id: issues.parent_issue_id })
      .from(issues)
      .where(eq(issues.id, parentId)),
  ]);
  if (!project?.subtasking_enabled) return 'このプロジェクトでは親子課題を使用しない設定になっています';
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
  newCategoryIds: readonly number[]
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
  if (newCategoryIds.length > 0) {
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
  const referenceError = await issueReferenceError(db, projectId, body, null, parsedPeople.value, null, parsedCategories.ids ?? []);
  if (referenceError) return { error: referenceError, input: null };
  if (body.parent_issue_id) {
    const parentError = await parentIssueError(db, projectId, Number(body.parent_issue_id), null);
    if (parentError) return { error: parentError, input: null };
  }
  return { error: null, input: body as CheckedIssueInput };
}

async function resolveMentionHandles(db: D1Database, handles: string[]): Promise<number[]> {
  if (handles.length === 0) return [];
  const rows = await orm(db)
    .select({ id: users.id })
    .from(users)
    .where(sql`LOWER(${users.user_id}) IN (SELECT LOWER(value) FROM json_each(${JSON.stringify(handles)}))`);
  return rows.map((r) => r.id);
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

export type IssueConflictSnapshot = IssueRow &
  IssueCategoryHydration & {
    custom_fields: CustomFieldValues;
    status_name: string | null;
    issue_type_name: string | null;
    assignee_name: string | null;
    updated_by_name: string | null;
    // The ball holder lives in issue_ball_holders, not on the issue row; the
    // conflict dialog shows it, so the snapshot must carry the current one
    // instead of letting the client read a missing value as "unset".
    ball_holder_id: number | null;
    ball_holder_name: string | null;
  };

async function loadIssueConflictSnapshot(db: D1Database, issueId: number, fallback: IssueRow): Promise<IssueConflictSnapshot> {
  const row = await db
    .prepare(
      `SELECT i.*,
              st.name as status_name,
              it.name as issue_type_name,
              u.name as assignee_name,
              uu.name as updated_by_name,
              ib.user_id as ball_holder_id,
              bu.name as ball_holder_name,
              ${CATEGORIES_JSON_COLUMN}
       FROM issues i
       LEFT JOIN statuses st ON st.id = i.status_id
       LEFT JOIN issue_types it ON it.id = i.issue_type_id
       LEFT JOIN users u ON u.id = i.assignee_id
       LEFT JOIN users uu ON uu.id = i.updated_by
       LEFT JOIN issue_ball_holders ib ON ib.issue_id = i.id
       LEFT JOIN users bu ON bu.id = ib.user_id
       WHERE i.id = ?`
    )
    .bind(issueId)
    .first<
      IssueRow & {
        status_name: string | null;
        issue_type_name: string | null;
        assignee_name: string | null;
        updated_by_name: string | null;
        ball_holder_id: number | null;
        ball_holder_name: string | null;
        categories_json?: string | null;
      }
    >();
  const base = row ?? {
    ...fallback,
    status_name: null,
    issue_type_name: null,
    assignee_name: null,
    updated_by_name: null,
    ball_holder_id: null,
    ball_holder_name: null,
  };
  return {
    ...attachCategories([base], [])[0],
    custom_fields: safeJsonParse(base.custom_fields_json, {}),
  };
}

/** What a new issue names is gone since `checkIssueInput` passed it. */
export class IssueValidationError extends Error {}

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
      readVersion?: number;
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
  { field: 'resolution_id', label: '完了理由', format: (v) => (v == null ? '未設定' : RESOLUTION_MAP[v as number] || asText(v)) },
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
  role?: UserRole,
  inboxReply?: { notificationId: number; requestId: string; fingerprint: string; guard: SQL; audit: AuditLogInput }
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
  const currentPeople = await readCurrentIssuePeople(env.DB, issue);
  const read = await readCategoryChange(env.DB, issue, body);
  if (read.error !== null) return { error: read.error, issue: null, changeLog: null, commentId: null };
  // An edit that landed before the categories were read can leave this one nothing to change, and then no write checks
  // the version. So can a deletion, which is not an issue without categories.
  const { readAt } = read;
  if (readAt === null || (readAt !== undefined && expectedUpdatedAt !== null && readAt !== expectedUpdatedAt)) {
    const current = await loadIssueConflictSnapshot(env.DB, issue.id, issue);
    return { error: CONFLICT_MESSAGE, conflict: true, current, issue: null, changeLog: null, commentId: null };
  }
  const categories = read.change;

  const referenceError = await issueReferenceError(env.DB, issue.project_id, body, issue, people, currentPeople, categories?.added ?? []);
  if (referenceError) return { error: referenceError, issue: null, changeLog: null, commentId: null };
  if (body.parent_issue_id && Number(body.parent_issue_id) !== issue.parent_issue_id) {
    const parentError = await parentIssueError(env.DB, issue.project_id, Number(body.parent_issue_id), issue.id);
    if (parentError) return { error: parentError, issue: null, changeLog: null, commentId: null };
  }

  const set: Partial<IssueRow> = {};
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
    opts?: { table?: LookupTable; format?: (v: unknown) => unknown }
  ) => {
    if (newVal === undefined) return;
    const rawOld = issue[field];
    const normNew = newVal === '' ? null : newVal;
    const normOld = rawOld === '' ? null : rawOld;
    if (asText(normNew) !== asText(normOld)) {
      Object.assign(set, { [field]: storeVal });
      pendingChanges.push({ field, label, oldVal: normOld, newVal: normNew, ...opts });
    }
  };

  const times = resolveTimes(issue, body);
  if (times.error !== null) {
    return { error: times.error.message, status: 400, code: times.error.code, issue: null, changeLog: null, commentId: null };
  }
  const textBody: RequestBody = { ...body, ...times.value };
  for (const { field, label } of TEXT_FIELD_SPECS) {
    const v: unknown = textBody[field];
    if (v === undefined) continue;
    // An empty value of any type clears the field, as it always did. Anything else has to be text.
    if (v && typeof v !== 'string') {
      return { error: `${label}は文字列で指定してください`, issue: null, changeLog: null, commentId: null };
    }
    const next = v || '';
    stageChange(field, label, next, next);
  }
  // The times were checked against the row as read. A write goes through only while the half of a pair it relies on
  // but does not write is still as read: a new time needs its date, and a date that cannot carry a time needs no time.
  const pairsAsRead = DATE_TIME_PAIRS.flatMap(({ date, time }) => [
    set[time] && !(date in set) ? sql`${issues[date]} IS ${issue[date]}` : undefined,
    date in set && !(time in set) && !isIssueDate(set[date]) ? eq(issues[time], '') : undefined,
  ]);
  // Two valid edits to different endpoints can together reverse an interval.
  // Check the resulting range in the same write, allowing compatible concurrent edits.
  if (DATE_TIME_PAIRS.some(({ date, time }) => date in set || time in set)) {
    const start = set.start_time ?? issues.start_time;
    const due = set.due_time ?? issues.due_time;
    pairsAsRead.push(sql`(${start} = '' OR ${due} = '' OR
      (${set.start_date ?? issues.start_date}, ${start}) <= (${set.due_date ?? issues.due_date}, ${due}))`);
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
    set.assignee_id = nextPrimaryAssigneeId;
  }
  if (categories) set.category_id = categories.next[0] ?? null;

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
      set.custom_fields_json = JSON.stringify(merged.values);
    }
  }

  const peopleChanged = assigneesChanged || reviewersChanged || ballChanged;
  const commentText = String(body.comment || '').trim();
  const hasActivity =
    pendingChanges.length > 0 || peopleChanged || categories !== null || extraCustomLogs.length > 0 || Boolean(commentText);
  const statusIdForWebhook = body.status_id ?? issue.status_id;
  const needWebhookStatus = hasActivity && !pendingChanges.some((c) => c.field === 'status_id') && Boolean(statusIdForWebhook);

  const lookupKeys = new Map<string, { table: LookupTable; id: unknown }>();
  const queueLookup = (table: LookupTable, id: unknown) => {
    if (id) lookupKeys.set(`${table}:${asText(id)}`, { table, id });
  };
  for (const ch of pendingChanges) {
    if (ch.table) {
      queueLookup(ch.table, ch.oldVal);
      queueLookup(ch.table, ch.newVal);
    }
  }
  if (needWebhookStatus) queueLookup('statuses', statusIdForWebhook);
  if (categories) for (const id of [...categories.current, ...categories.next]) queueLookup('categories', id);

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

  const resolveFk = (table: LookupTable, v: unknown) => (v ? (nameMap.get(`${table}:${asText(v)}`) ?? asText(v)) : '未設定');
  const changeLog: ChangeLogEntry[] = [
    ...pendingChanges.map((ch) => ({
      field: ch.field,
      label: ch.label,
      old: ch.table ? resolveFk(ch.table, ch.oldVal) : ch.format ? ch.format(ch.oldVal) : (ch.oldVal ?? '未設定'),
      new: ch.table ? resolveFk(ch.table, ch.newVal) : ch.format ? ch.format(ch.newVal) : (ch.newVal ?? '未設定'),
      ...(ch.field === 'status_id' || ch.field === 'milestone_id'
        ? {
            old_id: typeof ch.oldVal === 'number' ? ch.oldVal : null,
            new_id: typeof ch.newVal === 'number' ? ch.newVal : null,
          }
        : {}),
    })),
    ...peopleChangeLogs,
    ...extraCustomLogs,
  ];
  // A restored primary changes nothing the issue lists, so it gets no entry.
  if (categories && !categories.restoresPrimary) {
    // Keep category in its usual field order: after text fields, status, and issue type.
    const at = pendingChanges.filter((ch) => FIELDS_BEFORE_CATEGORY.has(ch.field)).length;
    changeLog.splice(at, 0, categoryChangeLog(categories, resolveFk));
  }

  const now = nextUpdatedAt(issue.updated_at);
  let updated: IssueRow = issue;
  const written = Object.keys(set).length > 0 || peopleChanged;
  const change = {
    projectId: issue.project_id,
    event: commentText && !changeLog.length ? 'issue.commented' : 'issue.updated',
    actor: user,
    payload: { issue_key: issue.issue_key, summary: body.summary || issue.summary, change_log: changeLog },
  };
  let queued: QueuedEvent | undefined;
  let commentId: number | null = null;
  const hasComment = changeLog.length > 0 || Boolean(commentText);
  let readVersion: number | undefined;
  const activityContent: Record<string, unknown> = {
    issue_key: issue.issue_key,
    summary: body.summary || issue.summary,
    comment: commentText.slice(0, 140),
    change_log: changeLog,
  };
  if (isInternal) activityContent.is_internal = 1;
  if (user.connector) activityContent.via_connector = true;

  const notificationInput = async () => {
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

    return {
      userIds: notifyIds,
      sender: user,
      notifySenderInApp: Boolean(user.connector && commentText),
      origin,
      projectId: issue.project_id,
      issueId: issue.id,
      issueKey: issue.issue_key,
      summary: body.summary || issue.summary,
      commentText,
      changes: changeLog,
      reason: commentText ? 'comment' : 'update',
      mentionedIds: mentioned,
      assignedIds: newlyAssignedIds,
      reviewerIds: newlyReviewedIds,
      ballHolderId: ballChanged ? nextBallHolderId : null,
      excludeGuests: isInternal,
    };
  };
  const inboxDelivery = inboxReply ? await notificationInput() : undefined;

  if (written || hasComment) {
    const db = orm(env.DB);
    const where = and(
      eq(issues.id, issue.id),
      connectorWriteWhere(user, issue.project_id),
      expectedUpdatedAt !== null ? eq(issues.updated_at, expectedUpdatedAt) : undefined,
      inboxReply?.guard,
      ...pairsAsRead
    );
    // The issue goes last. Lists, comment and deliveries all use the same precondition inside this batch.
    const stillAsRead = exists(db.select({ id: issues.id }).from(issues).where(where));
    const comment = db.insert(issueComments).select(sql`SELECT NULL,${issue.id},${commentText},${JSON.stringify(changeLog)},
      ${user.id},${now},${now},${isInternal ? 1 : 0},'' WHERE ${stillAsRead}`);
    const update = db
      .update(issues)
      .set({ ...set, updated_by: user.id, updated_at: now })
      .where(where)
      .returning();
    const event = hasComment && !isInternal ? change : undefined;
    let saved: IssueRow | undefined = issue;
    let commentMeta: D1Result['meta'] | undefined;
    if (inboxReply && inboxDelivery) {
      const targets = notificationTargets(inboxDelivery);
      const recipients = inboxDelivery.userIds.filter((id) => id !== targets.senderId);
      const reason = sql`json_extract(recipient.value, '$.reason')`;
      const rows = recipients.map((id) => ({ id, reason: targets.reasonFor(id) ?? targets.reason }));
      // Marking the card read closes the original guard. Only the batch that advanced its version
      // may write the immutable request receipt and latest reply pointer.
      const replyId = sql`(SELECT MAX(id) FROM issue_comments WHERE issue_id = ${issue.id})`;
      const action = crypto.randomUUID();
      const claimed = exists(
        db
          .select({ id: notifications.id })
          .from(notifications)
          .where(and(eq(notifications.id, inboxReply.notificationId), eq(notifications.inbox_action, action)))
      );
      const batch = await commitIssueChange(
        env,
        event,
        [
          comment,
          db.insert(activities).select(sql`SELECT NULL, ${issue.project_id}, 3, ${issue.id}, NULL, ${replyId},
          ${JSON.stringify(activityContent)}, ${user.id}, ${now} WHERE ${stillAsRead}`),
          db.insert(notifications).select(
            sql`SELECT NULL, users.id, ${issue.project_id}, ${issue.id}, a.comment_id, a.id,
          ${reason}, 0, ${user.id}, ${now}, 0, NULL, 1, NULL, ${origin}, ${Date.now() + REPLY_MAIL_DELAY_MS}, 0, NULL, 0
          FROM json_each(${JSON.stringify(rows)}) recipient
          JOIN users ON users.id = json_extract(recipient.value, '$.id')
          JOIN activities a ON a.comment_id = ${replyId} AND a.issue_id = ${issue.id}
          WHERE ${recipientAccess(issue.project_id, isInternal)} AND ${stillAsRead}
            AND ${wantsReplyNotification(issue.id, reason)}`
          ),
          queueReplyWebhooks(env.DB, issue.project_id, replyId, commentText, isInternal ? sql`0` : stillAsRead),
          db
            .update(notifications)
            .set({
              is_read: 1,
              inbox_action: action,
              read_version: sql`${notifications.read_version} + CASE WHEN ${notifications.is_read} = 1 THEN 1 ELSE 0 END`,
            })
            .where(and(eq(notifications.id, inboxReply.notificationId), stillAsRead)),
          db
            .insert(commentReplyRequests)
            .select(
              sql`SELECT id, ${inboxReply.requestId}, ${inboxReply.fingerprint}, ${replyId}, read_version FROM notifications WHERE id = ${inboxReply.notificationId} AND inbox_action = ${action}`
            ),
          db
            .insert(commentInboxReplies)
            .select(sql`SELECT ${inboxReply.notificationId}, ${replyId} WHERE ${claimed}`)
            .onConflictDoUpdate({ target: commentInboxReplies.notification_id, set: { reply_id: sql`excluded.reply_id` } }),
          db
            .select({ read_version: notifications.read_version })
            .from(notifications)
            .where(eq(notifications.id, inboxReply.notificationId)),
          guardedAuditLog(env.DB, inboxReply.audit, claimed),
        ],
        stillAsRead
      );
      const [posted, , , , , , , cards] = batch.results;
      commentMeta = posted.meta;
      queued = batch.queued;
      readVersion = cards.at(0)?.read_version;
    } else {
      const [first, ...rest] = [
        ...(hasComment ? [comment] : []),
        ...(categories ? buildCategorySyncStatements(env.DB, issue.id, categories.next.slice(1), stillAsRead) : []),
        ...buildPeopleSyncStatements(
          env.DB,
          issue.id,
          {
            assigneeIds: assigneesChanged ? nextAssigneeIds : undefined,
            reviewerIds: reviewersChanged ? nextReviewerIds : undefined,
            ballHolderId: ballChanged ? nextBallHolderId : undefined,
          },
          now,
          stillAsRead
        ),
        ...(written ? [update] : []),
      ];
      const savedBatch = await commitIssueChange(env, event, [first, ...rest], stillAsRead);
      queued = savedBatch.queued;
      if (written) [saved] = savedBatch.results.at(-1) as [IssueRow?];
      if (hasComment) commentMeta = (savedBatch.results[0] as D1Result).meta;
    }
    if (!saved || (commentMeta && !commentMeta.changes)) {
      const current = await loadIssueConflictSnapshot(env.DB, issue.id, issue);
      return { error: CONFLICT_MESSAGE, conflict: true, current, issue: null, changeLog: null, commentId: null };
    }
    updated = saved;
    commentId = commentMeta?.last_row_id ?? null;
  }
  if (body.description !== undefined) {
    await claimInlineAttachments(env.DB, {
      projectId: issue.project_id,
      userId: user.id,
      text: String(body.description),
      issueId: issue.id,
    });
  }

  if (commentId !== null) {
    if (inboxReply) {
      if (!isInternal) dispatchEvents(env, ctx, queued);
    } else {
      const activityId = await recordActivity(env.DB, {
        projectId: issue.project_id,
        type: changeLog.length > 0 ? 2 : 3,
        issueId: issue.id,
        commentId,
        content: activityContent,
        userId: user.id,
      });

      await notifyUsersAndEmail(env, ctx, { ...(await notificationInput()), commentId, activityId });
    }

    if (!isInternal && !inboxReply) {
      const statusName =
        changeLog.find((c) => c.field === 'status_id')?.new || (statusIdForWebhook ? resolveFk('statuses', statusIdForWebhook) : '未設定');
      dispatchProjectWebhooks(
        env,
        ctx,
        {
          ...change,
          payload: { ...change.payload, issue_id: issue.id, status_name: statusName, comment: commentText },
        },
        queued
      );
    }
  }

  const textChanged = body.summary !== undefined || body.description !== undefined || Boolean(commentText);
  if (textChanged) {
    await reindexIssue(env.DB, issue.id);
  } else if (written) {
    await touchIssueSearchUpdatedAt(env.DB, issue.id, now);
  }

  const [hydrated] = await hydrateIssuesWithPeople(env.DB, [updated]);
  if (written && body.description !== undefined)
    await refreshDiagramMentions(env, 'issue', issue.id, user.id, origin, updated.description ?? '');
  if (commentId !== null) await refreshDiagramMentions(env, 'comment', commentId, user.id, origin, commentText);
  return { error: null, issue: hydrated, changeLog, commentId, readVersion };
}

export type NewIssuePlan = CurrentIssuePeople & { issueKey: string; summary: string; description: string; now: string };

/**
 * Reserve the issue number once; never reuse it after a failed write. The caller can append writes that
 * resolve the new row by its unique key. D1 commits them together with the issue, categories and people.
 */
export async function insertNewIssue(
  env: Env,
  user: AuthUser,
  project: Pick<ProjectRow, 'id' | 'project_key'>,
  body: CheckedIssueInput,
  customFields: CustomFieldValues,
  times: Partial<Record<TimeField, string>>,
  related?: (plan: NewIssuePlan) => D1PreparedStatement[]
) {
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
  const seq = rawBatchItem(
    env.DB,
    orm(env.DB)
      .update(projects)
      .set({ issue_seq: sql`${projects.issue_seq} + 1`, updated_at: now })
      .where(eq(projects.id, project.id))
      .returning({ issue_seq: projects.issue_seq })
  );
  const firstType = issueTypeId
    ? null
    : rawBatchItem(
        env.DB,
        orm(env.DB)
          .select({ id: issueTypes.id })
          .from(issueTypes)
          .where(eq(issueTypes.project_id, project.id))
          .orderBy(issueTypes.display_order)
          .limit(1)
      );
  const initStmts = firstType ? [seq.statement, firstType.statement] : [seq.statement];
  const needStatusIdx = !statusId
    ? initStmts.push(env.DB.prepare('SELECT id FROM statuses WHERE project_id = ? ORDER BY display_order ASC LIMIT 1').bind(project.id)) - 1
    : -1;
  const initRes = await env.DB.batch(initStmts);
  const nextSeq = seq.rows(initRes[0])[0].issue_seq;
  if (firstType) issueTypeId = firstType.rows(initRes[1])[0]?.id ?? null;
  if (needStatusIdx !== -1) statusId = (initRes[needStatusIdx].results[0] as Pick<StatusRow, 'id'> | undefined)?.id ?? null;

  const issueKey = `${project.project_key}-${nextSeq}`;
  const hours = (v: unknown) => (v !== '' && v != null ? Number(v) : null);
  const db = orm(env.DB);
  const insertIssue = db
    .insert(issues)
    .values({
      project_id: project.id,
      key_id: nextSeq,
      issue_key: issueKey,
      parent_issue_id: body.parent_issue_id ? Number(body.parent_issue_id) : null,
      issue_type_id: issueTypeId,
      summary,
      description,
      status_id: statusId,
      priority_id: body.priority_id ? Number(body.priority_id) : 3,
      assignee_id: primaryAssigneeId,
      category_id: categoryIds[0] ?? null,
      milestone_id: body.milestone_id ? Number(body.milestone_id) : null,
      start_date: String(body.start_date || ''),
      due_date: String(body.due_date || ''),
      ...times,
      estimated_hours: hours(body.estimated_hours),
      actual_hours: hours(body.actual_hours),
      custom_fields_json: JSON.stringify(customFields),
      created_by: user.id,
      updated_by: user.id,
      created_at: now,
      updated_at: now,
    })
    .returning();
  const plan = { issueKey, summary, description, now, assigneeIds, reviewerIds, ballHolderId };
  const first = rawBatchItem(env.DB, insertIssue);
  const categories = insertCategoriesOfNewIssue(env.DB, issueKey, categoryIds.slice(1)).toSQL();
  const writes = [first.statement, env.DB.prepare(categories.sql).bind(...categories.params)];
  for (const [role, ids] of [
    ['assignee', assigneeIds],
    ['reviewer', reviewerIds],
  ] as const) {
    if (ids.length)
      writes.push(
        env.DB.prepare(
          `INSERT INTO issue_assignees (issue_id, user_id, role, created_at)
        SELECT i.id, u.value, ?, ? FROM issues i, json_each(?) u WHERE i.issue_key=? ORDER BY u.key`
        ).bind(role, now, JSON.stringify(ids), issueKey)
      );
  }
  if (ballHolderId !== null)
    writes.push(
      env.DB.prepare('INSERT INTO issue_ball_holders (issue_id,user_id,updated_at) SELECT id,?,? FROM issues WHERE issue_key=?').bind(
        ballHolderId,
        now,
        issueKey
      )
    );
  const change = { projectId: project.id, event: 'issue.created', actor: user, payload: { issue_key: issueKey, summary } };
  const {
    results: [result],
    queued,
  } = await commitRawIssueChange(env, change, [...writes, ...(related?.(plan) ?? [])])
    // A reference deleted since the input was checked fails on its foreign key. Check again to say which.
    .catch(async (err: unknown) => {
      const again = await checkIssueInput(env.DB, project.id, body);
      throw again.error === null ? err : new IssueValidationError(again.error);
    });
  return { created: first.rows(result)[0], plan, change, queued };
}

export async function notifyNewIssue(
  env: Env,
  ctx: BackgroundContext,
  user: Pick<AuthUser, 'id' | 'name'>,
  projectId: number,
  issueId: number,
  activityId: number | null,
  origin: string,
  { issueKey, summary, description, assigneeIds, reviewerIds, ballHolderId }: NewIssuePlan,
  explicit: number[],
  beforeDelivery?: () => Promise<void>
) {
  const notifyList: number[] = [...assigneeIds, ...reviewerIds];
  if (ballHolderId !== null) notifyList.push(ballHolderId);
  notifyList.push(user.id, ...explicit);
  const mentioned = await resolveMentionUserIds(env.DB, `${summary}\n${description}`);
  notifyList.push(...mentioned);
  return notifyUsersAndEmail(env, ctx, {
    beforeDelivery,
    userIds: notifyList,
    sender: user,
    origin,
    projectId,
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
  /** Start/due times validated by `resolveTimes`. */
  times: Partial<Record<TimeField, string>> = {}
): Promise<HydratedIssue<IssueRow>> {
  const { created, plan, change, queued } = await insertNewIssue(env, user, project, body, customFields, times);
  const { issueKey, summary, description } = plan;
  const issueId = created.id;
  await refreshDiagramMentions(env, 'issue', issueId, user.id, origin, description);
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

  const explicit = Array.isArray(body.notify_user_ids) ? body.notify_user_ids.map(Number) : [];
  await notifyNewIssue(env, ctx, user, project.id, issueId, activityId, origin, plan, explicit);
  dispatchProjectWebhooks(
    env,
    ctx,
    {
      ...change,
      payload: { ...change.payload, issue_id: issueId, description: description.slice(0, 500) },
    },
    queued
  );

  const [hydrated] = await hydrateIssuesWithPeople(env.DB, [created]);
  return hydrated;
}
