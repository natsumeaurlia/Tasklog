/**
 * Browser sign-in for the tasklog CLI (OAuth device authorization shape): only SHA-256 hashes of
 * device_code and user_code are stored, and the API key is created only when the CLI collects it.
 */
import * as v from 'valibot';
import { recordAuditLog, requestLocation } from './audit.ts';
import { newApiKey, randomHex, sessionTokenHash, sha256Hex, sqlTime } from './auth.ts';
import { error, json, nowSql } from './http.ts';
import { getClientIp } from './ip-guard.ts';
import { clientRateKey, consumeRateLimit, isRateLimited, rateLimitError } from './rate-limit.ts';
import type { RateLimitRule, RateLimitVerdict } from './rate-limit.ts';
import type { AuthUser, CliAuthRequestRow, UserRow } from './types.ts';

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

type ApproverRow = Pick<UserRow, 'id' | 'user_id' | 'name' | 'email' | 'status'>;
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
  const insert = db.prepare(
    `INSERT OR IGNORE INTO cli_auth_requests
       (device_code_hash, user_code_hash, client_name, client_version, requester_ip, requester_location, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    const deviceCode = randomHex(32);
    const userCode = newUserCode();
    const [deviceCodeHash, userCodeHash] = await Promise.all([sha256Hex(deviceCode), sha256Hex(userCode)]);
    const res = await insert.bind(deviceCodeHash, userCodeHash, clientName, clientVersion, getClientIp(request), location, expiresAt).run();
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
  const row = await db
    .prepare(
      `SELECT id, client_name, status, approved_by, key_expires_at, expires_at <= datetime('now') AS lapsed
         FROM cli_auth_requests WHERE device_code_hash = ?`
    )
    .bind(await sha256Hex(deviceCode))
    .first<PollRequestRow>();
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
  const [created, , , approverRes] = await db.batch([
    db
      .prepare(
        `INSERT INTO api_keys (user_id, api_key, memo, expires_at, created_at)
         SELECT u.id, ?, ?, r.key_expires_at, ?
           FROM cli_auth_requests r JOIN users u ON u.id = r.approved_by
          WHERE r.id = ? AND r.status = 'approved' AND r.expires_at > datetime('now') AND u.status = 'active'`
      )
      .bind(apiKey, memo, nowSql(), row.id),
    db
      .prepare("UPDATE cli_auth_requests SET status = 'consumed' WHERE id = ? AND EXISTS (SELECT 1 FROM api_keys WHERE api_key = ?)")
      .bind(row.id, apiKey),
    db
      .prepare(
        `UPDATE cli_auth_requests SET status = 'denied'
          WHERE id = ? AND status = 'approved'
            AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = cli_auth_requests.approved_by AND u.status = 'active')`
      )
      .bind(row.id),
    db.prepare('SELECT id, user_id, name, email, status FROM users WHERE id = ?').bind(row.approved_by),
  ]);
  const approver = approverRes.results[0] as ApproverRow | undefined;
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

  const row = await db
    .prepare(
      `SELECT id, client_name, client_version, requester_ip, requester_location, created_at, expires_at, status,
              expires_at <= datetime('now') AS lapsed
         FROM cli_auth_requests WHERE user_code_hash = ?`
    )
    .bind(await sha256Hex(normalized))
    .first<UserCodeRequestRow>();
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
  const res = await db
    .prepare(
      `UPDATE cli_auth_requests SET status = ?, approved_by = ?, key_expires_at = ?
        WHERE id = ? AND status = 'pending' AND expires_at > datetime('now')
          AND (? != 'approved' OR (
            EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND u.status = 'active')
            AND EXISTS (SELECT 1 FROM sessions s WHERE s.token_hash = ? AND s.user_id = ? AND s.expires_at > datetime('now'))
          ))`
    )
    .bind(status, action === 'approve' ? user.id : null, keyExpiresAt, found.row.id, status, user.id, tokenHash, user.id)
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
  const res = await db
    .prepare('DELETE FROM cli_auth_requests WHERE expires_at <= ?')
    .bind(sqlTime(nowMs - PRUNE_AFTER_MS))
    .run();
  return res.meta.changes;
}
