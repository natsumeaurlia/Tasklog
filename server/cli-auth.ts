/**
 * Browser sign-in for the tasklog CLI, in the shape of the OAuth device authorization grant. The CLI starts a
 * request and shows its user code; a signed-in browser approves or denies it; the CLI polls with the device code,
 * which only it holds, and receives a personal API key once. Only hashes of both codes are stored, and the key
 * is created when the CLI collects it, so an approval that is never collected leaves no key behind.
 */
import { recordAuditLog, requestLocation } from './audit.ts';
import { newApiKey, randomHex, sha256Hex, sqlTime } from './auth.ts';
import { error, json, nowSql } from './http.ts';
import {
  clientRateKey,
  consumeRateLimit,
  evaluateRateLimitCheck,
  evaluateRateLimitConsume,
  prepareRateLimitCheck,
  prepareRateLimitConsume,
  rateLimitError,
} from './rate-limit.ts';
import type { RateLimitRow, RateLimitRule } from './rate-limit.ts';
import type { AuthUser, CliAuthRequestRow, UserRow } from './types.ts';

export const CLI_AUTH_TTL_SEC = 600;
export const CLI_AUTH_POLL_INTERVAL_SEC = 3;
/** The key lifetimes the approval screen offers, in days; null is a key that never expires. */
export const CLI_KEY_LIFETIMES = [30, 90, 365, null] as const;
export const DEFAULT_CLI_KEY_LIFETIME = 90;

// Consonants only, so that a code never spells a word and no two letters are easily confused.
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_CODE_LENGTH = 8;
const USER_CODE_PATTERN = new RegExp(`^[${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}}$`);
/** A device code is 32 random bytes in lowercase hex, as randomHex writes them. */
const DEVICE_CODE_PATTERN = /^[0-9a-f]{64}$/;
const CREATE_ATTEMPTS = 3;
const CLIENT_NAME_MAX_LENGTH = 60;
const CLIENT_VERSION_MAX_LENGTH = 32;
const PRUNE_AFTER_MS = 60 * 60 * 1000;

const START_LIMIT = { limit: 10, windowSec: 600 };
const POLL_LIMIT = { limit: 60, windowSec: 60 };
const MISS_LIMIT = { limit: 30, windowSec: 900 };
const CODE_MISS_LIMIT = { limit: 30, windowSec: 600 };

type ApproverRow = Pick<UserRow, 'id' | 'user_id' | 'name' | 'email' | 'status'>;
/** `lapsed` is 1 once the request's time is up by the clock of the database, which every state change goes by. */
type PollRequestRow = Pick<CliAuthRequestRow, 'id' | 'client_name' | 'status' | 'approved_by' | 'key_expires_at'> & { lapsed: number };
type Body = Record<string, unknown>;

/** What the approval screen shows about a request. */
export type CliAuthRequestView = Pick<
  CliAuthRequestRow,
  'client_name' | 'client_version' | 'requester_ip' | 'requester_location' | 'created_at' | 'expires_at' | 'status'
>;

type UserCodeRequestRow = CliAuthRequestView & Pick<CliAuthRequestRow, 'id'> & { lapsed: number };

/** Eight letters drawn uniformly from the alphabet: bytes past the largest multiple of its size are drawn again. */
function newUserCode(): string {
  const limit = 256 - (256 % USER_CODE_ALPHABET.length);
  let code = '';
  while (code.length < USER_CODE_LENGTH) {
    const bytes = crypto.getRandomValues(new Uint8Array(USER_CODE_LENGTH));
    for (const byte of bytes) {
      if (byte < limit && code.length < USER_CODE_LENGTH) code += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
    }
  }
  return code;
}

/** `WDJBMJHT` as the `WDJB-MJHT` a person reads and types. */
export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** A user code as typed, in any case and with or without the hyphen, in the form its hash is taken of. */
export function normalizeUserCode(input: string): string {
  return input.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/** A value the CLI reports about itself, shown on the approval screen: one line, trimmed and cut to `max` characters. */
function cleanClientText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, max);
}

const notFound = (): Response => error('この確認コードは無効か、期限が切れています', 404, 'CLI_AUTH_NOT_FOUND');

/** A request body as JSON gives it, narrowed to the object every endpoint here takes. */
function isBody(body: unknown): body is Body {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}
const notAnObject = (): Response => error('リクエストの本文は JSON のオブジェクトにしてください', 400);

/**
 * Counts a miss in `rule` unless a request has `hash` in `column` or the misses are already spent, and returns the
 * count when it does. Batched with the lookup it answers for, so lookups that arrive together are counted one after
 * another and the count decides; a lookup refused for the spent limit is not counted.
 */
function countMissUnlessFound(
  db: D1Database,
  rule: RateLimitRule,
  column: 'device_code_hash' | 'user_code_hash',
  hash: string,
  nowMs: number
): D1PreparedStatement {
  const now = sqlTime(nowMs);
  const nextReset = sqlTime(nowMs + rule.windowSec * 1000);
  return db
    .prepare(
      `INSERT INTO rate_limits (bucket_key, count, reset_at)
       SELECT ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM cli_auth_requests WHERE ${column} = ?)
         AND NOT EXISTS (SELECT 1 FROM rate_limits WHERE bucket_key = ? AND reset_at > ? AND count >= ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE WHEN reset_at <= ? THEN 1 ELSE count + 1 END,
         reset_at = CASE WHEN reset_at <= ? THEN ? ELSE reset_at END
       RETURNING count, reset_at`
    )
    .bind(rule.key, nextReset, hash, rule.key, now, rule.limit, now, now, nextReset);
}

/** The answer to a lookup that found nothing: a 404 while the misses counted are within `rule`, else a 429. */
function missed(row: RateLimitRow, rule: RateLimitRule, nowMs: number): Response {
  const verdict = evaluateRateLimitConsume(row, rule, nowMs);
  return verdict.allowed ? notFound() : rateLimitError(verdict.retryAfterSec);
}

/** POST /api/cli-auth/requests: starts a sign-in and answers the codes and where the browser approves it. */
export async function startCliAuth(db: D1Database, request: Request, body: unknown): Promise<Response> {
  if (!isBody(body)) return notAnObject();
  const ip = clientRateKey(request);
  const allowed = await consumeRateLimit(db, { key: `cliauth:start:${ip}`, ...START_LIMIT });
  if (!allowed.allowed) return rateLimitError(allowed.retryAfterSec);

  const clientName = cleanClientText(body.client_name, CLIENT_NAME_MAX_LENGTH);
  const clientVersion = cleanClientText(body.client_version, CLIENT_VERSION_MAX_LENGTH);
  const location = requestLocation(request);
  const expiresAt = sqlTime(Date.now() + CLI_AUTH_TTL_SEC * 1000);
  const insert = db.prepare(
    `INSERT OR IGNORE INTO cli_auth_requests
       (device_code_hash, user_code_hash, client_name, client_version, requester_ip, requester_location, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt++) {
    const deviceCode = randomHex(32);
    const userCode = newUserCode();
    const [deviceCodeHash, userCodeHash] = await Promise.all([sha256Hex(deviceCode), sha256Hex(userCode)]);
    // A user code that collides with one still stored inserts nothing, and the next attempt draws new codes.
    const res = await insert.bind(deviceCodeHash, userCodeHash, clientName, clientVersion, ip, location, expiresAt).run();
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
  throw new Error(`No free CLI sign-in code after ${CREATE_ATTEMPTS} attempts`);
}

/**
 * POST /api/cli-auth/token: what the CLI polling with its device code gets. Every state of a request it holds
 * answers 200 with a `status`; only a device code that matches nothing is an error.
 */
export async function pollCliAuth(db: D1Database, request: Request, body: unknown): Promise<Response> {
  if (!isBody(body)) return notAnObject();
  const deviceCode = typeof body.device_code === 'string' ? body.device_code : '';
  if (deviceCode === '') return error('device_code を指定してください', 400);
  // Only a code as startCliAuth issues it can name a request: anything else is not looked up, nor hashed.
  if (!DEVICE_CODE_PATTERN.test(deviceCode)) return notFound();
  const ip = clientRateKey(request);
  const nowMs = Date.now();
  const missRule = { key: `cliauth:miss:${ip}`, ...MISS_LIMIT };
  const pollRule = { key: `cliauth:poll:${ip}`, ...POLL_LIMIT };
  const hash = await sha256Hex(deviceCode);

  // One round trip: the miss limit as it stood, a poll counted unless that limit is spent, the lookup, and a miss counted when it finds nothing.
  const [missLimitRes, pollRes, reqRes, missCountRes] = await db.batch([
    prepareRateLimitCheck(db, missRule.key, nowMs),
    prepareRateLimitConsume(db, pollRule, nowMs, missRule),
    db
      .prepare(
        `SELECT id, client_name, status, approved_by, key_expires_at, expires_at <= datetime('now') AS lapsed
           FROM cli_auth_requests WHERE device_code_hash = ?`
      )
      .bind(hash),
    countMissUnlessFound(db, missRule, 'device_code_hash', hash, nowMs),
  ]);
  const missCheck = evaluateRateLimitCheck(missLimitRes.results[0] as RateLimitRow | undefined, MISS_LIMIT.limit, nowMs);
  if (!missCheck.allowed) return rateLimitError(missCheck.retryAfterSec);
  const pollCheck = evaluateRateLimitConsume(pollRes.results[0] as RateLimitRow | undefined, pollRule, nowMs);
  if (!pollCheck.allowed) return rateLimitError(pollCheck.retryAfterSec);
  const miss = missCountRes.results[0] as RateLimitRow | undefined;
  if (miss) return missed(miss, missRule, nowMs);

  const row = reqRes.results[0] as PollRequestRow;
  // A request is collected once: after that, and after it lapses, it is as good as gone.
  if (row.lapsed || row.status === 'consumed') return json({ status: 'expired' });
  if (row.status !== 'approved') return json({ status: row.status });
  return collectKey(db, request, row);
}

/**
 * Creates the key of an approved request and marks the request collected, in one transaction: the key exists exactly
 * when the request is consumed. A failed insert leaves the request approved to collect again, and of two polls at
 * once only the first still finds it approved. An approver who is no longer active denies the request for good, so
 * that the account coming back later does not turn the old approval into a key.
 */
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

/**
 * The request a user code names, for a signed-in user. A code that names nothing counts against the user,
 * so that a session cannot be used to guess codes; the answer is a 429 when the count is spent too.
 */
async function findByUserCode(
  db: D1Database,
  user: AuthUser,
  code: string,
  nowMs: number
): Promise<{ row: UserCodeRequestRow | null; limited: Response | null }> {
  const normalized = normalizeUserCode(code);
  // A code that could not have been issued names no request, and is not looked up, hashed or counted.
  if (!USER_CODE_PATTERN.test(normalized)) return { row: null, limited: null };
  const rule = { key: `cliauth:code:${user.id}`, ...CODE_MISS_LIMIT };
  const hash = await sha256Hex(normalized);
  const [limitRes, reqRes, missCountRes] = await db.batch([
    prepareRateLimitCheck(db, rule.key, nowMs),
    db
      .prepare(
        `SELECT id, client_name, client_version, requester_ip, requester_location, created_at, expires_at, status,
                expires_at <= datetime('now') AS lapsed
           FROM cli_auth_requests WHERE user_code_hash = ?`
      )
      .bind(hash),
    countMissUnlessFound(db, rule, 'user_code_hash', hash, nowMs),
  ]);
  const check = evaluateRateLimitCheck(limitRes.results[0] as RateLimitRow | undefined, rule.limit, nowMs);
  if (!check.allowed) return { row: null, limited: rateLimitError(check.retryAfterSec) };
  const miss = missCountRes.results[0] as RateLimitRow | undefined;
  if (miss) {
    const answer = missed(miss, rule, nowMs);
    return { row: null, limited: answer.status === 429 ? answer : null };
  }
  return { row: reqRes.results[0] as UserCodeRequestRow, limited: null };
}

/** GET /api/cli-auth/requests/{code}: what the approval screen shows. A lapsed request is not shown. */
export async function showCliAuthRequest(db: D1Database, user: AuthUser, code: string): Promise<Response> {
  const nowMs = Date.now();
  const { row, limited } = await findByUserCode(db, user, code, nowMs);
  if (limited) return limited;
  if (!row || row.lapsed) return notFound();
  const view: CliAuthRequestView = {
    client_name: row.client_name,
    client_version: row.client_version,
    requester_ip: row.requester_ip,
    requester_location: row.requester_location,
    created_at: row.created_at,
    expires_at: row.expires_at,
    status: row.status,
  };
  return json({ request: view });
}

/**
 * POST /api/cli-auth/requests/{code}: approves with `{ action: 'approve', user_id, expires_in_days? }` or denies with
 * `{ action: 'deny', user_id }`. `user_id` is the account the screen showed: the browser may have signed in as
 * someone else since, and the key must not go to an account the user did not see.
 */
export async function decideCliAuthRequest(
  db: D1Database,
  user: AuthUser,
  request: Request,
  code: string,
  body: unknown
): Promise<Response> {
  if (!isBody(body)) return notAnObject();
  const action: unknown = body.action;
  if (action !== 'approve' && action !== 'deny') return error('action には approve か deny を指定してください', 400);
  if (typeof body.user_id !== 'string' || body.user_id === '') return error('user_id には画面に表示したユーザーIDを指定してください', 400);
  if (body.user_id !== user.user_id) {
    return error(
      'ログイン中のアカウントが、確認画面を開いたときと変わっています。表示されたアカウントを確かめて、もう一度操作してください',
      409,
      'CLI_AUTH_ACCOUNT_CHANGED'
    );
  }
  const days: unknown = body.expires_in_days === undefined ? DEFAULT_CLI_KEY_LIFETIME : body.expires_in_days;
  const lifetime = CLI_KEY_LIFETIMES.find((choice) => choice === days);
  if (lifetime === undefined) return error('expires_in_days には 30 / 90 / 365 / null のいずれかを指定してください', 400);

  const nowMs = Date.now();
  const { row, limited } = await findByUserCode(db, user, code, nowMs);
  if (limited) return limited;
  if (!row) return notFound();

  const status = action === 'approve' ? 'approved' : 'denied';
  const keyExpiresAt = action === 'approve' && lifetime !== null ? sqlTime(nowMs + lifetime * 24 * 60 * 60 * 1000) : null;
  const res = await db
    .prepare(
      `UPDATE cli_auth_requests SET status = ?, approved_by = ?, key_expires_at = ?
        WHERE id = ? AND status = 'pending' AND expires_at > datetime('now')`
    )
    .bind(status, action === 'approve' ? user.id : null, keyExpiresAt, row.id)
    .run();
  if (res.meta.changes !== 1) {
    return error('このログイン要求は既に処理されたか、期限が切れています', 409, 'CLI_AUTH_NOT_PENDING');
  }
  await recordAuditLog(db, {
    user,
    action: action === 'approve' ? 'CLIのログインを許可' : 'CLIのログインを拒否',
    category: 'security',
    target: row.client_name || 'tasklog CLI',
    details: { requester_ip: row.requester_ip },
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
