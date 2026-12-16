import { and, asc, count, desc, eq, exists, gte, lt, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { defineHandler } from 'void';
import { AUDIT_CATEGORIES, AUDIT_TEXT_MAX_LENGTH } from '#server/audit.ts';
import { requireAdmin } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, csvEscape } from '#server/http.ts';
import { orm, rawBatchItem } from '#server/orm.ts';
import { auditLogs, users } from '#server/schema.ts';
import { isIssueDate } from '#server/time-of-day.ts';
import type { AuditLogRow } from '#server/types.ts';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
// The whole CSV is built in the Worker's memory.
const MAX_CSV_ROWS = 50_000;
// Rows written before recordAuditLog cut its free text can be any length.
const cut = <T extends SQLiteColumn>(column: T) => sql`substr(${column}, 1, ${AUDIT_TEXT_MAX_LENGTH})`.mapWith(column).as(column.name);
const AUDIT_COLUMNS = {
  id: auditLogs.id,
  actor_id: auditLogs.actor_id,
  actor_name: cut(auditLogs.actor_name),
  actor_email: cut(auditLogs.actor_email),
  action: cut(auditLogs.action),
  category: cut(auditLogs.category),
  target: cut(auditLogs.target),
  details_json: auditLogs.details_json,
  ip_address: auditLogs.ip_address,
  created_at: auditLogs.created_at,
  user_agent: auditLogs.user_agent,
  location: auditLogs.location,
};
const DAY_MS = 24 * 60 * 60 * 1000;
const CATEGORY_LABELS: Map<string, string> = new Map(AUDIT_CATEGORIES.map((c) => [c.id, c.label]));

interface AuditQuery {
  where: SQL | undefined;
  limit: number;
  offset: number;
}

function sqlTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/** Midnight UTC of a `YYYY-MM-DD` date in epoch ms, or null when the text is not a real date. */
const dayStart = (value: string): number | null => (isIssueDate(value) ? Date.parse(value) : null);

function integerParam(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number | null {
  const raw = params.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^-?\d+$/.test(raw)) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

/**
 * The filters of GET /api/org/audit-logs. `from` and `to` are dates and both days are included whole;
 * `tz` is the viewer's `Date#getTimezoneOffset()` in minutes, so the days are the viewer's local days
 * while `created_at` stays UTC.
 */
function parseAuditQuery(search: URLSearchParams): AuditQuery | string {
  const where: (SQL | undefined)[] = [];

  const category = search.get('category') ?? '';
  if (category) {
    if (!CATEGORY_LABELS.has(category)) return `不明なカテゴリです: ${category}`;
    where.push(eq(auditLogs.category, category));
  }

  const actor = search.get('actor') ?? '';
  if (actor) {
    if (!/^\d+$/.test(actor)) return '操作ユーザーの指定が正しくありません';
    where.push(eq(auditLogs.actor_id, Number(actor)));
  }

  const tz = integerParam(search, 'tz', 0, -14 * 60, 14 * 60);
  if (tz === null) return 'タイムゾーンの指定が正しくありません';
  for (const [name, op, shift] of [
    ['from', gte, 0],
    ['to', lt, DAY_MS],
  ] as const) {
    const value = search.get(name) ?? '';
    if (!value) continue;
    const start = dayStart(value);
    if (start === null) return `日付は YYYY-MM-DD で指定してください: ${value}`;
    where.push(op(auditLogs.created_at, sqlTime(start + shift + tz * 60 * 1000)));
  }

  const q = (search.get('q') ?? '').trim();
  if (q) {
    const { actor_name, actor_email, action, target, ip_address, location } = auditLogs;
    const columns = [actor_name, actor_email, action, target, ip_address, location];
    // Keep LIKE's ASCII case folding without D1's 50-byte pattern limit.
    where.push(or(...columns.map((col) => sql`instr(lower(${col}), lower(${q})) > 0`)));
  }

  const limit = integerParam(search, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = integerParam(search, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  if (limit === null || offset === null) return `limit は 1〜${MAX_LIMIT}、offset は 0 以上の整数で指定してください`;

  return { where: and(...where), limit, offset };
}

function csvResponse(logs: AuditLogRow[]): Response {
  const header = ['日時 (UTC)', 'カテゴリ', '操作ユーザー', 'メール', 'アクション', '対象', 'IPアドレス', 'ブラウザー', '地域'];
  const lines = [header.map(csvEscape).join(',')];
  for (const l of logs) {
    const category = CATEGORY_LABELS.get(l.category) ?? l.category;
    lines.push(
      [l.created_at, category, l.actor_name, l.actor_email, l.action, l.target, l.ip_address, l.user_agent, l.location]
        .map(csvEscape)
        .join(',')
    );
  }
  return new Response('﻿' + lines.join('\r\n'), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="tasklog-audit-logs.csv"',
    },
  });
}

// GET /api/org/audit-logs?category=&actor=&from=&to=&tz=&q=&limit=&offset=  (format=csv exports the newest MAX_CSV_ROWS matching rows)
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const query = parseAuditQuery(url.searchParams);
  if (typeof query === 'string') return error(query, 400, 'INVALID_QUERY');
  const db = orm(env.DB);
  const logs = (limit: number) =>
    db.select(AUDIT_COLUMNS).from(auditLogs).where(query.where).orderBy(desc(auditLogs.created_at), desc(auditLogs.id)).limit(limit);

  if (url.searchParams.get('format') === 'csv') {
    // D1's own rows: Drizzle rebuilds every row field by field, which shows at MAX_CSV_ROWS, and no column here decodes.
    const { results } = await rawBatchItem(env.DB, logs(MAX_CSV_ROWS)).statement.all<AuditLogRow>();
    return csvResponse(results);
  }

  const total = count().as('total');
  const acted = db
    .select({ one: sql`1` })
    .from(auditLogs)
    .where(eq(auditLogs.actor_id, users.id));
  const [counted, page, actors] = await db.batch([
    db.select({ total }).from(auditLogs).where(query.where),
    logs(query.limit).offset(query.offset),
    db.select({ id: users.id, user_id: users.user_id, name: users.name }).from(users).where(exists(acted)).orderBy(asc(users.name)),
  ]);
  return json({
    logs: page,
    total: counted.at(0)?.total ?? 0,
    limit: query.limit,
    offset: query.offset,
    categories: AUDIT_CATEGORIES,
    actors,
  });
});
