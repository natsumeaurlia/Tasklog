import { and, eq, gt } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { accountPolicy, hashPassword, passwordPolicyError, passwordSignInBlocked, sha256Hex, ssoRequiredError } from '#server/auth.ts';
import { error, json, nowSql, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from '#server/rate-limit.ts';
import { mfaChallenges, passwordResetTokens, sessions, users } from '#server/schema.ts';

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
  const db = orm(c.env.DB);
  const reset = await db
    .select({ id: passwordResetTokens.id, user_id: users.id, name: users.name, email: users.email, role: users.role })
    .from(passwordResetTokens)
    .innerJoin(users, eq(users.id, passwordResetTokens.user_id))
    .where(and(eq(passwordResetTokens.token_hash, tokenHash), gt(passwordResetTokens.expires_at, nowSql()), eq(users.status, 'active')))
    .get();
  if (!reset) return invalid();
  if (passwordSignInBlocked(await accountPolicy(c.env.DB), reset.role)) return ssoRequiredError();
  const used = await db.delete(passwordResetTokens).where(eq(passwordResetTokens.id, reset.id));
  if (!used.meta.changes) return invalid();

  await db
    .update(users)
    .set({ password_hash: await hashPassword(password), updated_at: nowSql() })
    .where(eq(users.id, reset.user_id));
  for (const table of [passwordResetTokens, sessions, mfaChallenges]) {
    await db.delete(table).where(eq(table.user_id, reset.user_id));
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
