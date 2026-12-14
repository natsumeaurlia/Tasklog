import { eq, or, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { accountPolicy, createSession, passwordSignInBlocked, ssoRequiredError, verifyPassword } from '#server/auth.ts';
import { json, error, parseBody } from '#server/http.ts';
import { issueMfaChallenge, MFA_PAUSED_MESSAGE, mfaState } from '#server/mfa.ts';
import { orm } from '#server/orm.ts';
import { clearRateLimits, clientRateKey, consumeRateLimit, isRateLimited, rateLimitError, refundRateLimits } from '#server/rate-limit.ts';
import { users } from '#server/schema.ts';

const LOGIN_WINDOW_SEC = 900;
const LOGIN_IP_LIMIT = 30;
const LOGIN_ACCOUNT_LIMIT = 10;
// Failures one account may take in an hour from all addresses together, so many addresses do not buy endless guesses.
const LOGIN_ACCOUNT_TOTAL_LIMIT = 100;
// The longest email address mail can be delivered to.
const MAX_LOGIN_LENGTH = 254;
const LOGIN_RATE_LIMITED_MSG = 'ログイン試行が多すぎます。しばらく待ってから再試行してください。';

/**
 * The password step. A user with two-step verification on gets `{ mfa_required, mfa_token }` and no
 * session; `POST /api/auth/mfa` with that token and a code signs them in. While the organization
 * enforces SSO, only admins may sign in here; the password is checked first, so the refusal does not
 * tell which accounts exist.
 */
export const POST = defineHandler(async (c) => {
  const body = await parseBody(c.req.raw);
  const login = String(body.email || body.login || '')
    .trim()
    .toLowerCase();
  const password = String(body.password || '');
  if (!login || !password) return error('メールアドレスとパスワードを入力してください', 400);
  if (login.length > MAX_LOGIN_LENGTH) return error('メールアドレスまたはパスワードが正しくありません', 401);

  const ip = clientRateKey(c.req.raw);
  const acctKey = `login:acct:${ip}:${login}`;
  const rules = [
    { key: `login:ip:${ip}`, limit: LOGIN_IP_LIMIT, windowSec: LOGIN_WINDOW_SEC },
    { key: acctKey, limit: LOGIN_ACCOUNT_LIMIT, windowSec: LOGIN_WINDOW_SEC },
    { key: `login:acct-all:${login}`, limit: LOGIN_ACCOUNT_TOTAL_LIMIT, windowSec: 3600 },
  ];
  // A full bucket refuses with reads alone, so a flood of refused attempts does not spend D1 writes.
  for (const rule of rules) {
    const full = await isRateLimited(c.env.DB, rule.key, rule.limit);
    if (!full.allowed) return rateLimitError(full.retryAfterSec, LOGIN_RATE_LIMITED_MSG);
  }
  // Counted before the password is checked, so guesses sent at once cannot all pass a limit none of them has reached.
  // A refused attempt is given back, so one address cannot fill the account's total and lock its owner out.
  const taken: { key: string; resetAt: string }[] = [];
  for (const rule of rules) {
    const used = await consumeRateLimit(c.env.DB, rule);
    taken.push({ key: rule.key, resetAt: used.resetAt });
    if (!used.allowed) {
      await refundRateLimits(c.env.DB, taken);
      return rateLimitError(used.retryAfterSec, LOGIN_RATE_LIMITED_MSG);
    }
  }

  const { id, user_id, email, name, role, status, password_hash, avatar_color, avatar_url, created_at, mfa_secret, mfa_enabled_at } = users;
  const row =
    (await orm(c.env.DB)
      .select({ id, user_id, email, name, role, status, password_hash, avatar_color, avatar_url, created_at, mfa_secret, mfa_enabled_at })
      .from(users)
      .where(or(eq(sql`LOWER(${email})`, login), eq(sql`LOWER(${user_id})`, login)))
      .get()) ?? null;
  const passwordOk = await verifyPassword(password, row?.password_hash);
  if (!row || !passwordOk) {
    await recordAuditLog(c.env.DB, { user: row, action: 'ログイン失敗', category: 'auth', target: login, request: c.req.raw });
    return error('メールアドレスまたはパスワードが正しくありません', 401);
  }
  await refundRateLimits(c.env.DB, taken);
  await clearRateLimits(c.env.DB, [acctKey]);
  if (row.status === 'pending') {
    return error('スペース管理者の承認待ちのため、まだログインできません。', 403, 'PENDING_APPROVAL');
  }
  if (row.status === 'suspended') {
    return error('このアカウントは停止されています。スペース管理者に確認してください。', 403, 'ACCOUNT_SUSPENDED');
  }
  if (passwordSignInBlocked(await accountPolicy(c.env.DB), row.role)) {
    await recordAuditLog(c.env.DB, {
      user: row,
      action: 'ログイン失敗',
      category: 'auth',
      target: login,
      details: { reason: 'sso_required' },
      request: c.req.raw,
    });
    return ssoRequiredError();
  }

  if (mfaState(row) === 'on') {
    const mfaToken = await issueMfaChallenge(c.env.DB, row.id);
    if (!mfaToken) {
      return error(MFA_PAUSED_MESSAGE, 429, 'MFA_LOCKED');
    }
    return json({ mfa_required: true, mfa_token: mfaToken });
  }

  const session = await createSession(c.env.DB, row.id);
  await recordAuditLog(c.env.DB, {
    user: row,
    action: 'ログイン成功',
    category: 'auth',
    target: login,
    details: { method: 'password' },
    request: c.req.raw,
  });
  const safeUser = {
    id: row.id,
    user_id: row.user_id,
    email: row.email,
    name: row.name,
    role: row.role,
    avatar_color: row.avatar_color,
    avatar_url: row.avatar_url,
    created_at: row.created_at,
  };
  return json({ user: safeUser, token: session.token }, 200, { 'Set-Cookie': session.cookie });
});
