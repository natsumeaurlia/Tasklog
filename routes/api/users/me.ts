import { and, eq, ne } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { requireAuth, hashPassword, passwordPolicyError, requestSession } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, isValidHexColor, parseBody, nowSql } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { recheckPassword } from '#server/password-recheck.ts';
import { sessions, users } from '#server/schema.ts';
import type { AuthUser, RequestBody, UserRow } from '#server/types.ts';

/**
 * The new password's hash, or the answer refusing it: a change needs the current password and must meet the policy.
 * The policy comes first, so a refused new password says nothing about whether the current one was right.
 */
async function newPasswordHash(
  db: D1Database,
  request: Request,
  user: AuthUser,
  body: RequestBody
): Promise<{ hash: string } | { denied: Response }> {
  const current = String(body.current_password ?? '');
  if (!current) return { denied: error('現在のパスワードを入力してください', 400, 'CURRENT_PASSWORD_REQUIRED') };
  const password = String(body.password);
  const weak = await passwordPolicyError(db, password);
  if (weak) return { denied: weak };
  const row = await orm(db).select({ password_hash: users.password_hash }).from(users).where(eq(users.id, user.id)).get();
  const wrong = await recheckPassword(db, request, user, current, row?.password_hash, {
    purpose: 'パスワード変更',
    message: '現在のパスワードが正しくありません',
  });
  if (wrong) return { denied: wrong };
  return { hash: await hashPassword(password) };
}

type ProfileFields = Pick<UserRow, 'name' | 'avatar_color' | 'email_notifications'>;

/** The profile fields the body sets to a value other than the stored one, for the audit log. */
async function changedProfileFields(db: D1Database, userId: number, body: RequestBody): Promise<(keyof ProfileFields)[]> {
  const { name, avatar_color, email_notifications } = users;
  const current = await orm(db).select({ name, avatar_color, email_notifications }).from(users).where(eq(users.id, userId)).get();
  if (!current) return [];
  const requested: Partial<ProfileFields> = {
    name: body.name ? String(body.name).trim() : undefined,
    avatar_color: body.avatar_color ? String(body.avatar_color).trim() : undefined,
    email_notifications: body.email_notifications === undefined ? undefined : body.email_notifications ? 1 : 0,
  };
  return (Object.keys(requested) as (keyof ProfileFields)[]).filter(
    (field) => requested[field] !== undefined && requested[field] !== current[field]
  );
}

export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const updates: Partial<typeof users.$inferInsert> = {};
  const passwordChange = body.password === undefined ? null : await newPasswordHash(env.DB, request, user, body);
  if (passwordChange && 'denied' in passwordChange) return passwordChange.denied;
  const profileChanges = await changedProfileFields(env.DB, user.id, body);
  if (body.name) updates.name = String(body.name).trim();
  if (body.avatar_color !== undefined) {
    const color = String(body.avatar_color).trim();
    if (!isValidHexColor(color)) return error('アイコン色は #RRGGBB 形式で指定してください', 400);
    updates.avatar_color = color;
  }
  if (passwordChange) updates.password_hash = passwordChange.hash;
  if (body.email_notifications !== undefined) updates.email_notifications = body.email_notifications ? 1 : 0;
  if (Object.keys(updates).length > 0) {
    updates.updated_at = nowSql();
    await orm(env.DB).update(users).set(updates).where(eq(users.id, user.id));
  }
  if (passwordChange) {
    // Whoever knew the old password may hold another session; only the one making the change survives.
    const session = await requestSession(request, env.DB, user.id);
    await orm(env.DB)
      .delete(sessions)
      .where(and(eq(sessions.user_id, user.id), ne(sessions.id, session?.id ?? 0)));
    await recordAuditLog(env.DB, { user, action: 'パスワードを変更', category: 'security', target: user.email, request });
  }
  if (profileChanges.length > 0) {
    await recordAuditLog(env.DB, { user, action: 'プロフィールを更新', category: 'user', target: profileChanges.join(', '), request });
  }
  const { id, user_id, email, name, role, avatar_color, avatar_url, email_notifications, created_at } = users;
  const updated = await orm(env.DB)
    .select({ id, user_id, email, name, role, avatar_color, avatar_url, email_notifications, created_at })
    .from(users)
    .where(eq(users.id, user.id))
    .get();
  return json({ user: updated ?? null });
});
