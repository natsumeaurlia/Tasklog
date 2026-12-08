/**
 * Browser sign-in for the tasklog CLI, in the shape of the OAuth device authorization grant. The CLI starts a
 * request and shows its user code; a signed-in browser approves or denies it; the CLI polls with the device code,
 * which only it holds, and receives a personal API key once. Only hashes of both codes are stored, and the key
 * is created when the CLI collects it, so an approval that is never collected leaves no key behind.
 */
import { recordAuditLog, requestLocation } from './audit.ts';
import { issueApiKey, randomHex, sha256Hex, sqlTime } from './auth.ts';
import { error, json } from './http.ts';
import {
  clientRateKey,
  consumeRateLimit,
  isRateLimited,
  rateLimitConsumeUnlessBlockedStmt,
  rateLimitConsumeVerdict,
  rateLimitError,
  rateLimitReadStmt,
  rateLimitReadVerdict,
} from './rate-limit.ts';
import type { RateLimitRow } from './rate-limit.ts';
import type { AuthUser, CliAuthRequestRow, RequestBody, UserRow } from './types.ts';

export const CLI_AUTH_TTL_SEC = 600;
export const CLI_AUTH_POLL_INTERVAL_SEC = 3;
/** The key lifetimes the approval screen offers, in days; null is a key that never expires. */
export const CLI_KEY_LIFETIMES = [30, 90, 365, null] as const;
export const DEFAULT_CLI_KEY_LIFETIME = 90;

// Consonants only, so that a code never spells a word and no two letters are easily confused.
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_CODE_LENGTH = 8;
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
type PollRequestRow = Pick<CliAuthRequestRow, 'id' | 'client_name' | 'status' | 'approved_by' | 'key_expires_at' | 'expires_at'>;

/** What the approval screen shows about a request. */
export type CliAuthRequestView = Pick<
  CliAuthRequestRow,
  'client_name' | 'client_version' | 'requester_ip' | 'requester_location' | 'created_at' | 'expires_at' | 'status'
>;

type UserCodeRequestRow = CliAuthRequestView & Pick<CliAuthRequestRow, 'id'>;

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

/** POST /api/cli-auth/requests: starts a sign-in and answers the codes and where the browser approves it. */
export async function startCliAuth(db: D1Database, request: Request, body: RequestBody): Promise<Response> {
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
export async function pollCliAuth(db: D1Database, request: Request, body: RequestBody): Promise<Response> {
  const ip = clientRateKey(request);
  const nowMs = Date.now();
  const now = sqlTime(nowMs);
  const missKey = `cliauth:miss:${ip}`;
  const pollRule = { key: `cliauth:poll:${ip}`, ...POLL_LIMIT };
  const deviceCode = typeof body.device_code === 'string' ? body.device_code : '';
  const hasWellFormedCode = DEVICE_CODE_PATTERN.test(deviceCode);

  // Batch the miss-limit check, conditional poll-limit increment, and request lookup into 1 D1 round-trip.
  const stmts: D1PreparedStatement[] = [
    rateLimitReadStmt(db, missKey, nowMs),
    rateLimitConsumeUnlessBlockedStmt(db, pollRule, { key: missKey, limit: MISS_LIMIT.limit }, nowMs),
  ];
  if (hasWellFormedCode) {
    stmts.push(
      db
        .prepare(
          'SELECT id, client_name, status, approved_by, key_expires_at, expires_at FROM cli_auth_requests WHERE device_code_hash = ?'
        )
        .bind(await sha256Hex(deviceCode))
    );
  }
  const [missRes, pollRes, reqRes] = await db.batch(stmts);
  const missCheck = rateLimitReadVerdict(missRes.results[0] as RateLimitRow | undefined, MISS_LIMIT.limit, nowMs);
  if (!missCheck.allowed) return rateLimitError(missCheck.retryAfterSec);
  const pollCheck = rateLimitConsumeVerdict(pollRes.results[0] as RateLimitRow | undefined, pollRule, nowMs);
  if (!pollCheck.allowed) return rateLimitError(pollCheck.retryAfterSec);
  if (deviceCode === '') return error('device_code を指定してください', 400);

  const row = hasWellFormedCode ? ((reqRes.results[0] as PollRequestRow | undefined) ?? null) : null;
  if (!row) {
    await consumeRateLimit(db, { key: missKey, ...MISS_LIMIT }, nowMs);
    return notFound();
  }
  // A request is collected once: after that, and after it lapses, it is as good as gone.
  if (row.expires_at <= now || row.status === 'consumed') return json({ status: 'expired' });
  if (row.status !== 'approved') return json({ status: row.status });

  const [taken, approverRes] = await db.batch([
    db
      .prepare("UPDATE cli_auth_requests SET status = 'consumed' WHERE id = ? AND status = 'approved' AND expires_at > ?")
      .bind(row.id, now),
    db.prepare('SELECT id, user_id, name, email, status FROM users WHERE id = ?').bind(row.approved_by),
  ]);
  if (taken.meta.changes !== 1) return json({ status: 'expired' });
  const approver = (approverRes.results[0] as ApproverRow | undefined) ?? null;
  if (approver?.status !== 'active') return json({ status: 'denied' });

  const memo = row.client_name ? `tasklog CLI（${row.client_name}）` : 'tasklog CLI';
  const { apiKey } = await issueApiKey(db, { userId: approver.id, memo, expiresAt: row.key_expires_at });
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
 * so that a session cannot be used to guess codes; the answer is null when the count is spent too.
 */
async function findByUserCode(
  db: D1Database,
  user: AuthUser,
  code: string,
  nowMs: number
): Promise<{ row: UserCodeRequestRow | null; limited: Response | null }> {
  const bucket = `cliauth:code:${user.id}`;
  const normalized = normalizeUserCode(code);
  if (normalized.length !== USER_CODE_LENGTH) {
    const check = await isRateLimited(db, bucket, CODE_MISS_LIMIT.limit, nowMs);
    if (!check.allowed) return { row: null, limited: rateLimitError(check.retryAfterSec) };
    await consumeRateLimit(db, { key: bucket, ...CODE_MISS_LIMIT }, nowMs);
    return { row: null, limited: null };
  }
  const [limitRes, reqRes] = await db.batch([
    rateLimitReadStmt(db, bucket, nowMs),
    db
      .prepare(
        `SELECT id, client_name, client_version, requester_ip, requester_location, created_at, expires_at, status
           FROM cli_auth_requests WHERE user_code_hash = ?`
      )
      .bind(await sha256Hex(normalized)),
  ]);
  const check = rateLimitReadVerdict(limitRes.results[0] as RateLimitRow | undefined, CODE_MISS_LIMIT.limit, nowMs);
  if (!check.allowed) return { row: null, limited: rateLimitError(check.retryAfterSec) };
  const row = (reqRes.results[0] as UserCodeRequestRow | undefined) ?? null;
  if (!row) await consumeRateLimit(db, { key: bucket, ...CODE_MISS_LIMIT }, nowMs);
  return { row, limited: null };
}

/** GET /api/cli-auth/requests/{code}: what the approval screen shows. A lapsed request is not shown. */
export async function showCliAuthRequest(db: D1Database, user: AuthUser, code: string): Promise<Response> {
  const nowMs = Date.now();
  const { row, limited } = await findByUserCode(db, user, code, nowMs);
  if (limited) return limited;
  if (!row || row.expires_at <= sqlTime(nowMs)) return notFound();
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
  body: RequestBody
): Promise<Response> {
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

  const now = sqlTime(nowMs);
  const status = action === 'approve' ? 'approved' : 'denied';
  const keyExpiresAt = action === 'approve' && lifetime !== null ? sqlTime(nowMs + lifetime * 24 * 60 * 60 * 1000) : null;
  const res = await db
    .prepare(
      `UPDATE cli_auth_requests SET status = ?, approved_by = ?, key_expires_at = ?
        WHERE id = ? AND status = 'pending' AND expires_at > ?`
    )
    .bind(status, action === 'approve' ? user.id : null, keyExpiresAt, row.id, now)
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
