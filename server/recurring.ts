import { buildPeopleSyncStatements } from './assignees.ts';
import { buildCategorySyncStatements } from './categories.ts';
import { notifyUsersAndEmail, recordActivity } from './db.ts';
import type { BackgroundContext } from './db.ts';
import { extractMentions } from './http.ts';
import { upsertSearchIndex } from './jp-search.ts';
import type {
  AuthUser,
  Env,
  IssueRow,
  IssueTypeRow,
  ProjectRow,
  RecurringFrequency,
  RecurringIssueRow,
  RequestBody,
  StatusRow,
  UserRow,
} from './types.ts';
import { dispatchProjectWebhooks } from './webhooks.ts';

export const RECURRING_FREQUENCIES: readonly RecurringFrequency[] = ['daily', 'weekly', 'monthly'];
export const DEFAULT_RECURRING_TIMEZONE = 'Asia/Tokyo';
export const MAX_RECURRING_PER_TICK = 50;

const VALID_PRIORITIES = new Set([2, 3, 4]);
const JA_WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'] as const;
const dtfCache = new Map<string, Intl.DateTimeFormat>();

export interface LocalDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

export interface RecurringScheduleSpec {
  frequency: RecurringFrequency;
  interval_value: number;
  day_of_week: number | null;
  day_of_month: number | null;
  run_hour: number;
  timezone: string;
}

export interface RecurringRuleListItem extends RecurringIssueRow {
  issue_type_name: string | null;
  issue_type_color: string | null;
  assignee_name: string | null;
  assignee_color: string | null;
  category_name: string | null;
  milestone_name: string | null;
  creator_name: string | null;
}

export interface ValidatedRecurringInput {
  name: string;
  summary_template: string;
  description_template: string;
  issue_type_id: number | null;
  priority_id: number;
  assignee_id: number | null;
  category_id: number | null;
  milestone_id: number | null;
  frequency: RecurringFrequency;
  interval_value: number;
  day_of_week: number | null;
  day_of_month: number | null;
  run_hour: number;
  timezone: string;
  due_offset_days: number | null;
  active: number;
}

export interface RecurringRunOptions {
  env?: Pick<Env, 'DB' | 'APP_URL'> & Partial<Env>;
  ctx?: BackgroundContext;
  origin?: string;
  actor?: AuthUser | null;
  limit?: number;
}

export interface ExecuteRecurringOptions extends RecurringRunOptions {
  /** When true, advances `next_run_at` atomically before creating the issue. Defaults to false for manual test runs. */
  advanceSchedule?: boolean;
}

export interface ExecuteRecurringResult {
  issue: IssueRow;
  rule: RecurringRuleListItem;
}

export interface RecurringTickResult {
  checked: number;
  created: number;
  skipped: number;
  failed: number;
  issueKeys: string[];
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Formats a Date as UTC `YYYY-MM-DD HH:MM:SS` matching D1 / SQLite datetime('now'). */
export function formatSqlUtc(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

/** Parses a UTC `YYYY-MM-DD HH:MM:SS` (or ISO) string into a Date. */
export function parseSqlUtc(sql: string): Date {
  const normalized = sql.includes('T') ? sql : `${sql.replace(' ', 'T')}Z`;
  return new Date(normalized);
}

/** Returns true when `timeZone` is a recognized IANA time zone identifier. */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch (err) {
    if (err instanceof RangeError) return false;
    throw err;
  }
}

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dtfCache.set(timeZone, fmt);
  }
  return fmt;
}

/** Number of days in a Gregorian calendar month (`month` is 1..12). */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Calendar arithmetic in pure UTC, immune to the host machine's local time zone. */
function addCalendarDays(year: number, month: number, day: number, deltaDays: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** Extracts wall-clock date/time fields of `date` in `timeZone`. */
export function getLocalDateTime(date: Date, timeZone: string): LocalDateTime {
  const parts = getFormatter(timeZone).formatToParts(date);
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, second, weekday };
}

/** Converts a wall-clock `(year, month, day, hour:00:00)` in `timeZone` to a UTC Date, handling DST transitions. */
export function localToUtc(year: number, month: number, day: number, hour: number, timeZone: string): Date {
  const targetMs = Date.UTC(year, month - 1, day, hour, 0, 0);
  const offsetAt = (utcMs: number): number => {
    const loc = getLocalDateTime(new Date(utcMs), timeZone);
    return Date.UTC(loc.year, loc.month - 1, loc.day, loc.hour, loc.minute, loc.second) - utcMs;
  };
  const offset1 = offsetAt(targetMs);
  const t1 = targetMs - offset1;
  const offset2 = offsetAt(t1);
  if (offset2 === offset1) return new Date(t1);
  const t2 = targetMs - offset2;
  const loc2 = getLocalDateTime(new Date(t2), timeZone);
  if (loc2.year === year && loc2.month === month && loc2.day === day && loc2.hour === hour) {
    return new Date(t2);
  }
  // Spring-forward nonexistent local hour: land on the first valid instant right after the gap.
  return new Date(t1);
}

/**
 * Computes the next scheduled UTC timestamp (`YYYY-MM-DD HH:MM:SS`) strictly after `fromDate`
 * in the rule's IANA time zone. Short months clamp `day_of_month` to the month's last day.
 */
export function computeNextRunAt(spec: RecurringScheduleSpec, fromDate: Date = new Date()): string {
  const tz = isValidTimeZone(spec.timezone) ? spec.timezone : DEFAULT_RECURRING_TIMEZONE;
  const interval = Math.max(1, Math.min(52, Math.trunc(spec.interval_value || 1)));
  const hour = Math.max(0, Math.min(23, Math.trunc(spec.run_hour)));
  const loc = getLocalDateTime(fromDate, tz);
  const fromMs = fromDate.getTime();

  if (spec.frequency === 'daily') {
    let dayOffset = 0;
    let candidate = localToUtc(loc.year, loc.month, loc.day, hour, tz);
    while (candidate.getTime() <= fromMs) {
      dayOffset += interval;
      const nextDate = addCalendarDays(loc.year, loc.month, loc.day, dayOffset);
      candidate = localToUtc(nextDate.year, nextDate.month, nextDate.day, hour, tz);
    }
    return formatSqlUtc(candidate);
  }

  if (spec.frequency === 'weekly') {
    const targetDow = spec.day_of_week !== null ? Math.max(0, Math.min(6, Math.trunc(spec.day_of_week))) : loc.weekday;
    let dayOffset = (targetDow - loc.weekday + 7) % 7;
    let targetDate = addCalendarDays(loc.year, loc.month, loc.day, dayOffset);
    let candidate = localToUtc(targetDate.year, targetDate.month, targetDate.day, hour, tz);
    while (candidate.getTime() <= fromMs) {
      dayOffset += interval * 7;
      targetDate = addCalendarDays(loc.year, loc.month, loc.day, dayOffset);
      candidate = localToUtc(targetDate.year, targetDate.month, targetDate.day, hour, tz);
    }
    return formatSqlUtc(candidate);
  }

  const targetDay = spec.day_of_month !== null ? Math.max(1, Math.min(31, Math.trunc(spec.day_of_month))) : loc.day;
  let monthIndex = loc.year * 12 + (loc.month - 1);
  const candidateFor = (idx: number): Date => {
    const y = Math.floor(idx / 12);
    const m = (idx % 12) + 1;
    const d = Math.min(targetDay, daysInMonth(y, m));
    return localToUtc(y, m, d, hour, tz);
  };
  let candidate = candidateFor(monthIndex);
  while (candidate.getTime() <= fromMs) {
    monthIndex += interval;
    candidate = candidateFor(monthIndex);
  }
  return formatSqlUtc(candidate);
}

/**
 * Advances a due rule's `next_run_at` strictly past `now` while preserving multi-day/week/month
 * cadence when a cron tick arrives slightly after the nominal slot.
 */
export function advanceNextRunAt(spec: RecurringScheduleSpec, previousNextRunAt: string, now: Date): string {
  const prev = parseSqlUtc(previousNextRunAt);
  const sixtyDaysMs = 60 * 86_400_000;
  if (Number.isNaN(prev.getTime()) || now.getTime() - prev.getTime() > sixtyDaysMs) {
    return computeNextRunAt(spec, now);
  }
  let cursor = prev;
  for (let i = 0; i < 120; i++) {
    const candidateSql = computeNextRunAt(spec, cursor);
    const candidate = parseSqlUtc(candidateSql);
    if (candidate.getTime() > now.getTime()) return candidateSql;
    cursor = candidate;
  }
  return computeNextRunAt(spec, now);
}

/** Computes `YYYY-MM-DD` due date as the run date in `timeZone` plus `offsetDays` calendar days. */
export function computeDueDate(runAt: Date, timeZone: string, offsetDays: number): string {
  const tz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_RECURRING_TIMEZONE;
  const loc = getLocalDateTime(runAt, tz);
  const target = addCalendarDays(loc.year, loc.month, loc.day, Math.trunc(offsetDays));
  return `${target.year}-${pad2(target.month)}-${pad2(target.day)}`;
}

/** Expands `{{date}}`, `{{year}}`, `{{month}}`, `{{day}}`, and `{{weekday}}` in the rule's time zone. */
export function renderRecurringTemplate(template: string, runAt: Date, timeZone: string = DEFAULT_RECURRING_TIMEZONE): string {
  const tz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_RECURRING_TIMEZONE;
  const loc = getLocalDateTime(runAt, tz);
  const tokens: Record<string, string> = {
    date: `${loc.year}-${pad2(loc.month)}-${pad2(loc.day)}`,
    year: String(loc.year),
    month: pad2(loc.month),
    day: pad2(loc.day),
    weekday: JA_WEEKDAYS[loc.weekday],
  };
  return template.replace(/\{\{\s*(date|year|month|day|weekday)\s*\}\}/g, (_, key: string) => tokens[key]);
}

function parseNullableInt(raw: unknown): { ok: true; value: number | null } | { ok: false } {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: null };
  const n = Number(raw);
  if (!Number.isInteger(n)) return { ok: false };
  return { ok: true, value: n };
}

function parseOptionalId(raw: unknown, fallback: number | null): { ok: true; value: number | null } | { ok: false } {
  if (raw === undefined) return { ok: true, value: fallback };
  if (raw === null || raw === '') return { ok: true, value: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return { ok: false };
  return { ok: true, value: n };
}

/** Validates create/update request payloads for recurring issue rules. */
export function parseRecurringInput(
  body: RequestBody,
  existing: RecurringIssueRow | null
): { error: string; input: null } | { error: null; input: ValidatedRecurringInput } {
  const fail = (message: string) => ({ error: message, input: null });

  const name = body.name !== undefined ? String(body.name).trim() : (existing?.name ?? '');
  if (!name) return fail('ルール名を入力してください');
  if (name.length > 120) return fail('ルール名は120文字以内で入力してください');

  const summaryTemplate = body.summary_template !== undefined ? String(body.summary_template).trim() : (existing?.summary_template ?? '');
  if (!summaryTemplate) return fail('件名テンプレートを入力してください');
  if (summaryTemplate.length > 255) return fail('件名テンプレートは255文字以内で入力してください');

  const descriptionTemplate =
    body.description_template !== undefined ? String(body.description_template ?? '') : (existing?.description_template ?? '');
  if (descriptionTemplate.length > 20000) return fail('詳細テンプレートは20000文字以内で入力してください');

  const rawFreq = body.frequency !== undefined ? String(body.frequency).trim() : (existing?.frequency ?? '');
  if (!RECURRING_FREQUENCIES.includes(rawFreq as RecurringFrequency)) {
    return fail('繰り返し頻度は daily / weekly / monthly のいずれかを指定してください');
  }
  const frequency = rawFreq as RecurringFrequency;

  const intervalRaw = body.interval_value !== undefined ? body.interval_value : (existing?.interval_value ?? 1);
  const intervalParsed = parseNullableInt(intervalRaw);
  if (!intervalParsed.ok || intervalParsed.value === null || intervalParsed.value < 1 || intervalParsed.value > 52) {
    return fail('間隔は1から52の整数で指定してください');
  }

  let dayOfWeek: number | null = null;
  if (frequency === 'weekly') {
    const rawDow = body.day_of_week !== undefined ? body.day_of_week : existing?.day_of_week;
    const parsedDow = parseNullableInt(rawDow);
    if (!parsedDow.ok) return fail('曜日は0（日曜）から6（土曜）の整数で指定してください');
    const resolvedDow = parsedDow.value ?? 1;
    if (resolvedDow < 0 || resolvedDow > 6) return fail('曜日は0（日曜）から6（土曜）の整数で指定してください');
    dayOfWeek = resolvedDow;
  }

  let dayOfMonth: number | null = null;
  if (frequency === 'monthly') {
    const rawDom = body.day_of_month !== undefined ? body.day_of_month : existing?.day_of_month;
    const parsedDom = parseNullableInt(rawDom);
    if (!parsedDom.ok) return fail('実行日は1から31の整数で指定してください');
    const resolvedDom = parsedDom.value ?? 1;
    if (resolvedDom < 1 || resolvedDom > 31) return fail('実行日は1から31の整数で指定してください');
    dayOfMonth = resolvedDom;
  }

  const runHourRaw = body.run_hour !== undefined ? body.run_hour : (existing?.run_hour ?? 9);
  const runHourParsed = parseNullableInt(runHourRaw);
  if (!runHourParsed.ok || runHourParsed.value === null || runHourParsed.value < 0 || runHourParsed.value > 23) {
    return fail('実行時刻は0から23の整数で指定してください');
  }

  const timezone =
    body.timezone !== undefined
      ? String(body.timezone || DEFAULT_RECURRING_TIMEZONE).trim()
      : (existing?.timezone ?? DEFAULT_RECURRING_TIMEZONE);
  if (!isValidTimeZone(timezone)) {
    return fail('有効なタイムゾーン（例: Asia/Tokyo）を指定してください');
  }

  const dueOffsetRaw = body.due_offset_days !== undefined ? body.due_offset_days : existing?.due_offset_days;
  const dueOffsetParsed = parseNullableInt(dueOffsetRaw);
  if (!dueOffsetParsed.ok || (dueOffsetParsed.value !== null && (dueOffsetParsed.value < 0 || dueOffsetParsed.value > 365))) {
    return fail('期限日オフセットは0から365の整数で指定してください');
  }

  const priorityRaw = body.priority_id !== undefined ? body.priority_id : (existing?.priority_id ?? 3);
  const priorityParsed = parseNullableInt(priorityRaw);
  if (!priorityParsed.ok || priorityParsed.value === null || !VALID_PRIORITIES.has(priorityParsed.value)) {
    return fail('優先度は 2（高）/ 3（中）/ 4（低）のいずれかを指定してください');
  }

  const issueTypeId = parseOptionalId(body.issue_type_id, existing?.issue_type_id ?? null);
  if (!issueTypeId.ok) return fail('種別IDが正しくありません');
  const assigneeId = parseOptionalId(body.assignee_id, existing?.assignee_id ?? null);
  if (!assigneeId.ok) return fail('担当者IDが正しくありません');
  const categoryId = parseOptionalId(body.category_id, existing?.category_id ?? null);
  if (!categoryId.ok) return fail('カテゴリーIDが正しくありません');
  const milestoneId = parseOptionalId(body.milestone_id, existing?.milestone_id ?? null);
  if (!milestoneId.ok) return fail('マイルストーンIDが正しくありません');

  const active = body.active !== undefined ? (body.active ? 1 : 0) : (existing?.active ?? 1);

  return {
    error: null,
    input: {
      name,
      summary_template: summaryTemplate,
      description_template: descriptionTemplate,
      issue_type_id: issueTypeId.value,
      priority_id: priorityParsed.value,
      assignee_id: assigneeId.value,
      category_id: categoryId.value,
      milestone_id: milestoneId.value,
      frequency,
      interval_value: intervalParsed.value,
      day_of_week: dayOfWeek,
      day_of_month: dayOfMonth,
      run_hour: runHourParsed.value,
      timezone,
      due_offset_days: dueOffsetParsed.value,
      active,
    },
  };
}

/** Verifies referenced issue type, category, milestone, and assignee belong to `projectId`. */
export async function checkRecurringReferences(
  db: D1Database,
  projectId: number,
  input: ValidatedRecurringInput,
  existing: RecurringIssueRow | null
): Promise<string | null> {
  const checks: { stmt: D1PreparedStatement; message: string }[] = [];
  const owned: [keyof Pick<ValidatedRecurringInput, 'issue_type_id' | 'category_id' | 'milestone_id'>, string, string][] = [
    ['issue_type_id', 'issue_types', '種別'],
    ['category_id', 'categories', 'カテゴリー'],
    ['milestone_id', 'milestones', 'マイルストーン'],
  ];
  for (const [field, table, label] of owned) {
    const id = input[field];
    if (id !== null && id !== existing?.[field]) {
      checks.push({
        stmt: db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND project_id = ?`).bind(id, projectId),
        message: `${label}にはこのプロジェクトのものを指定してください`,
      });
    }
  }
  if (input.assignee_id !== null && input.assignee_id !== existing?.assignee_id) {
    checks.push({
      stmt: db
        .prepare(
          `SELECT 1 FROM users u WHERE u.id = ? AND (u.role = 'admin'
             OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ? AND pm.user_id = u.id))`
        )
        .bind(input.assignee_id, projectId),
      message: '担当者にはこのプロジェクトのメンバーを指定してください',
    });
  }
  if (checks.length === 0) return null;
  const results = await db.batch(checks.map((c) => c.stmt));
  const failed = results.findIndex((r) => r.results.length === 0);
  return failed === -1 ? null : checks[failed].message;
}

const RULE_LIST_SELECT = `
  SELECT r.*,
         it.name AS issue_type_name,
         it.color AS issue_type_color,
         au.name AS assignee_name,
         au.avatar_color AS assignee_color,
         c.name AS category_name,
         m.name AS milestone_name,
         cu.name AS creator_name
    FROM recurring_issues r
    LEFT JOIN issue_types it ON it.id = r.issue_type_id AND it.project_id = r.project_id
    LEFT JOIN users au ON au.id = r.assignee_id
    LEFT JOIN categories c ON c.id = r.category_id AND c.project_id = r.project_id
    LEFT JOIN milestones m ON m.id = r.milestone_id AND m.project_id = r.project_id
    LEFT JOIN users cu ON cu.id = r.created_by`;

export async function listRecurringRules(db: D1Database, projectId: number): Promise<RecurringRuleListItem[]> {
  const { results } = await db
    .prepare(`${RULE_LIST_SELECT} WHERE r.project_id = ? ORDER BY r.active DESC, r.id DESC`)
    .bind(projectId)
    .all<RecurringRuleListItem>();
  return results;
}

export async function getRecurringRuleById(db: D1Database, projectId: number, ruleId: number): Promise<RecurringRuleListItem | null> {
  return db.prepare(`${RULE_LIST_SELECT} WHERE r.id = ? AND r.project_id = ?`).bind(ruleId, projectId).first<RecurringRuleListItem>();
}

async function resolveMentionUserIds(db: D1Database, text: string): Promise<number[]> {
  const handles = extractMentions(text);
  if (handles.length === 0) return [];
  const { results } = await db
    .prepare('SELECT id FROM users WHERE LOWER(user_id) IN (SELECT LOWER(value) FROM json_each(?))')
    .bind(JSON.stringify(handles))
    .all<Pick<UserRow, 'id'>>();
  return results.map((r) => r.id);
}

async function createIssueFromRule(
  db: D1Database,
  rule: RecurringIssueRow,
  project: Pick<ProjectRow, 'id' | 'project_key'>,
  runAt: Date,
  options: RecurringRunOptions
): Promise<IssueRow> {
  const nowStr = formatSqlUtc(runAt);
  const summary = renderRecurringTemplate(rule.summary_template, runAt, rule.timezone).trim() || rule.name;
  const description = renderRecurringTemplate(rule.description_template, runAt, rule.timezone);
  const dueDate = rule.due_offset_days !== null ? computeDueDate(runAt, rule.timezone, rule.due_offset_days) : '';

  const initStmts: D1PreparedStatement[] = [
    db.prepare('UPDATE projects SET issue_seq = issue_seq + 1, updated_at = ? WHERE id = ? RETURNING issue_seq').bind(nowStr, project.id),
    db.prepare('SELECT id FROM statuses WHERE project_id = ? ORDER BY is_closed ASC, display_order ASC, id ASC LIMIT 1').bind(project.id),
  ];
  const needTypeIdx =
    rule.issue_type_id === null
      ? initStmts.push(
          db.prepare('SELECT id FROM issue_types WHERE project_id = ? ORDER BY display_order ASC, id ASC LIMIT 1').bind(project.id)
        ) - 1
      : -1;

  const initRes = await db.batch(initStmts);
  const nextSeq = (initRes[0].results[0] as Pick<ProjectRow, 'issue_seq'>).issue_seq;
  const statusId = (initRes[1].results[0] as Pick<StatusRow, 'id'> | undefined)?.id ?? null;
  const issueTypeId =
    needTypeIdx !== -1 ? ((initRes[needTypeIdx].results[0] as Pick<IssueTypeRow, 'id'> | undefined)?.id ?? null) : rule.issue_type_id;

  const issueKey = `${project.project_key}-${nextSeq}`;
  const actorId = options.actor?.id ?? rule.created_by ?? null;

  const created = (await db
    .prepare(
      `INSERT INTO issues (
        project_id, key_id, issue_key, issue_type_id, summary, description,
        status_id, priority_id, assignee_id, category_id, milestone_id,
        start_date, due_date, custom_fields_json,
        created_by, updated_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, '{}', ?, ?, ?, ?)
      RETURNING *`
    )
    .bind(
      project.id,
      nextSeq,
      issueKey,
      issueTypeId,
      summary,
      description,
      statusId,
      rule.priority_id,
      rule.assignee_id,
      rule.category_id,
      rule.milestone_id,
      dueDate,
      actorId,
      actorId,
      nowStr,
      nowStr
    )
    .first<IssueRow>())!;

  const syncStmts = rule.assignee_id
    ? buildPeopleSyncStatements(
        db,
        created.id,
        { assigneeIds: [rule.assignee_id], reviewerIds: undefined, ballHolderId: undefined },
        nowStr
      )
    : [];
  if (rule.category_id) syncStmts.push(...buildCategorySyncStatements(db, created.id, [rule.category_id]));
  if (syncStmts.length > 0) await db.batch(syncStmts);
  await upsertSearchIndex(db, {
    entityType: 'issue',
    entityId: created.id,
    projectId: project.id,
    entityKey: issueKey,
    title: summary,
    body: description,
    updatedAt: created.updated_at,
  });

  const activityId = await recordActivity(db, {
    projectId: project.id,
    type: 1,
    issueId: created.id,
    content: {
      issue_key: issueKey,
      summary,
      description: description.slice(0, 140),
      recurring_rule_id: rule.id,
      recurring_rule_name: rule.name,
    },
    userId: actorId,
  });

  const notifyIds: number[] = [];
  if (rule.assignee_id) notifyIds.push(rule.assignee_id);
  const mentioned = await resolveMentionUserIds(db, description);
  notifyIds.push(...mentioned);

  const runEnv = (options.env ?? { DB: db }) as Env;
  const origin = options.origin ?? options.env?.APP_URL ?? '';
  // Scheduled runs originate from the system rather than the rule author, so self-assigned rules still notify the assignee.
  const sender = options.actor ? options.actor : { id: null, name: '繰り返しタスク' };

  if (notifyIds.length > 0) {
    await notifyUsersAndEmail(runEnv, options.ctx, {
      userIds: notifyIds,
      sender,
      origin,
      projectId: project.id,
      issueId: created.id,
      issueKey,
      summary,
      description,
      activityId,
      reason: 'create',
      mentionedIds: mentioned,
      assigneeId: rule.assignee_id,
    });
  }

  dispatchProjectWebhooks(runEnv, options.ctx, {
    projectId: project.id,
    event: 'issue.created',
    actor: options.actor ?? { name: '繰り返しタスク' },
    payload: { issue_id: created.id, issue_key: issueKey, summary, description: description.slice(0, 500) },
  });

  return created;
}

/**
 * Executes a single recurring rule immediately (for manual runs or targeted execution).
 * Leaves `next_run_at` untouched unless `options.advanceSchedule` is explicitly true.
 */
export async function executeRecurringRule(
  db: D1Database,
  ruleId: number,
  now: Date = new Date(),
  options: ExecuteRecurringOptions = {}
): Promise<ExecuteRecurringResult | null> {
  const rule = await db.prepare('SELECT * FROM recurring_issues WHERE id = ?').bind(ruleId).first<RecurringIssueRow>();
  if (!rule) return null;
  const project = await db
    .prepare('SELECT id, project_key FROM projects WHERE id = ?')
    .bind(rule.project_id)
    .first<Pick<ProjectRow, 'id' | 'project_key'>>();
  if (!project) return null;

  const nowStr = formatSqlUtc(now);
  if (options.advanceSchedule) {
    const nextRunAt = advanceNextRunAt(rule, rule.next_run_at, now);
    const claim = await db
      .prepare('UPDATE recurring_issues SET next_run_at = ?, last_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ?')
      .bind(nextRunAt, nowStr, nowStr, rule.id, rule.next_run_at)
      .run();
    if (!claim.meta.changes) return null;
  }

  const issue = await createIssueFromRule(db, rule, project, now, options);

  await db
    .prepare('UPDATE recurring_issues SET last_run_at = ?, last_issue_key = ?, updated_at = ? WHERE id = ?')
    .bind(nowStr, issue.issue_key, nowStr, rule.id)
    .run();

  const updated = (await getRecurringRuleById(db, project.id, rule.id))!;
  return { issue, rule: updated };
}

/**
 * Claims and executes due active recurring rules atomically, bounded per invocation to fit
 * Cloudflare Workers Free plan limits. Optimistic `WHERE id = ? AND next_run_at = ?` updates
 * prevent duplicate issue creation across concurrent cron invocations.
 */
export async function runDueRecurringIssues(
  db: D1Database,
  now: Date = new Date(),
  options: RecurringRunOptions = {}
): Promise<RecurringTickResult> {
  const nowStr = formatSqlUtc(now);
  const limit = Math.max(1, Math.min(MAX_RECURRING_PER_TICK, Math.trunc(options.limit ?? MAX_RECURRING_PER_TICK)));

  const { results: dueRules } = await db
    .prepare(
      `SELECT r.*, p.project_key
         FROM recurring_issues r
         JOIN projects p ON p.id = r.project_id
        WHERE r.active = 1
          AND r.next_run_at <= ?
          AND p.archived = 0
        ORDER BY r.next_run_at ASC, r.id ASC
        LIMIT ?`
    )
    .bind(nowStr, limit)
    .all<RecurringIssueRow & { project_key: string }>();

  const result: RecurringTickResult = {
    checked: dueRules.length,
    created: 0,
    skipped: 0,
    failed: 0,
    issueKeys: [],
  };

  for (const row of dueRules) {
    const nextRunAt = advanceNextRunAt(row, row.next_run_at, now);
    const claim = await db
      .prepare('UPDATE recurring_issues SET next_run_at = ?, last_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ?')
      .bind(nextRunAt, nowStr, nowStr, row.id, row.next_run_at)
      .run();

    if (!claim.meta.changes) {
      result.skipped += 1;
      continue;
    }

    try {
      const issue = await createIssueFromRule(db, row, { id: row.project_id, project_key: row.project_key }, now, options);
      await db
        .prepare('UPDATE recurring_issues SET last_issue_key = ?, updated_at = ? WHERE id = ?')
        .bind(issue.issue_key, nowStr, row.id)
        .run();
      result.created += 1;
      result.issueKeys.push(issue.issue_key);
    } catch (err) {
      console.error(`Failed to execute recurring issue rule #${row.id}:`, err);
      result.failed += 1;
    }
  }

  return result;
}
