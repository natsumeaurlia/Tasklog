import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { sqlTime } from './auth.ts';
import { error } from './http.ts';
import { getClientIp, rateLimitSubject } from './ip-guard.ts';
import { orm, rawBatchItem } from './orm.ts';
import { rateLimits } from './schema.ts';

export interface RateLimitRule {
  key: string;
  limit: number;
  windowSec: number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  count: number;
  remaining: number;
  retryAfterSec: number;
}

function parseSqlUtcMs(sqlTimestamp: string): number {
  const iso = sqlTimestamp.includes('T') ? sqlTimestamp : `${sqlTimestamp.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function secondsUntil(resetAt: string, nowMs: number): number {
  return Math.max(1, Math.ceil((parseSqlUtcMs(resetAt) - nowMs) / 1000));
}

/**
 * Checks whether an existing rate-limit bucket is already exhausted without incrementing it.
 * Useful for failure-counted endpoints such as password sign-in.
 */
export async function isRateLimited(db: D1Database, key: string, limit: number, nowMs = Date.now()): Promise<RateLimitVerdict> {
  const nowStr = sqlTime(nowMs);
  const row = await orm(db)
    .select({ count: rateLimits.count, reset_at: rateLimits.reset_at })
    .from(rateLimits)
    .where(and(eq(rateLimits.bucket_key, key), gt(rateLimits.reset_at, nowStr)))
    .get();
  if (!row) return { allowed: true, count: 0, remaining: limit, retryAfterSec: 0 };
  if (row.count >= limit) {
    return { allowed: false, count: row.count, remaining: 0, retryAfterSec: secondsUntil(row.reset_at, nowMs) };
  }
  return { allowed: true, count: row.count, remaining: Math.max(0, limit - row.count), retryAfterSec: 0 };
}

/**
 * Atomically increments a fixed-window bucket in D1 (1 query) and reports whether the request is within limit.
 */
export async function consumeRateLimit(
  db: D1Database,
  rule: RateLimitRule,
  nowMs = Date.now()
): Promise<RateLimitVerdict & { resetAt: string }> {
  const nowStr = sqlTime(nowMs);
  const nextReset = sqlTime(nowMs + rule.windowSec * 1000);
  const { count, reset_at: resetAt } = await orm(db)
    .insert(rateLimits)
    .values({ bucket_key: rule.key, count: 1, reset_at: nextReset })
    .onConflictDoUpdate({
      target: rateLimits.bucket_key,
      set: {
        count: sql`CASE WHEN ${rateLimits.reset_at} <= ${nowStr} THEN 1 ELSE ${rateLimits.count} + 1 END`,
        reset_at: sql`CASE WHEN ${rateLimits.reset_at} <= ${nowStr} THEN ${nextReset} ELSE ${rateLimits.reset_at} END`,
      },
    })
    .returning({ count: rateLimits.count, reset_at: rateLimits.reset_at })
    .get();
  const allowed = count <= rule.limit;
  return {
    allowed,
    count,
    remaining: Math.max(0, rule.limit - count),
    retryAfterSec: allowed ? 0 : secondsUntil(resetAt, nowMs),
    resetAt,
  };
}

/** Clears one or more buckets (for example after a successful sign-in). */
export async function clearRateLimits(db: D1Database, keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  const o = orm(db);
  await db.batch(keys.map((key) => rawBatchItem(db, o.delete(rateLimits).where(eq(rateLimits.bucket_key, key))).statement));
}

// Matched on `reset_at` too, so a slot taken just before a window ends cannot erase a request of the next window.
export async function refundRateLimits(db: D1Database, slots: { key: string; resetAt: string }[]): Promise<void> {
  const update = orm(db).update(rateLimits);
  const { bucket_key, count, reset_at } = rateLimits;
  const refund = (key: string, resetAt: string) =>
    update.set({ count: sql`${count} - 1` }).where(and(eq(bucket_key, key), eq(reset_at, resetAt), gt(count, 0)));
  await db.batch(slots.map(({ key, resetAt }) => rawBatchItem(db, refund(key, resetAt)).statement));
}

/** Removes expired rate-limit rows. Called from the hourly cron trigger so the table stays tiny on D1 Free. */
export async function pruneExpiredRateLimits(db: D1Database, nowMs = Date.now()): Promise<number> {
  const res = await orm(db)
    .delete(rateLimits)
    .where(lte(rateLimits.reset_at, sqlTime(nowMs)));
  return res.meta.changes;
}

/** Builds a standardized 429 JSON response with Retry-After header. */
export function rateLimitError(retryAfterSec: number, message?: string): Response {
  const wait = Math.max(1, retryAfterSec);
  const text = message ?? `短時間にリクエストが集中しました。${wait}秒ほど待ってから再試行してください。`;
  return error(text, 429, 'RATE_LIMITED', { 'Retry-After': String(wait) });
}

/** The client's part of a rate-limit bucket key: its IPv4 address or its IPv6 /64. */
export function clientRateKey(request: Request): string {
  return rateLimitSubject(getClientIp(request));
}
