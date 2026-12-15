import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { parseCookies, error, nowSql } from './http.ts';
import { checkIpRestriction, evaluateIpRestriction } from './ip-guard.ts';
import { orm } from './orm.ts';
import { apiKeys, orgSettings, sessions, users } from './schema.ts';
import { ssoReady } from './sso.ts';
import { constantTimeEqual } from './totp.ts';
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

/** A new personal API key: `pk_` and 40 hex digits. */
export const newApiKey = (): string => `pk_${randomHex(20)}`;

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

const NO_PASSWORD_HASH = `pbkdf2_sha256$${'0'.repeat(32)}$${'0'.repeat(64)}`;

export async function verifyPassword(password: string, storedHash: string | null | undefined): Promise<boolean> {
  if (!storedHash?.startsWith('pbkdf2_sha256$')) {
    // An unknown or password-less account takes as long to refuse as a wrong password, so timing does not reveal which accounts exist.
    await verifyPassword(password, NO_PASSWORD_HASH);
    return false;
  }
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
  return constantTimeEqual(toHex(bits), expectedHex);
}

export async function hmacSha256(secret: string | Uint8Array<ArrayBuffer>, text: string) {
  const raw = typeof secret === 'string' ? enc.encode(secret) : secret;
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, enc.encode(text));
}

export async function hmacSha256Hex(secret: string, text: string) {
  return toHex(await hmacSha256(secret, text));
}

export async function verifyHmacSha256(
  secret: string | null | undefined,
  payloadText: string,
  signatureHeader: string | null | undefined
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  const sigHex = signatureHeader.replace(/^sha256=/, '').trim();
  return constantTimeEqual(await hmacSha256Hex(secret, payloadText), sigHex);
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
  const org = await orm(db)
    .select({
      password_min_length: orgSettings.password_min_length,
      session_timeout_days: orgSettings.session_timeout_days,
      require_mfa: orgSettings.require_mfa,
      sso_enabled: orgSettings.sso_enabled,
      sso_enforce: orgSettings.sso_enforce,
      sso_issuer: orgSettings.sso_issuer,
      sso_login_url: orgSettings.sso_login_url,
      sso_token_url: orgSettings.sso_token_url,
      sso_client_id: orgSettings.sso_client_id,
    })
    .from(orgSettings)
    .where(eq(orgSettings.id, 1))
    .get();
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
  await orm(db).insert(sessions).values({ token_hash: tokenHash, user_id: userId, expires_at: expires, auth_method: authMethod });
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

/** The session token a request presents: the session cookie, or a bearer / `apiKey` value that is not an API key. */
function sessionTokenFrom(request: Request): string {
  const presented = presentedToken(request);
  return parseCookies(request).tasklog_session || (presented && !presented.startsWith('pk_') ? presented : '');
}

/**
 * A 403 when the request presents a personal API key, else null. API keys are managed only from a signed-in
 * session, so a key that leaks cannot read the user's other keys or issue itself a replacement that never expires.
 */
export function refuseApiKey(request: Request): Response | null {
  if (!presentedToken(request).startsWith('pk_')) return null;
  return error('APIキーの確認・発行・削除は、ログインした画面の「個人設定 > APIの設定」から行ってください。', 403, 'SESSION_REQUIRED');
}

/** SHA-256 hash of the request's session token, or null when no session credential is presented. */
export async function sessionTokenHash(request: Request): Promise<string | null> {
  const token = sessionTokenFrom(request);
  return token ? sha256Hex(token) : null;
}

/** The live session of `userId` the request presents, or null when it signed in with an API key instead. */
export async function requestSession(
  request: Request,
  db: D1Database,
  userId: number
): Promise<Pick<SessionRow, 'id' | 'auth_method'> | null> {
  const hash = await sessionTokenHash(request);
  if (!hash) return null;
  return db
    .prepare("SELECT id, auth_method FROM sessions WHERE token_hash = ? AND user_id = ? AND expires_at > datetime('now')")
    .bind(hash, userId)
    .first<Pick<SessionRow, 'id' | 'auth_method'>>();
}

export const authUserColumns = {
  id: users.id,
  user_id: users.user_id,
  email: users.email,
  name: users.name,
  role: users.role,
  avatar_color: users.avatar_color,
  avatar_url: users.avatar_url,
  created_at: users.created_at,
};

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
    const o = orm(env.DB);
    const { ip_restriction_enabled, allowed_ips_json } = orgSettings;
    const [orgRows, keyRows] = await o.batch([
      o.select({ ip_restriction_enabled, allowed_ips_json }).from(orgSettings).where(eq(orgSettings.id, 1)),
      o
        .select({ key_id: sql<number>`${apiKeys.id}`.as('key_id'), ...authUserColumns })
        .from(apiKeys)
        .innerJoin(users, eq(users.id, apiKeys.user_id))
        .where(and(eq(apiKeys.api_key, apiKey), eq(users.status, 'active'), or(isNull(apiKeys.expires_at), gt(apiKeys.expires_at, now)))),
    ]);
    const ipCheck = checkIp ? evaluateIpRestriction(request, orgRows.at(0)) : { allowed: true };
    if (!ipCheck.allowed) return { ipCheck, user: null, mfaSetupRequired: false };
    const row = keyRows.at(0);
    if (row) {
      const { key_id: keyId, ...user } = row;
      const minuteAgo = sqlTime(Date.now() - 60_000);
      await o
        .update(apiKeys)
        .set({ last_used_at: now })
        .where(and(eq(apiKeys.id, keyId), or(isNull(apiKeys.last_used_at), lte(apiKeys.last_used_at, minuteAgo))));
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
  const row = await orm(env.DB)
    .select({
      ip_restriction_enabled: orgSettings.ip_restriction_enabled,
      allowed_ips_json: orgSettings.allowed_ips_json,
      require_mfa: orgSettings.require_mfa,
      auth_method: sessions.auth_method,
      ...authUserColumns,
      mfa_enabled_at: users.mfa_enabled_at,
    })
    .from(orgSettings)
    .leftJoin(sessions, and(eq(sessions.token_hash, tokenHash), gt(sessions.expires_at, sql`datetime('now')`)))
    .leftJoin(users, and(eq(users.id, sessions.user_id), eq(users.status, 'active')))
    .where(eq(orgSettings.id, 1))
    .get();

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
