import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json, parseBody } from '#server/http.ts';
import { loadMfaAccount, mfaState, newRecoveryCodes, sessionOnlyError } from '#server/mfa.ts';
import { orm } from '#server/orm.ts';
import { recheckPassword } from '#server/password-recheck.ts';
import { users } from '#server/schema.ts';

/** Replaces every recovery code with ten new ones after re-checking the password, and returns them once. */
export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const notSession = await sessionOnlyError(request, env.DB, user.id);
  if (notSession) return notSession;
  const body = await parseBody(request);
  const account = await loadMfaAccount(env.DB, user.id);
  if (!account || mfaState(account) !== 'on') return error('2段階認証が有効になっていません。', 409, 'MFA_NOT_ENABLED');
  const wrong = await recheckPassword(env.DB, request, user, String(body.password ?? ''), account.password_hash, {
    purpose: 'リカバリーコードの再発行',
    message: 'パスワードが正しくありません',
  });
  if (wrong) return wrong;
  const { codes, hashesJson } = await newRecoveryCodes();
  await orm(env.DB).update(users).set({ mfa_recovery_json: hashesJson }).where(eq(users.id, user.id));
  await recordAuditLog(env.DB, { user, action: 'リカバリーコードを再発行', category: 'security', target: user.email, request });
  return json({ recovery_codes: codes });
});
