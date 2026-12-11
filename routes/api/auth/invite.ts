import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import {
  accountPolicy,
  createSession,
  hashPassword,
  passwordPolicyError,
  passwordSignInBlocked,
  sha256Hex,
  ssoRequiredError,
} from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json, nowSql, parseBody } from '#server/http.ts';
import type { UserRow } from '#server/types.ts';

type Invitee = Pick<UserRow, 'id' | 'name' | 'email' | 'role'>;

/** The invite-pending user an unexpired invite token belongs to. */
async function findInvitee(db: D1Database, token: unknown): Promise<Invitee | null> {
  if (typeof token !== 'string' || !token) return null;
  return db
    .prepare("SELECT id, name, email, role FROM users WHERE invite_token_hash = ? AND status = 'invited' AND invite_expires_at > ?")
    .bind(await sha256Hex(token), nowSql())
    .first<Invitee>();
}

const invalid = () =>
  error('この招待リンクは期限切れか使用済みのため使えません。スペース管理者に再発行を頼んでください。', 404, 'INVITE_INVALID');

/** Who an invite link is for, so the invite page can greet them before they set a password. */
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const invitee = await findInvitee(env.DB, url.searchParams.get('token'));
  if (!invitee) return invalid();
  return json({ invitee: { name: invitee.name, email: invitee.email } });
});

/** Takes the invited account over: sets its password, activates it, uses up the link and signs in. */
export const POST = defineHandler(async (c) => {
  const body = await parseBody(c.req.raw);
  const password = String(body.password || '');
  const weakPassword = await passwordPolicyError(c.env.DB, password);
  if (weakPassword) return weakPassword;
  const invitee = await findInvitee(c.env.DB, body.token);
  if (!invitee) return invalid();
  // While SSO is enforced the invitee joins by signing in through the identity provider, which accepts the invite.
  if (passwordSignInBlocked(await accountPolicy(c.env.DB), invitee.role)) return ssoRequiredError();
  const res = await c.env.DB.prepare(
    `UPDATE users SET password_hash = ?, status = 'active', invite_token_hash = NULL, invite_expires_at = NULL, updated_at = ?
       WHERE id = ? AND status = 'invited'`
  )
    .bind(await hashPassword(password), nowSql(), invitee.id)
    .run();
  if (!res.meta.changes) return invalid();
  await recordAuditLog(c.env.DB, { user: invitee, action: '招待を受諾', category: 'security', target: invitee.email, request: c.req.raw });
  const session = await createSession(c.env.DB, invitee.id);
  return json({ ok: true }, 200, { 'Set-Cookie': session.cookie });
});
