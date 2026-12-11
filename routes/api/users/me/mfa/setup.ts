import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { error, json } from '#server/http.ts';
import { sessionOnlyError } from '#server/mfa.ts';
import { generateTotpSecret, otpauthUri } from '#server/totp.ts';

const alreadyOn = () => error('2段階認証は既に有効です。設定し直すには、先に無効にしてください。', 409, 'MFA_ALREADY_ENABLED');

/** Starts enrolment: a new secret for the authenticator app. Two-step verification stays off until `enable` confirms a code. */
export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const notSession = await sessionOnlyError(c.req.raw, c.env.DB, user.id);
  if (notSession) return notSession;
  const secret = generateTotpSecret();
  const res = await c.env.DB.prepare(
    'UPDATE users SET mfa_secret = ?, mfa_recovery_json = NULL, mfa_last_counter = NULL WHERE id = ? AND mfa_enabled_at IS NULL'
  )
    .bind(secret, user.id)
    .run();
  if (!res.meta.changes) return alreadyOn();
  return json({ secret, otpauth_uri: otpauthUri({ secret, account: user.email, issuer: 'Tasklog' }) });
});
