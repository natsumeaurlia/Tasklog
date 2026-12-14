import { and, eq, gt } from 'drizzle-orm';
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
import { orm } from '#server/orm.ts';
import { users } from '#server/schema.ts';

async function findInvitee(db: D1Database, token: unknown) {
  if (typeof token !== 'string' || !token) return null;
  const invitee = await orm(db)
    .select({ id: users.id, name: users.name, email: users.email, role: users.role })
    .from(users)
    .where(and(eq(users.invite_token_hash, await sha256Hex(token)), eq(users.status, 'invited'), gt(users.invite_expires_at, nowSql())))
    .get();
  return invitee ?? null;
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
  const password_hash = await hashPassword(password);
  const res = await orm(c.env.DB)
    .update(users)
    .set({ password_hash, status: 'active', invite_token_hash: null, invite_expires_at: null, updated_at: nowSql() })
    .where(and(eq(users.id, invitee.id), eq(users.status, 'invited')));
  if (!res.meta.changes) return invalid();
  await recordAuditLog(c.env.DB, { user: invitee, action: '招待を受諾', category: 'security', target: invitee.email, request: c.req.raw });
  const session = await createSession(c.env.DB, invitee.id);
  return json({ ok: true }, 200, { 'Set-Cookie': session.cookie });
});
