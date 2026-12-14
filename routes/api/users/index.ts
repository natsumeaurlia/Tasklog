import { eq, or } from 'drizzle-orm';
import { defineHandler } from 'void';
import { sendAccountCreatedEmail } from '#server/account-email.ts';
import { requireAuth, requireAdmin, hashPassword, passwordPolicyError } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { describeMailResult } from '#server/email.ts';
import { json, error, isValidHexColor, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { users } from '#server/schema.ts';
import { AVATAR_COLORS, validEmail } from '#server/users.ts';
import type { UserRow } from '#server/types.ts';

type UserListItem = Pick<UserRow, 'id' | 'user_id' | 'email' | 'name' | 'role' | 'avatar_color' | 'avatar_url' | 'created_at'>;

/**
 * The active users, for member lists and pickers. For admins, `?status=pending` lists the signups awaiting approval,
 * `?status=invited` the accounts an import added that wait for their owner, and `?status=suspended` the accounts the
 * identity provider deactivated, and every row says whether the user has two-step verification on.
 */
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const asked = url.searchParams.get('status');
  const status = asked === 'pending' || asked === 'invited' || asked === 'suspended' ? asked : 'active';
  const { denied, user } = status === 'active' ? requireAuth(c.get('currentUser')) : requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const { results } = await env.DB.prepare(
    `SELECT id, user_id, email, name, role, avatar_color, avatar_url, created_at, mfa_enabled_at IS NOT NULL AS two_step
       FROM users WHERE status = ? AND import_staging = 0 ORDER BY id ASC`
  )
    .bind(status)
    .all<UserListItem & { two_step: number }>();
  const users = results.map(({ two_step, ...row }) => (user.role === 'admin' ? { ...row, two_step: two_step === 1 } : row));
  return json({ users });
});

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user: creator } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBody(request);
  const email = String(body.email || '')
    .trim()
    .toLowerCase();
  const name = String(body.name || '').trim();
  const password = String(body.password ?? '');
  const role = ['admin', 'member', 'guest'].includes(body.role) ? body.role : 'member';
  const uid = String(body.user_id || email.split('@')[0] || 'member')
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '')
    .slice(0, 32);

  if (!email || !name) return error('メールアドレスと氏名は必須です', 400);
  if (!validEmail(email)) return error('メールアドレスの形式が正しくありません', 400);
  const weakPassword = await passwordPolicyError(env.DB, password);
  if (weakPassword) return weakPassword;
  const exists = await orm(env.DB)
    .select({ id: users.id })
    .from(users)
    .where(or(eq(users.email, email), eq(users.user_id, uid)))
    .get();
  if (exists) return error('既に登録されているユーザーです', 409);

  const pwHash = await hashPassword(password);
  const color =
    body.avatar_color === undefined || body.avatar_color === ''
      ? AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)]
      : String(body.avatar_color).trim();
  if (!isValidHexColor(color)) return error('アイコン色は #RRGGBB 形式で指定してください', 400);
  const res = await orm(env.DB).insert(users).values({ user_id: uid, email, name, password_hash: pwHash, role, avatar_color: color }).run();
  const created =
    (await orm(env.DB)
      .select({
        id: users.id,
        user_id: users.user_id,
        email: users.email,
        name: users.name,
        role: users.role,
        avatar_color: users.avatar_color,
        avatar_url: users.avatar_url,
        created_at: users.created_at,
      })
      .from(users)
      .where(eq(users.id, res.meta.last_row_id))
      .get()) ?? null;
  const mail = await sendAccountCreatedEmail(env, {
    origin: new URL(request.url).origin,
    user: { name, email },
    creator,
  });
  return json({ user: created, mail: describeMailResult(mail, email) }, 201);
});
