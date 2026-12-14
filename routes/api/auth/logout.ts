import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { recordAuditLog } from '#server/audit.ts';
import { sessionCookieHeader, sha256Hex } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, parseCookies } from '#server/http.ts';
import { orm } from '#server/orm.ts';
import { sessions } from '#server/schema.ts';

export const POST = defineHandler(async (c) => {
  const { request, env, user } = apiContext(c);
  const cookies = parseCookies(request);
  if (cookies.tasklog_session) {
    const tokenHash = await sha256Hex(cookies.tasklog_session);
    const res = await orm(env.DB).delete(sessions).where(eq(sessions.token_hash, tokenHash));
    if (user && res.meta.changes) {
      await recordAuditLog(env.DB, { user, action: 'ログアウト', category: 'auth', target: user.email, request });
    }
  }
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookieHeader('', 0) });
});
