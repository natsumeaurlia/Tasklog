import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { requestSession, requireAuth } from '#server/auth.ts';
import { error, json, nowSql, parseBody } from '#server/http.ts';
import { loadMfaAccount, mfaState, newRecoveryCodes, sessionOnlyError } from '#server/mfa.ts';
import { matchTotp } from '#server/totp.ts';

/** Confirms the pending secret with a code from the app, turns two-step verification on and returns the recovery codes once. */
export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const notSession = await sessionOnlyError(c.req.raw, c.env.DB, user.id);
  if (notSession) return notSession;
  const body = await parseBody(c.req.raw);
  const account = await loadMfaAccount(c.env.DB, user.id);
  if (!account?.mfa_secret || mfaState(account) !== 'pending') {
    return error('2段階認証の設定を最初からやり直してください。', 409, 'MFA_NOT_PENDING');
  }
  const counter = await matchTotp(account.mfa_secret, String(body.code ?? ''), Date.now());
  if (counter === null) return error('確認コードが正しくありません', 400, 'MFA_CODE_INVALID');

  const { codes, hashesJson } = await newRecoveryCodes();
  const res = await c.env.DB.prepare(
    `UPDATE users SET mfa_enabled_at = ?, mfa_recovery_json = ?, mfa_last_counter = ?
     WHERE id = ? AND mfa_secret = ? AND mfa_enabled_at IS NULL`
  )
    .bind(nowSql(), hashesJson, counter, user.id, account.mfa_secret)
    .run();
  if (!res.meta.changes) return error('2段階認証の設定を最初からやり直してください。', 409, 'MFA_NOT_PENDING');

  // Sessions opened with the password alone end here; this one stays signed in.
  const session = await requestSession(c.req.raw, c.env.DB, user.id);
  await c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?')
    .bind(user.id, session?.id ?? 0)
    .run();
  await recordAuditLog(c.env.DB, { user, action: '2段階認証を有効化', category: 'security', target: user.email, request: c.req.raw });
  return json({ enabled: true, recovery_codes: codes });
});
