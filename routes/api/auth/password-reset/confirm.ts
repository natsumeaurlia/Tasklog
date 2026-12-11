import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { accountPolicy, hashPassword, passwordPolicyError, passwordSignInBlocked, sha256Hex, ssoRequiredError } from '#server/auth.ts';
import { error, json, nowSql, parseBody } from '#server/http.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from '#server/rate-limit.ts';
import type { UserRow } from '#server/types.ts';

const invalid = () =>
  error('このリンクは期限切れか使用済みです。もう一度パスワードの再設定を申請してください。', 400, 'RESET_TOKEN_INVALID');

/**
 * Sets a new password with a reset link's token, uses the token up and ends every session of the account.
 * It signs no one in: the next sign-in still asks for the second factor of an account that has one.
 * Refused for accounts that must sign in through SSO.
 */
export const POST = defineHandler(async (c) => {
  const rl = await consumeRateLimit(c.env.DB, { key: `pwreset-confirm:ip:${clientRateKey(c.req.raw)}`, limit: 15, windowSec: 900 });
  if (!rl.allowed) return rateLimitError(rl.retryAfterSec);
  const body = await parseBody(c.req.raw);
  const password = String(body.password ?? '');
  const weakPassword = await passwordPolicyError(c.env.DB, password);
  if (weakPassword) return weakPassword;
  if (typeof body.token !== 'string' || !body.token) return invalid();

  const tokenHash = await sha256Hex(body.token);
  const reset = await c.env.DB.prepare(
    `SELECT t.id, u.id AS user_id, u.name, u.email, u.role
     FROM password_reset_tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ? AND t.expires_at > ? AND u.status = 'active'`
  )
    .bind(tokenHash, nowSql())
    .first<{ id: number; user_id: number } & Pick<UserRow, 'name' | 'email' | 'role'>>();
  if (!reset) return invalid();
  if (passwordSignInBlocked(await accountPolicy(c.env.DB), reset.role)) return ssoRequiredError();
  const used = await c.env.DB.prepare('DELETE FROM password_reset_tokens WHERE id = ?').bind(reset.id).run();
  if (!used.meta.changes) return invalid();

  await c.env.DB.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .bind(await hashPassword(password), nowSql(), reset.user_id)
    .run();
  for (const table of ['password_reset_tokens', 'sessions', 'mfa_challenges']) {
    await c.env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(reset.user_id).run();
  }
  await recordAuditLog(c.env.DB, {
    user: { id: reset.user_id, name: reset.name, email: reset.email },
    action: 'パスワードを再設定',
    category: 'security',
    target: reset.email,
    request: c.req.raw,
  });
  return json({ ok: true });
});
