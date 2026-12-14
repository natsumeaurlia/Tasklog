import { asc, eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { newApiKey, requireSession } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json, nowSql, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { apiKeys } from '#server/schema.ts';
import type { ApiKeyRow } from '#server/types.ts';

const MEMO_MAX_LENGTH = 100;
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

type ApiKeyFields = Pick<ApiKeyRow, 'id' | 'api_key' | 'memo' | 'expires_at' | 'last_used_at' | 'created_at'>;

function present(row: ApiKeyFields, now: string): ApiKeyFields & { expired: boolean } {
  return { ...row, expired: row.expires_at !== null && row.expires_at <= now };
}

/** Epoch milliseconds of a full ISO 8601 instant such as `2027-03-31T23:59:59+09:00`, or null for anything else. */
function parseIsoInstant(value: string): number | null {
  const match = ISO_INSTANT.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match
    .slice(1)
    .map((part: string | undefined) => Number(part ?? 0));
  // Date.parse rolls an impossible day such as 02-30 over into the next month instead of rejecting it.
  const date = new Date(Date.UTC(year, month - 1, day));
  const realDate = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  if (!realDate || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  return Date.parse(value);
}

/** The caller's API keys, oldest first. */
export const GET = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireSession(c.get('currentUser'), request);
  if (denied) return denied;
  const { id, api_key, memo, expires_at, last_used_at, created_at } = apiKeys;
  const results = await orm(env.DB)
    .select({ id, api_key, memo, expires_at, last_used_at, created_at })
    .from(apiKeys)
    .where(eq(apiKeys.user_id, user.id))
    .orderBy(asc(apiKeys.id));
  const now = nowSql();
  return json({ api_keys: results.map((row) => present(row, now)) });
});

/** Issues a key with `{ memo?, expires_at? }`; `expires_at` is null for no expiry or a future ISO instant. */
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireSession(c.get('currentUser'), request);
  if (denied) return denied;
  const body = await parseBody(request);

  if (body.memo !== undefined && body.memo !== null && typeof body.memo !== 'string') {
    return error('メモは文字列で入力してください', 400);
  }
  const memo = String(body.memo ?? '').trim();
  if (memo.length > MEMO_MAX_LENGTH) return error(`メモは${MEMO_MAX_LENGTH}文字以内で入力してください`, 400);

  let expiresAt: string | null = null;
  if (body.expires_at !== undefined && body.expires_at !== null) {
    const expiresMs = typeof body.expires_at === 'string' ? parseIsoInstant(body.expires_at) : null;
    if (expiresMs === null) {
      return error('有効期限はタイムゾーン付きのISO 8601形式の日時で指定してください（例: 2027-03-31T23:59:59+09:00）', 400);
    }
    if (expiresMs <= Date.now()) return error('有効期限には現在より後の日時を指定してください', 400);
    expiresAt = new Date(expiresMs).toISOString().replace('T', ' ').slice(0, 19);
  }

  const now = nowSql();
  const apiKey = newApiKey();
  const res = await env.DB.prepare('INSERT INTO api_keys (user_id, api_key, memo, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(user.id, apiKey, memo, expiresAt, now)
    .run();
  const id = res.meta.last_row_id;
  await recordAuditLog(env.DB, { user, action: 'APIキーを発行', category: 'security', target: memo || `#${id}`, request });
  const created = { id, api_key: apiKey, memo, expires_at: expiresAt, last_used_at: null, created_at: now };
  return json({ api_key: present(created, now) }, 201);
});
