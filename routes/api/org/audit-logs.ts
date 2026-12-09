import { defineHandler } from 'void';
import { AUDIT_CATEGORIES } from '#server/audit.ts';
import { requireAdmin } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, csvEscape } from '#server/http.ts';
import type { AuditLogRow, UserRow } from '#server/types.ts';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const CATEGORY_LABELS: Map<string, string> = new Map(AUDIT_CATEGORIES.map((c) => [c.id, c.label]));

interface AuditQuery {
  where: string;
  params: (string | number)[];
  limit: number;
  offset: number;
}

function sqlTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/** Midnight UTC of a `YYYY-MM-DD` date in epoch ms, or null when the text is not a real date. */
function dayStart(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(ms) || sqlTime(ms).slice(0, 10) !== value ? null : ms;
}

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
  const where: string[] = [];
  const params: (string | number)[] = [];

  const category = search.get('category') ?? '';
  if (category) {
    if (!CATEGORY_LABELS.has(category)) return `不明なカテゴリです: ${category}`;
    where.push('category = ?');
    params.push(category);
  }

  const actor = search.get('actor') ?? '';
  if (actor) {
    if (!/^\d+$/.test(actor)) return '操作ユーザーの指定が正しくありません';
    where.push('actor_id = ?');
    params.push(Number(actor));
  }

  const tz = integerParam(search, 'tz', 0, -14 * 60, 14 * 60);
  if (tz === null) return 'タイムゾーンの指定が正しくありません';
  for (const [name, op, shift] of [
    ['from', '>=', 0],
    ['to', '<', DAY_MS],
  ] as const) {
    const value = search.get(name) ?? '';
    if (!value) continue;
    const start = dayStart(value);
    if (start === null) return `日付は YYYY-MM-DD で指定してください: ${value}`;
    where.push(`created_at ${op} ?`);
    params.push(sqlTime(start + shift + tz * 60 * 1000));
  }

  const q = (search.get('q') ?? '').trim();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const columns = ['actor_name', 'actor_email', 'action', 'target', 'ip_address', 'location'];
    where.push(`(${columns.map((col) => `${col} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    params.push(...columns.map(() => like));
  }

  const limit = integerParam(search, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = integerParam(search, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  if (limit === null || offset === null) return `limit は 1〜${MAX_LIMIT}、offset は 0 以上の整数で指定してください`;

  return { where: where.length ? `WHERE ${where.join(' AND ')}` : '', params, limit, offset };
}

/**
 * A cell as text a spreadsheet will not run: names, targets and browsers come from users and clients, and one that
 * starts like a formula gets a leading apostrophe, which spreadsheets take as "this is text". The signs are those of
 * the OWASP guidance on CSV injection, full-width ones included, which Japanese spreadsheets take for formulas too.
 */
function textCell(value: unknown): string {
  const text = value == null ? '' : String(value);
  return csvEscape(/^[=+\-@\t\r\n＝＋－＠]/.test(text) ? `'${text}` : text);
}

function csvResponse(logs: AuditLogRow[]): Response {
  const header = ['日時 (UTC)', 'カテゴリ', '操作ユーザー', 'メール', 'アクション', '対象', 'IPアドレス', 'ブラウザー', '地域'];
  const lines = [header.map(csvEscape).join(',')];
  for (const l of logs) {
    const category = CATEGORY_LABELS.get(l.category) ?? l.category;
    lines.push(
      [l.created_at, category, l.actor_name, l.actor_email, l.action, l.target, l.ip_address, l.user_agent, l.location]
        .map(textCell)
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

// GET /api/org/audit-logs?category=&actor=&from=&to=&tz=&q=&limit=&offset=  (format=csv exports every matching row)
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const query = parseAuditQuery(url.searchParams);
  if (typeof query === 'string') return error(query, 400, 'INVALID_QUERY');
  const order = 'ORDER BY created_at DESC, id DESC';

  if (url.searchParams.get('format') === 'csv') {
    const { results } = await env.DB.prepare(`SELECT * FROM audit_logs ${query.where} ${order}`)
      .bind(...query.params)
      .all<AuditLogRow>();
    return csvResponse(results);
  }

  const [countRes, pageRes, actorsRes] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS total FROM audit_logs ${query.where}`).bind(...query.params),
    env.DB.prepare(`SELECT * FROM audit_logs ${query.where} ${order} LIMIT ? OFFSET ?`).bind(...query.params, query.limit, query.offset),
    env.DB.prepare(
      'SELECT id, user_id, name FROM users u WHERE EXISTS (SELECT 1 FROM audit_logs a WHERE a.actor_id = u.id) ORDER BY u.name ASC'
    ),
  ]);
  const count = countRes.results[0] as { total: number } | undefined;
  return json({
    logs: pageRes.results as AuditLogRow[],
    total: count?.total ?? 0,
    limit: query.limit,
    offset: query.offset,
    categories: AUDIT_CATEGORIES,
    actors: actorsRes.results as Pick<UserRow, 'id' | 'user_id' | 'name'>[],
  });
});
