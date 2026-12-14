import { and, eq, ne, sql } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { accountPolicy, passwordSignInBlocked, randomHex, sha256Hex, sqlTime } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { readMailSettings, resolveMailTransport, sendMail } from '#server/email.ts';
import { error, json, parseBody } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { clientRateKey, consumeRateLimit, rateLimitError } from '#server/rate-limit.ts';
import { passwordResetTokens, users } from '#server/schema.ts';
import type { Env, UserRow } from '#server/types.ts';

const TOKEN_TTL_MS = 60 * 60 * 1000;
/** One mail per account per minute, so the form cannot be used to flood someone's inbox. */
const RESEND_INTERVAL_MS = 60 * 1000;

type ResetUser = Pick<UserRow, 'id' | 'name' | 'email' | 'role'>;

async function mailResetLink(env: Env, request: Request, user: ResetUser): Promise<void> {
  const now = Date.now();
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const inserted = await env.DB.prepare(
    `INSERT INTO password_reset_tokens (token_hash, user_id, expires_at, created_at)
     SELECT ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM password_reset_tokens WHERE user_id = ? AND created_at > ?)`
  )
    .bind(tokenHash, user.id, sqlTime(now + TOKEN_TTL_MS), sqlTime(now), user.id, sqlTime(now - RESEND_INTERVAL_MS))
    .run();
  if (inserted.meta.changes === 0) return;
  await orm(env.DB)
    .delete(passwordResetTokens)
    .where(and(eq(passwordResetTokens.user_id, user.id), ne(passwordResetTokens.token_hash, tokenHash)));
  const link = `${new URL(request.url).origin}/reset-password?token=${token}`;
  const result = await sendMail(env, env.DB, {
    toEmail: user.email,
    subject: '[Tasklog] パスワードの再設定',
    text: [
      `${user.name} さん`,
      '',
      'Tasklog のパスワード再設定を受け付けました。次のリンクを開き、1時間以内に新しいパスワードを設定してください。',
      '',
      link,
      '',
      'リンクは1回だけ使えます。心当たりがない場合はこのメールを破棄してください。パスワードは変わりません。',
    ].join('\n'),
  });
  await recordAuditLog(env.DB, {
    user,
    action: 'パスワード再設定を要求',
    category: 'security',
    target: user.email,
    details: { mail: result },
    request,
  });
}

/**
 * Mails a one-hour, single-use reset link to an active account with this address. The answer is the
 * same whether or not such an account exists, and the mail goes out after it, so neither the answer
 * nor its timing tells who has an account. While the organization enforces SSO, only admins get a link.
 * A deployment that cannot send mail refuses before looking the address up, which says nothing about accounts either.
 */
export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const body = await parseBody(request);
  const email = String(body.email ?? '')
    .trim()
    .toLowerCase();
  if (!email) return error('メールアドレスを入力してください', 400);
  const rl = await consumeRateLimit(env.DB, { key: `pwreset:ip:${clientRateKey(request)}`, limit: 15, windowSec: 900 });
  if (!rl.allowed) return rateLimitError(rl.retryAfterSec);
  const transport = await resolveMailTransport(env, await readMailSettings(env.DB));
  if (!transport.ready) {
    return error(
      'このスペースではメール送信が設定されていないため、再設定用のリンクを送れません。スペース管理者に連絡してください。',
      503,
      'EMAIL_NOT_CONFIGURED'
    );
  }
  const user = await orm(env.DB)
    .select({ id: users.id, name: users.name, email: users.email, role: users.role })
    .from(users)
    .where(and(eq(sql`LOWER(${users.email})`, email), eq(users.status, 'active')))
    .get();
  if (user && !passwordSignInBlocked(await accountPolicy(env.DB), user.role)) {
    ctx.waitUntil(mailResetLink(env, request, user).catch((err: unknown) => console.error('Password reset mail failed:', err)));
  }
  return json({
    ok: true,
    message: '入力したメールアドレスのアカウントがあれば、パスワード再設定用のリンクを送信しました。',
  });
});
