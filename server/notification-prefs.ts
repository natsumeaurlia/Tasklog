import { and, eq, isNotNull, sql, type SQL } from 'drizzle-orm';
import { union } from 'drizzle-orm/sqlite-core';
import { nowSql } from './http.ts';
import { orm } from './orm.ts';
import {
  issueAssignees,
  issueBallHolders,
  issueComments,
  issueNotificationMutes,
  issueWatchers,
  notificationSnoozes,
  userNotificationPrefs,
} from './schema.ts';
import type { NotificationMode, RequestBody } from './types.ts';

export const NOTIFICATION_TABS = ['active', 'snoozed', 'mentions'] as const;
export type NotificationTab = (typeof NOTIFICATION_TABS)[number];
export const SNOOZE_PRESETS = ['1h', '3h', 'tomorrow', 'clear'] as const;

/** Default timezone offset in minutes matching Date.prototype.getTimezoneOffset() for Asia/Tokyo (UTC+9). */
const DEFAULT_TZ_OFFSET_MIN = -540;
const MIN_TZ_OFFSET_MIN = -840;
const MAX_TZ_OFFSET_MIN = 840;

export function toSqlUtc(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

export function parseNotificationMode(value: unknown): NotificationMode | null {
  return value === 'all' || value === 'mentions_only' ? value : null;
}

export function parseNotificationTab(value: string | null | undefined): NotificationTab | null {
  if (!value) return 'active';
  return value === 'active' || value === 'snoozed' || value === 'mentions' ? value : null;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** Parses a UTC SQL datetime (`YYYY-MM-DD HH:MM:SS`) or ISO 8601 timestamp with timezone into SQL UTC format. */
export function parseSqlOrIsoUtc(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const sqlMatch = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (sqlMatch) {
    const [, y, m, d, hh, mm, ss] = sqlMatch.map(Number);
    if (!isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) return null;
    const dt = new Date(`${trimmed.replace(' ', 'T')}Z`);
    return Number.isNaN(dt.getTime()) ? null : toSqlUtc(dt);
  }

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(trimmed);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const hh = Number(isoMatch[4]);
    const mm = Number(isoMatch[5]);
    const ss = isoMatch[6] ? Number(isoMatch[6]) : 0;
    if (!isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) return null;
    const dt = new Date(trimmed);
    return Number.isNaN(dt.getTime()) ? null : toSqlUtc(dt);
  }

  return null;
}

export type SnoozeTargetResult = { ok: true; snoozedUntil: string | null } | { ok: false; message: string };

/** Resolves a snooze request body (`preset` or `snoozed_until`) into a SQL UTC timestamp or `null` to clear. */
export function resolveSnoozeTarget(body: RequestBody, now = new Date()): SnoozeTargetResult {
  let tz = DEFAULT_TZ_OFFSET_MIN;
  if (body.tz !== undefined && body.tz !== null && body.tz !== '') {
    const parsedTz = Number(body.tz);
    if (!Number.isInteger(parsedTz) || parsedTz < MIN_TZ_OFFSET_MIN || parsedTz > MAX_TZ_OFFSET_MIN) {
      return { ok: false, message: 'tz は -840 から 840 の整数で指定してください' };
    }
    tz = parsedTz;
  }

  if (body.preset !== undefined && body.preset !== null && body.preset !== '') {
    if (body.preset === 'clear') return { ok: true, snoozedUntil: null };
    if (body.preset === '1h') return { ok: true, snoozedUntil: toSqlUtc(new Date(now.getTime() + 60 * 60 * 1000)) };
    if (body.preset === '3h') return { ok: true, snoozedUntil: toSqlUtc(new Date(now.getTime() + 3 * 60 * 60 * 1000)) };
    if (body.preset === 'tomorrow') {
      const localMs = now.getTime() - tz * 60 * 1000;
      const local = new Date(localMs);
      const tomorrow9amLocalMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1, 9, 0, 0);
      return { ok: true, snoozedUntil: toSqlUtc(new Date(tomorrow9amLocalMs + tz * 60 * 1000)) };
    }
    return { ok: false, message: "preset は '1h', '3h', 'tomorrow', 'clear' のいずれかを指定してください" };
  }

  if ('snoozed_until' in body) {
    if (body.snoozed_until === null || body.snoozed_until === '') return { ok: true, snoozedUntil: null };
    if (typeof body.snoozed_until !== 'string') {
      return { ok: false, message: 'snoozed_until は日時文字列または null で指定してください' };
    }
    const parsed = parseSqlOrIsoUtc(body.snoozed_until);
    if (!parsed) {
      return {
        ok: false,
        message: 'snoozed_until の日時形式が正しくありません（UTC の ISO 8601 または YYYY-MM-DD HH:MM:SS 形式で指定してください）',
      };
    }
    return { ok: true, snoozedUntil: parsed };
  }

  return { ok: false, message: 'preset または snoozed_until を指定してください' };
}

export async function getUserNotificationMode(db: D1Database, userId: number): Promise<NotificationMode> {
  const row = await orm(db)
    .select({ mode: userNotificationPrefs.mode })
    .from(userNotificationPrefs)
    .where(eq(userNotificationPrefs.user_id, userId))
    .get();
  return row?.mode === 'mentions_only' ? 'mentions_only' : 'all';
}

export async function setUserNotificationMode(db: D1Database, userId: number, mode: NotificationMode): Promise<NotificationMode> {
  await orm(db)
    .insert(userNotificationPrefs)
    .values({ user_id: userId, mode, updated_at: nowSql() })
    .onConflictDoUpdate({
      target: userNotificationPrefs.user_id,
      set: { mode: sql`excluded.mode`, updated_at: sql`excluded.updated_at` },
    });
  return mode;
}

export async function isIssueMuted(db: D1Database, issueId: number, userId: number): Promise<boolean> {
  const row = await orm(db)
    .select({ muted: sql`1` })
    .from(issueNotificationMutes)
    .where(and(eq(issueNotificationMutes.issue_id, issueId), eq(issueNotificationMutes.user_id, userId)))
    .get();
  return row !== undefined;
}

export async function setIssueMute(db: D1Database, issueId: number, userId: number, muted: boolean): Promise<boolean> {
  if (muted) {
    await db
      .prepare('INSERT OR IGNORE INTO issue_notification_mutes (issue_id, user_id, created_at) VALUES (?, ?, ?)')
      .bind(issueId, userId, nowSql())
      .run();
    return true;
  }
  await orm(db)
    .delete(issueNotificationMutes)
    .where(and(eq(issueNotificationMutes.issue_id, issueId), eq(issueNotificationMutes.user_id, userId)));
  return false;
}

export async function setNotificationSnooze(
  db: D1Database,
  notificationId: number,
  userId: number,
  snoozedUntil: string | null
): Promise<void> {
  if (snoozedUntil === null) {
    await orm(db)
      .delete(notificationSnoozes)
      .where(and(eq(notificationSnoozes.notification_id, notificationId), eq(notificationSnoozes.user_id, userId)));
    return;
  }
  await orm(db)
    .insert(notificationSnoozes)
    .values({ notification_id: notificationId, user_id: userId, snoozed_until: snoozedUntil, created_at: nowSql() })
    .onConflictDoUpdate({
      target: notificationSnoozes.notification_id,
      set: { snoozed_until: sql`excluded.snoozed_until`, created_at: sql`excluded.created_at` },
    });
}

export interface GatherParticipantsInput {
  issueId: number;
  createdBy: number | null;
  assigneeIds?: (number | null | undefined)[];
  explicitNotifyIds?: (number | null | undefined)[];
  mentionedIds?: number[];
}

/**
 * Gathers every stakeholder of an issue so updates and comments do not depend on manual recipient selection:
 * creator, assignees, watchers, prior commenters, explicitly selected users, and mentioned users.
 */
export async function gatherIssueParticipants(
  d1: D1Database,
  { issueId, createdBy, assigneeIds = [], explicitNotifyIds = [], mentionedIds = [] }: GatherParticipantsInput
): Promise<number[]> {
  const db = orm(d1);
  const results = await union(
    db.select({ user_id: issueWatchers.user_id }).from(issueWatchers).where(eq(issueWatchers.issue_id, issueId)),
    db.select({ user_id: issueAssignees.user_id }).from(issueAssignees).where(eq(issueAssignees.issue_id, issueId)),
    db
      .select({ user_id: sql<number>`${issueBallHolders.user_id}` })
      .from(issueBallHolders)
      .where(and(eq(issueBallHolders.issue_id, issueId), isNotNull(issueBallHolders.user_id))),
    db
      .select({ user_id: sql<number>`${issueComments.created_by}` })
      .from(issueComments)
      .where(and(eq(issueComments.issue_id, issueId), isNotNull(issueComments.created_by)))
  );

  const combined = new Set<number>();
  for (const row of results) {
    if (Number.isInteger(row.user_id) && row.user_id > 0) combined.add(row.user_id);
  }
  for (const id of [createdBy, ...assigneeIds, ...explicitNotifyIds, ...mentionedIds]) {
    if (typeof id === 'number' && Number.isInteger(id) && id > 0) combined.add(id);
  }
  return [...combined];
}

export interface FilterNotifiableInput {
  userIds: number[];
  issueId: number | null;
  reason: string;
  reasonFor?: (userId: number) => string | undefined;
}

/** Apply the same preferences to the users row at insert time and just before sending a reply email. */
export function wantsReplyNotification(issueId: number, reason: SQL) {
  return sql`(${reason} = 'mention' OR (
    NOT EXISTS (SELECT 1 FROM issue_notification_mutes m WHERE m.issue_id = ${issueId} AND m.user_id = users.id)
    AND (${reason} IN ('assign', 'ball')
      OR NOT EXISTS (SELECT 1 FROM user_notification_prefs p WHERE p.user_id = users.id AND p.mode = 'mentions_only'))
  ))`;
}

export function allowsNotification(reason: string, muted: boolean, mentionsOnly: boolean) {
  if (reason === 'mention') return true;
  if (muted) return false;
  return !mentionsOnly || reason === 'assign' || reason === 'ball';
}

export async function filterNotifiableUsers(
  d1: D1Database,
  { userIds, issueId, reason, reasonFor }: FilterNotifiableInput
): Promise<number[]> {
  if (userIds.length === 0) return [];
  const db = orm(d1);
  // A toJSON that returns undefined must stay a binding, so D1 still rejects it.
  const amongUsers = sql`IN (SELECT value FROM json_each(${sql.param(JSON.stringify(userIds))}))`;
  const mentionsOnly = db
    .select({ user_id: userNotificationPrefs.user_id })
    .from(userNotificationPrefs)
    .where(and(eq(userNotificationPrefs.mode, 'mentions_only'), sql`${userNotificationPrefs.user_id} ${amongUsers}`));
  const [mentionsOnlyRows, mutedRows = []] = await db.batch(
    issueId === null
      ? [mentionsOnly]
      : [
          mentionsOnly,
          db
            .select({ user_id: issueNotificationMutes.user_id })
            .from(issueNotificationMutes)
            .where(and(eq(issueNotificationMutes.issue_id, issueId), sql`${issueNotificationMutes.user_id} ${amongUsers}`)),
        ]
  );
  const mentionsOnlyUsers = new Set(mentionsOnlyRows.map((r) => r.user_id));
  const mutedUsers = new Set(mutedRows.map((r) => r.user_id));

  return userIds.filter((uid) => allowsNotification(reasonFor?.(uid) ?? reason, mutedUsers.has(uid), mentionsOnlyUsers.has(uid)));
}
