import { error, nowSql } from './http.ts';
import { checkIpRestriction, evaluateIpRestriction } from './ip-guard.ts';
import { ssoReady } from './sso.ts';
import type { AuthUser, Env, OrgSettingsRow, SessionRow, UserRole } from './types.ts';

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const arr = new Uint8Array(hex.length / 2);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return arr;
}

export function randomHex(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return toHex(arr);
}

export async function sha256Hex(str: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(str));
  return toHex(digest);
}

export interface IssuedApiKey {
  id: number;
  apiKey: string;
  createdAt: string;
}

/** A new personal API key: `pk_` and 40 hex digits. */
export const newApiKey = (): string => `pk_${randomHex(20)}`;

/** Adds a personal API key for a user. `expiresAt` is a database time, or null for a key that never expires. */
export async function issueApiKey(
  db: D1Database,
  { userId, memo, expiresAt }: { userId: number; memo: string; expiresAt: string | null }
): Promise<IssuedApiKey> {
  const createdAt = nowSql();
  const apiKey = newApiKey();
  const res = await db
    .prepare('INSERT INTO api_keys (user_id, api_key, memo, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(userId, apiKey, memo, expiresAt, createdAt)
    .run();
  return { id: res.meta.last_row_id, apiKey, createdAt };
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomHex(16);
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: fromHex(salt),
      iterations: 60000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return `pbkdf2_sha256$${salt}$${toHex(bits)}`;
}

export async function verifyPassword(password: string, storedHash: string | null | undefined): Promise<boolean> {
  if (!storedHash || !storedHash.startsWith('pbkdf2_sha256$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(password), { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: fromHex(salt),
      iterations: 60000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  const actualHex = toHex(bits);
  if (actualHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) {
    diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyHmacSha256(
  secret: string | null | undefined,
  payloadText: string,
  signatureHeader: string | null | undefined
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  const sigHex = signatureHeader.replace(/^sha256=/, '').trim();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(payloadText));
  const expected = toHex(mac);
  if (expected.length !== sigHex.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ sigHex.charCodeAt(i);
  }
  return diff === 0;
}

export type AuthMethod = SessionRow['auth_method'];

/** A moment in the `YYYY-MM-DD HH:MM:SS` UTC form the database stores times in. */
export function sqlTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/** The organization's account-security settings, clamped to the ranges the organization settings screen offers. */
export interface AccountPolicy {
  passwordMinLength: number;
  sessionTimeoutDays: number;
  requireMfa: boolean;
  /** SSO is on, complete and enforced: only admins may still sign in with a password, as the break-glass path. */
  ssoEnforced: boolean;
}

function clampSetting(value: number | null | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export type PolicyOrgRow = Pick<
  OrgSettingsRow,
  | 'password_min_length'
  | 'session_timeout_days'
  | 'require_mfa'
  | 'sso_enabled'
  | 'sso_enforce'
  | 'sso_issuer'
  | 'sso_login_url'
  | 'sso_token_url'
  | 'sso_client_id'
>;

export function accountPolicyFromOrg(org: PolicyOrgRow | null | undefined): AccountPolicy {
  return {
    passwordMinLength: clampSetting(org?.password_min_length, 6, 32, 8),
    sessionTimeoutDays: clampSetting(org?.session_timeout_days, 1, 365, 30),
    requireMfa: !!org?.require_mfa,
    ssoEnforced: ssoReady(org) && !!org.sso_enforce,
  };
}

export async function accountPolicy(db: D1Database): Promise<AccountPolicy> {
  const org = await db
    .prepare(
      `SELECT password_min_length, session_timeout_days, require_mfa,
              sso_enabled, sso_enforce, sso_issuer, sso_login_url, sso_token_url, sso_client_id
         FROM org_settings WHERE id = 1`
    )
    .first<PolicyOrgRow>();
  return accountPolicyFromOrg(org);
}

/** Whether a user of `role` must sign in through SSO instead of with a password. */
export function passwordSignInBlocked(policy: Pick<AccountPolicy, 'ssoEnforced'>, role: UserRole): boolean {
  return policy.ssoEnforced && role !== 'admin';
}

export function ssoRequiredError(): Response {
  return error('組織の設定により、シングルサインオン（SSO）でログインしてください。', 403, 'SSO_REQUIRED');
}

/** The 400 answer for a password shorter than the organization's minimum, or null when it is long enough. */
export async function passwordPolicyError(db: D1Database, password: string): Promise<Response | null> {
  const { passwordMinLength } = await accountPolicy(db);
  if (password.length >= passwordMinLength) return null;
  return error(`パスワードは${passwordMinLength}文字以上で入力してください`, 400, 'PASSWORD_TOO_SHORT');
}

export interface NewSession {
  token: string;
  expires: string;
  /** `Set-Cookie` value whose Max-Age matches the session's lifetime. */
  cookie: string;
}

/** Starts a session that lasts the organization's session timeout. */
export async function createSession(db: D1Database, userId: number, authMethod: AuthMethod = 'password'): Promise<NewSession> {
  const { sessionTimeoutDays } = await accountPolicy(db);
  const maxAgeSec = sessionTimeoutDays * 24 * 60 * 60;
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const expires = sqlTime(Date.now() + maxAgeSec * 1000);
  await db
    .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, auth_method) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, userId, expires, authMethod)
    .run();
  return { token, expires, cookie: sessionCookieHeader(token, maxAgeSec) };
}

export function sessionCookieHeader(token: string, maxAgeSec: number): string {
  return `tasklog_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

function presentedToken(request: Request): string {
  return (
    new URL(request.url).searchParams.get('apiKey') ||
    request.headers.get('X-API-Key') ||
    (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim()
  );
}

/**
 * The session cookie as the browser sent it, or '' when the request has none. Only that cookie is read: another app on
 * the domain may set cookies that are not encoded as URIs, and they must not fail a request.
 */
export function sessionCookieOf(request: Request): string {
  let token = '';
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const idx = part.indexOf('=');
    // The last one wins, as with parseCookies.
    if (idx !== -1 && part.slice(0, idx).trim() === 'tasklog_session') token = part.slice(idx + 1).trim();
  }
  return token;
}

/** The session cookie decoded as a URI component, as parseCookies does, or '' when its encoding is broken. */
function decodedSessionCookie(request: Request): string {
  const raw = sessionCookieOf(request);
  try {
    return decodeURIComponent(raw);
  } catch {
    return '';
  }
}

/** The session token a request presents: the session cookie, or a bearer / `apiKey` value that is not an API key. */
function sessionTokenFrom(request: Request): string {
  const presented = presentedToken(request);
  return decodedSessionCookie(request) || (presented && !presented.startsWith('pk_') ? presented : '');
}

/**
 * A 403 when the request presents a personal API key, else null. API keys are managed only from a signed-in
 * session, so a key that leaks cannot read the user's other keys or issue itself a replacement that never expires.
 */
export function refuseApiKey(request: Request): Response | null {
  if (!presentedToken(request).startsWith('pk_')) return null;
  return error('APIキーの確認・発行・削除は、ログインした画面の「個人設定 > APIの設定」から行ってください。', 403, 'SESSION_REQUIRED');
}

/** The live session of `userId` the request presents, or null when it signed in with an API key instead. */
export async function requestSession(
  request: Request,
  db: D1Database,
  userId: number
): Promise<Pick<SessionRow, 'id' | 'auth_method'> | null> {
  const token = sessionTokenFrom(request);
  if (!token) return null;
  return db
    .prepare("SELECT id, auth_method FROM sessions WHERE token_hash = ? AND user_id = ? AND expires_at > datetime('now')")
    .bind(await sha256Hex(token), userId)
    .first<Pick<SessionRow, 'id' | 'auth_method'>>();
}

export interface RequestGateResult {
  ipCheck: { allowed: boolean; clientIp?: string };
  user: AuthUser | null;
  mfaSetupRequired: boolean;
}

/**
 * Resolves IP restriction, authenticated user, and forced-MFA enrolment gate in 1 D1 query (or 1 batch for API keys)
 * instead of 3 separate queries per API request.
 */
export async function resolveRequestGate(
  request: Request,
  env: Pick<Env, 'DB'>,
  { checkIp }: { checkIp: boolean }
): Promise<RequestGateResult> {
  const apiKey = presentedToken(request);

  if (apiKey && apiKey.startsWith('pk_')) {
    const now = nowSql();
    const [orgRes, keyRes] = await env.DB.batch([
      env.DB.prepare('SELECT ip_restriction_enabled, allowed_ips_json FROM org_settings WHERE id = 1'),
      env.DB.prepare(
        `SELECT k.id AS key_id, u.id, u.user_id, u.email, u.name, u.role, u.avatar_color, u.avatar_url, u.created_at
         FROM api_keys k
         JOIN users u ON u.id = k.user_id
         WHERE k.api_key = ? AND u.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > ?)`
      ).bind(apiKey, now),
    ]);
    const ipCheck = checkIp
      ? evaluateIpRestriction(request, orgRes.results[0] as Pick<OrgSettingsRow, 'ip_restriction_enabled' | 'allowed_ips_json'> | undefined)
      : { allowed: true };
    if (!ipCheck.allowed) return { ipCheck, user: null, mfaSetupRequired: false };
    const row = keyRes.results[0] as (AuthUser & { key_id: number }) | undefined;
    if (row) {
      const { key_id: keyId, ...user } = row;
      const minuteAgo = new Date(Date.now() - 60_000).toISOString().replace('T', ' ').slice(0, 19);
      await env.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)')
        .bind(now, keyId, minuteAgo)
        .run();
      return { ipCheck, user, mfaSetupRequired: false };
    }
    // Invalid `pk_*` key falls through to check a session token if present.
  }

  const rawToken = sessionTokenFrom(request);
  if (!rawToken) {
    if (!checkIp) return { ipCheck: { allowed: true }, user: null, mfaSetupRequired: false };
    return { ipCheck: await checkIpRestriction(request, env), user: null, mfaSetupRequired: false };
  }

  const tokenHash = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    `SELECT o.ip_restriction_enabled, o.allowed_ips_json, o.require_mfa,
            s.auth_method,
            u.id, u.user_id, u.email, u.name, u.role, u.avatar_color, u.avatar_url, u.created_at, u.mfa_enabled_at
     FROM org_settings o
     LEFT JOIN sessions s ON s.token_hash = ? AND s.expires_at > datetime('now')
     LEFT JOIN users u ON u.id = s.user_id AND u.status = 'active'
     WHERE o.id = 1`
  )
    .bind(tokenHash)
    .first<
      Pick<OrgSettingsRow, 'ip_restriction_enabled' | 'allowed_ips_json' | 'require_mfa'> & {
        auth_method: AuthMethod | null;
        mfa_enabled_at: string | null;
      } & Partial<AuthUser>
    >();

  const ipCheck = checkIp ? evaluateIpRestriction(request, row) : { allowed: true };
  if (!ipCheck.allowed || !row?.id) return { ipCheck, user: null, mfaSetupRequired: false };

  const user: AuthUser = {
    id: row.id,
    user_id: row.user_id!,
    email: row.email!,
    name: row.name!,
    role: row.role!,
    avatar_color: row.avatar_color!,
    avatar_url: row.avatar_url!,
    created_at: row.created_at!,
  };
  const mustSetUpMfa = row.auth_method === 'password' && !!row.require_mfa && !row.mfa_enabled_at;
  return { ipCheck, user, mfaSetupRequired: mustSetUpMfa };
}

/**
 * Either a response to return as-is, or the user the request is allowed to act as.
 * Destructure it so that returning `denied` narrows `user` to non-null.
 */
export type AuthGuard = { denied: Response; user: null } | { denied: null; user: AuthUser };

export function requireAuth(user: AuthUser | null): AuthGuard {
  if (!user) return { denied: error('ログインが必要です', 401, 'UNAUTHORIZED'), user: null };
  return { denied: null, user };
}

/** Signed in through a session rather than a personal API key, so a leaked key cannot mint or manage keys. */
export function requireSession(user: AuthUser | null, request: Request): AuthGuard {
  const guard = requireAuth(user);
  if (guard.denied) return guard;
  const keyRefused = refuseApiKey(request);
  return keyRefused ? { denied: keyRefused, user: null } : guard;
}

/** Signed in as a space admin or member. Guests work only in the projects they are added to, so they cannot create one. */
export function requireNonGuest(user: AuthUser | null): AuthGuard {
  if (!user) return { denied: error('ログインが必要です', 401, 'UNAUTHORIZED'), user: null };
  if (user.role === 'guest') return { denied: error('ゲストユーザーはプロジェクトを作成できません。', 403, 'FORBIDDEN'), user: null };
  return { denied: null, user };
}

export function requireAdmin(user: AuthUser | null): AuthGuard {
  if (!user) return { denied: error('ログインが必要です', 401, 'UNAUTHORIZED'), user: null };
  if (user.role !== 'admin') return { denied: error('管理者権限が必要です', 403, 'FORBIDDEN'), user: null };
  return { denied: null, user };
}
