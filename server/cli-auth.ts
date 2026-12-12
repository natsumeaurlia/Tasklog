/**
 * Browser sign-in for the tasklog CLI (OAuth device authorization shape): only SHA-256 hashes of
 * device_code and user_code are stored, and the API key is created only when the CLI collects it.
 */
import { and, eq, exists, gt, lte, ne, notExists, or, sql } from 'drizzle-orm';
import * as v from 'valibot';
import { recordAuditLog, requestLocation } from './audit.ts';
import { newApiKey, randomHex, sessionTokenHash, sha256Hex, sqlTime } from './auth.ts';
import { error, json, nowSql } from './http.ts';
import { getClientIp } from './ip-guard.ts';
import { orm } from './orm.ts';
import { clientRateKey, consumeRateLimit, isRateLimited, rateLimitError } from './rate-limit.ts';
import type { RateLimitRule, RateLimitVerdict } from './rate-limit.ts';
import { apiKeys, cliAuthRequests, sessions, users } from './schema.ts';
import type { AuthUser, CliAuthRequestRow } from './types.ts';

const CLI_AUTH_TTL_SEC = 600;
const CLI_AUTH_POLL_INTERVAL_SEC = 3;
const DEFAULT_CLI_KEY_LIFETIME = 90;

// Consonants only so codes never spell words and avoid easily confused letters.
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_CODE_LENGTH = 8;
const USER_CODE_PATTERN = new RegExp(`^[${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}}$`);
const DEVICE_CODE_PATTERN = /^[0-9a-f]{64}$/;
const PRUNE_AFTER_MS = 60 * 60 * 1000;

const START_LIMIT = { limit: 10, windowSec: 600 };
const POLL_LIMIT = { limit: 60, windowSec: 60 };
const MISS_LIMIT = { limit: 30, windowSec: 900 };
const CODE_MISS_LIMIT = { limit: 30, windowSec: 600 };

type PollRequestRow = Pick<CliAuthRequestRow, 'id' | 'client_name' | 'status' | 'approved_by' | 'key_expires_at'> & { lapsed: number };
export type CliAuthRequestView = Pick<
  CliAuthRequestRow,
  'client_name' | 'client_version' | 'requester_ip' | 'requester_location' | 'created_at' | 'expires_at' | 'status'
>;
type UserCodeRequestRow = CliAuthRequestView & Pick<CliAuthRequestRow, 'id'> & { lapsed: number };

const StartBody = v.object({ client_name: v.fallback(v.string(), ''), client_version: v.fallback(v.string(), '') });
const TokenBody = v.object({ device_code: v.pipe(v.string(), v.nonEmpty()) });
const DecideBody = v.object({
  action: v.picklist(['approve', 'deny'], 'action には approve か deny を指定してください'),
  user_id: v.pipe(v.string('user_id を指定してください'), v.nonEmpty('user_id を指定してください')),
  expires_in_days: v.optional(
    v.union([v.picklist([30, 90, 365]), v.null()], 'expires_in_days には 30 / 90 / 365 / null のいずれかを指定してください'),
    DEFAULT_CLI_KEY_LIFETIME
  ),
});
const clean = (s: string, max: number) =>
  s
    .replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, max);

function newUserCode(): string {
  const limit = 256 - (256 % USER_CODE_ALPHABET.length);
  let code = '';
  while (code.length < USER_CODE_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(USER_CODE_LENGTH))) {
      if (byte < limit && code.length < USER_CODE_LENGTH) code += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
    }
  }
  return code;
}

const formatUserCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;
const normalizeUserCode = (input: string): string => input.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
const notFound = (): Response => error('この確認コードは無効か、期限が切れています', 404, 'CLI_AUTH_NOT_FOUND');
const dbNow = sql`datetime('now')`;
const lapsed = sql<number>`${cliAuthRequests.expires_at} <= ${dbNow}`;
const one = { one: sql`1` };

// These routes take no sign-in, so a full bucket is only read: a flood past the limit writes nothing to D1.
async function countRequest(db: D1Database, rule: RateLimitRule): Promise<RateLimitVerdict> {
  const full = await isRateLimited(db, rule.key, rule.limit);
  return full.allowed ? consumeRateLimit(db, rule) : full;
}

/** POST /api/cli-auth/requests: starts a CLI sign-in request. */
export async function startCliAuth(db: D1Database, request: Request, body: unknown): Promise<Response> {
  const parsed = v.safeParse(StartBody, body);
  if (!parsed.success) return error('リクエストの本文は JSON のオブジェクトにしてください', 400);
  const allowed = await countRequest(db, { key: `cliauth:start:${clientRateKey(request)}`, ...START_LIMIT });
  if (!allowed.allowed) return rateLimitError(allowed.retryAfterSec);

  const clientName = clean(parsed.output.client_name, 60);
  const clientVersion = clean(parsed.output.client_version, 32);
  const location = requestLocation(request);
  const expiresAt = sqlTime(Date.now() + CLI_AUTH_TTL_SEC * 1000);
  for (let attempt = 0; attempt < 3; attempt++) {
    const deviceCode = randomHex(32);
    const userCode = newUserCode();
    const [deviceCodeHash, userCodeHash] = await Promise.all([sha256Hex(deviceCode), sha256Hex(userCode)]);
    const res = await orm(db)
      .insert(cliAuthRequests)
      .values({
        device_code_hash: deviceCodeHash,
        user_code_hash: userCodeHash,
        client_name: clientName,
        client_version: clientVersion,
        requester_ip: getClientIp(request),
        requester_location: location,
        expires_at: expiresAt,
      })
      .onConflictDoNothing()
      .run();
    if (res.meta.changes === 1) {
      const shown = formatUserCode(userCode);
      return json(
        {
          device_code: deviceCode,
          user_code: shown,
          verification_path: `/cli-auth?code=${shown}`,
          expires_in: CLI_AUTH_TTL_SEC,
          interval: CLI_AUTH_POLL_INTERVAL_SEC,
        },
        201
      );
    }
  }
  throw new Error('No free CLI sign-in code after 3 attempts');
}

/** POST /api/cli-auth/token: polls a sign-in request and collects the API key once approved. */
export async function pollCliAuth(db: D1Database, request: Request, body: unknown): Promise<Response> {
  const parsed = v.safeParse(TokenBody, body);
  if (!parsed.success) return error('device_code を指定してください', 400);
  const deviceCode = parsed.output.device_code;
  if (!DEVICE_CODE_PATTERN.test(deviceCode)) return notFound();
  const ip = clientRateKey(request);
  const { id, client_name, status, approved_by, key_expires_at, device_code_hash } = cliAuthRequests;
  const row = await orm(db)
    .select({ id, client_name, status, approved_by, key_expires_at, lapsed })
    .from(cliAuthRequests)
    .where(eq(device_code_hash, await sha256Hex(deviceCode)))
    .get();
  if (!row) {
    const miss = await countRequest(db, { key: `cliauth:miss:${ip}`, ...MISS_LIMIT });
    return miss.allowed ? notFound() : rateLimitError(miss.retryAfterSec);
  }

  const poll = await countRequest(db, { key: `cliauth:poll:${ip}`, ...POLL_LIMIT });
  if (!poll.allowed) return rateLimitError(poll.retryAfterSec);
  if (row.lapsed || row.status === 'consumed') return json({ status: 'expired' });
  if (row.status !== 'approved') return json({ status: row.status });
  return collectKey(db, request, row);
}

/** Creates the API key and marks the request consumed in one batch; denies suspended approvers for good. */
async function collectKey(db: D1Database, request: Request, row: PollRequestRow): Promise<Response> {
  const memo = row.client_name ? `tasklog CLI（${row.client_name}）` : 'tasklog CLI';
  const apiKey = newApiKey();
  const o = orm(db);
  const r = cliAuthRequests;
  const keyExists = o.select(one).from(apiKeys).where(eq(apiKeys.api_key, apiKey));
  const approverActive = o
    .select(one)
    .from(users)
    .where(and(eq(users.id, r.approved_by), eq(users.status, 'active')));
  const [created, , , approvers] = await o.batch([
    o.insert(apiKeys).select(
      o
        .select({
          id: sql`null`.as('id'),
          user_id: users.id,
          api_key: sql`${apiKey}`.as('api_key'),
          memo: sql`${memo}`.as('memo'),
          expires_at: r.key_expires_at,
          last_used_at: sql`null`.as('last_used_at'),
          created_at: sql`${nowSql()}`.as('created_at'),
        })
        .from(r)
        .innerJoin(users, eq(users.id, r.approved_by))
        .where(and(eq(r.id, row.id), eq(r.status, 'approved'), gt(r.expires_at, dbNow), eq(users.status, 'active')))
    ),
    o
      .update(r)
      .set({ status: 'consumed' })
      .where(and(eq(r.id, row.id), exists(keyExists))),
    o
      .update(r)
      .set({ status: 'denied' })
      .where(and(eq(r.id, row.id), eq(r.status, 'approved'), notExists(approverActive))),
    o
      .select({ id: users.id, user_id: users.user_id, name: users.name, email: users.email, status: users.status })
      .from(users)
      .where(eq(users.id, sql.param(row.approved_by))),
  ]);
  const approver = approvers.at(0);
  if (created.meta.changes !== 1 || !approver) return json({ status: approver?.status === 'active' ? 'expired' : 'denied' });

  await recordAuditLog(db, {
    user: approver,
    action: 'APIキーを発行',
    category: 'security',
    target: memo,
    details: { via: 'cli' },
    request,
  });
  return json({
    status: 'approved',
    api_key: apiKey,
    expires_at: row.key_expires_at,
    user: { user_id: approver.user_id, name: approver.name },
  });
}

async function findByUserCode(
  db: D1Database,
  user: AuthUser,
  code: string,
  requireLive = false
): Promise<{ row: UserCodeRequestRow } | { denied: Response }> {
  const normalized = normalizeUserCode(code);
  if (!USER_CODE_PATTERN.test(normalized)) return { denied: notFound() };
  const key = `cliauth:code:${user.id}`;
  const check = await isRateLimited(db, key, CODE_MISS_LIMIT.limit);
  if (!check.allowed) return { denied: rateLimitError(check.retryAfterSec) };

  const { id, client_name, client_version, requester_ip, requester_location, created_at, expires_at, status, user_code_hash } =
    cliAuthRequests;
  const row = await orm(db)
    .select({ id, client_name, client_version, requester_ip, requester_location, created_at, expires_at, status, lapsed })
    .from(cliAuthRequests)
    .where(eq(user_code_hash, await sha256Hex(normalized)))
    .get();
  if (!row) {
    const miss = await consumeRateLimit(db, { key, ...CODE_MISS_LIMIT });
    return { denied: miss.allowed ? notFound() : rateLimitError(miss.retryAfterSec) };
  }
  if (requireLive && row.lapsed) return { denied: notFound() };
  return { row };
}

/** GET /api/cli-auth/requests/{code}: returns request metadata for the approval screen. */
export async function showCliAuthRequest(db: D1Database, user: AuthUser, code: string): Promise<Response> {
  const found = await findByUserCode(db, user, code, true);
  if ('denied' in found) return found.denied;
  const { id: _id, lapsed: _lapsed, ...view } = found.row;
  return json({ request: view satisfies CliAuthRequestView });
}

/** POST /api/cli-auth/requests/{code}: approves or denies a pending sign-in for the displayed `user_id`. */
export async function decideCliAuthRequest(
  db: D1Database,
  user: AuthUser,
  request: Request,
  code: string,
  body: unknown
): Promise<Response> {
  const parsed = v.safeParse(DecideBody, body);
  if (!parsed.success) return error(parsed.issues[0].message, 400);
  const { action, user_id: shownUserId, expires_in_days: lifetime } = parsed.output;
  if (shownUserId !== user.user_id) {
    return error(
      'ログイン中のアカウントが、確認画面を開いたときと変わっています。表示されたアカウントを確かめて、もう一度操作してください',
      409,
      'CLI_AUTH_ACCOUNT_CHANGED'
    );
  }
  const found = await findByUserCode(db, user, code);
  if ('denied' in found) return found.denied;

  const tokenHash = action === 'approve' ? await sessionTokenHash(request) : null;
  if (action === 'approve' && !tokenHash) return error('ログインが必要です', 401, 'UNAUTHORIZED');
  const status = action === 'approve' ? 'approved' : 'denied';
  const keyExpiresAt = action === 'approve' && lifetime !== null ? sqlTime(Date.now() + lifetime * 24 * 60 * 60 * 1000) : null;
  const o = orm(db);
  const r = cliAuthRequests;
  const userActive = o
    .select(one)
    .from(users)
    .where(and(eq(users.id, user.id), eq(users.status, 'active')));
  const sessionLive = o
    .select(one)
    .from(sessions)
    .where(and(eq(sessions.token_hash, sql.param(tokenHash)), eq(sessions.user_id, user.id), gt(sessions.expires_at, dbNow)));
  const res = await o
    .update(r)
    .set({ status, approved_by: action === 'approve' ? user.id : null, key_expires_at: keyExpiresAt })
    .where(
      and(
        eq(r.id, found.row.id),
        eq(r.status, 'pending'),
        gt(r.expires_at, dbNow),
        or(ne(sql.param(status), 'approved'), and(exists(userActive), exists(sessionLive)))
      )
    )
    .run();
  if (res.meta.changes !== 1) return error('このログイン要求は既に処理されたか、期限が切れています', 409, 'CLI_AUTH_NOT_PENDING');

  await recordAuditLog(db, {
    user,
    action: action === 'approve' ? 'CLIのログインを許可' : 'CLIのログインを拒否',
    category: 'security',
    target: found.row.client_name || 'tasklog CLI',
    details: { requester_ip: found.row.requester_ip },
    request,
  });
  return json({ ok: true, status });
}

/** Deletes requests that lapsed more than an hour ago. Called from the hourly cron. */
export async function pruneCliAuthRequests(db: D1Database, nowMs = Date.now()): Promise<number> {
  const res = await orm(db)
    .delete(cliAuthRequests)
    .where(lte(cliAuthRequests.expires_at, sqlTime(nowMs - PRUNE_AFTER_MS)))
    .run();
  return res.meta.changes;
}
