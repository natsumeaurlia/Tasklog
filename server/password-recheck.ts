import { recordAuditLog } from './audit.ts';
import { verifyPassword } from './auth.ts';
import { error } from './http.ts';
import { clientRateKey, consumeRateLimit, rateLimitError, refundRateLimits } from './rate-limit.ts';
import type { AuthUser } from './types.ts';

/** Wrong passwords are limited and audited like failed sign-ins, so a stolen session cannot be used to guess the password. */
export async function recheckPassword(
  db: D1Database,
  request: Request,
  user: AuthUser,
  password: string,
  storedHash: string | null | undefined,
  refusal: { purpose: string; message: string }
): Promise<Response | null> {
  // Counted before the check, so guesses sent at once cannot all pass a limit none of them has reached.
  const rules = [
    { key: `pwcheck:user:${user.id}`, limit: 10, windowSec: 900 },
    { key: `pwcheck:ip:${clientRateKey(request)}`, limit: 30, windowSec: 900 },
  ];
  const taken: { key: string; resetAt: string }[] = [];
  for (const rule of rules) {
    const used = await consumeRateLimit(db, rule);
    taken.push({ key: rule.key, resetAt: used.resetAt });
    if (!used.allowed) {
      await refundRateLimits(db, taken);
      return rateLimitError(used.retryAfterSec, 'パスワードの確認に続けて失敗しました。しばらく待ってから再試行してください。');
    }
  }
  if (await verifyPassword(password, storedHash)) {
    await refundRateLimits(db, taken);
    return null;
  }
  await recordAuditLog(db, { user, action: 'パスワードの再確認に失敗', category: 'security', target: refusal.purpose, request });
  return error(refusal.message, 400, 'INVALID_PASSWORD');
}
