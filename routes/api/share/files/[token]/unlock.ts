import { defineHandler } from 'void';
import { verifyPassword } from '#server/auth.ts';
import { apiContext, rawParam } from '#server/context.ts';
import { openFileShare, unlockCookie } from '#server/file-share.ts';
import { error, json, parseBody } from '#server/http.ts';
import { clientRateKey, consumeRateLimit, rateLimitError, refundRateLimits } from '#server/rate-limit.ts';

export const POST = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { refused, open } = await openFileShare(env.DB, request, rawParam(c, 'token'));
  if (refused) return refused;
  if (open.link.password_hash === null) return json({ ok: true });

  // Counted before the password is checked, so guesses sent at once cannot all pass a limit none of them has reached.
  // The address is checked first, so one address cannot spend the whole link's budget.
  const rules = [
    { key: `fshare:pw:${open.link.id}:${clientRateKey(request)}`, limit: 10, windowSec: 900 },
    { key: `fshare:pw:${open.link.id}`, limit: 100, windowSec: 900 },
  ];
  const taken: { key: string; resetAt: string }[] = [];
  for (const rule of rules) {
    const used = await consumeRateLimit(env.DB, rule);
    taken.push({ key: rule.key, resetAt: used.resetAt });
    if (!used.allowed) {
      await refundRateLimits(env.DB, taken);
      return rateLimitError(used.retryAfterSec, 'パスワードの試行が多すぎます。しばらく待ってから再試行してください。');
    }
  }
  const { password } = await parseBody(request);
  if (typeof password !== 'string' || !password || password.length > 128 || !(await verifyPassword(password, open.link.password_hash))) {
    return error('パスワードが正しくありません', 401, 'INVALID_PASSWORD');
  }
  // Viewers who know the password must not use up the link's budget for the next ones.
  await refundRateLimits(env.DB, taken);
  return json({ ok: true }, 200, { 'Set-Cookie': await unlockCookie(open) });
});
