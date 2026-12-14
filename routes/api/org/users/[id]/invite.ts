import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { sendInviteEmail } from '#server/account-email.ts';
import { randomHex, requireAdmin, sha256Hex, sqlTime } from '#server/auth.ts';
import { apiContext, apiNotFound, digitsParam } from '#server/context.ts';
import { describeMailResult } from '#server/email.ts';
import { error, json, nowSql } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { users } from '#server/schema.ts';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Issues a new invite link token for an invite-pending user and mails them the link; the previous link stops working.
 * The token also goes back to the admin, whose client builds the same link to copy, and `mail` says whether the mail went out.
 */
export const POST = defineHandler(async (c) => {
  const { request, env, url } = apiContext(c);
  const id = digitsParam(c, 'id');
  if (id === null) return apiNotFound(c);
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const token = randomHex(32);
  const expires = sqlTime(Date.now() + INVITE_TTL_MS);
  const res = await env.DB.prepare(
    "UPDATE users SET invite_token_hash = ?, invite_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'invited' AND import_staging = 0"
  )
    .bind(await sha256Hex(token), expires, nowSql(), Number(id))
    .run();
  if (!res.meta.changes) return error('招待待ちのユーザーにだけ招待リンクを発行できます。', 409, 'NOT_INVITED');
  await recordAuditLog(env.DB, { user, action: '招待リンクを発行', category: 'user', target: `user#${id}`, request });
  // A row deleted in between still fails on null.
  const invitee = ((await orm(env.DB)
    .select({ name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, Number(id)))
    .get()) ?? null)!;
  const mail = await sendInviteEmail(env, { origin: url.origin, invitee, inviter: user, token });
  return json({ token, expires_at: expires, mail: describeMailResult(mail, invitee.email) });
});
