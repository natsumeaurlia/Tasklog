import { and, eq, gt, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { randomHex, requestSession, sha256Hex, sqlTime } from './auth.ts';
import { error, safeJsonParse } from './http.ts';
import { orm } from './orm.ts';
import { clearRateLimits, consumeRateLimit, isRateLimited, refundRateLimits } from './rate-limit.ts';
import { mfaChallenges, users } from './schema.ts';
import { matchTotp } from './totp.ts';
import type { UserRow } from './types.ts';

/** `off`: no secret. `pending`: a secret waits for its first code. `on`: confirmed; sign-in asks for a code. */
export type MfaState = 'off' | 'pending' | 'on';

export type MfaUser = Pick<UserRow, 'id' | 'mfa_secret' | 'mfa_enabled_at' | 'mfa_recovery_json' | 'mfa_last_counter'>;

export const MFA_USER_COLUMNS = {
  mfa_secret: users.mfa_secret,
  mfa_enabled_at: users.mfa_enabled_at,
  mfa_recovery_json: users.mfa_recovery_json,
  mfa_last_counter: users.mfa_last_counter,
};

export type MfaAccount = MfaUser & Pick<UserRow, 'email' | 'name' | 'password_hash'>;

/** The user's two-step verification columns, with what re-checking their password needs. */
export async function loadMfaAccount(db: D1Database, userId: number): Promise<MfaAccount | null> {
  const { id, email, name, password_hash } = users;
  const account = await orm(db)
    .select({ id, email, name, password_hash, ...MFA_USER_COLUMNS })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  return account ?? null;
}

/**
 * Two-step verification changes only from a signed-in browser session, so that an API key alone
 * cannot turn it on for someone else's phone and lock its owner out.
 */
export async function sessionOnlyError(request: Request, db: D1Database, userId: number): Promise<Response | null> {
  if (await requestSession(request, db, userId)) return null;
  return error('2段階認証の設定は、ブラウザーでログインして行ってください。', 403, 'SESSION_REQUIRED');
}

export function mfaState(user: Pick<UserRow, 'mfa_secret' | 'mfa_enabled_at'>): MfaState {
  if (user.mfa_enabled_at) return 'on';
  return user.mfa_secret ? 'pending' : 'off';
}

/** Turns two-step verification off for a user: the secret, the recovery codes, any sign-in waiting for a code and the wrong codes counted. */
export async function clearMfa(db: D1Database, userId: number): Promise<void> {
  // First, so a reset that fails half way can be sent again: once the secret is gone, a retry is refused as not set up.
  await clearRateLimits(db, [dailyFailureKey(userId)]);
  const o = orm(db);
  await o
    .update(users)
    .set({ mfa_secret: null, mfa_enabled_at: null, mfa_recovery_json: null, mfa_last_counter: null })
    .where(eq(users.id, userId));
  await o.delete(mfaChallenges).where(eq(mfaChallenges.user_id, userId));
}

const RECOVERY_CODE_COUNT = 10;

function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[\s-]/g, '');
}

function recoveryHashes(user: Pick<UserRow, 'mfa_recovery_json'>): string[] {
  const hashes: unknown = safeJsonParse(user.mfa_recovery_json, []);
  return Array.isArray(hashes) ? hashes.filter((h): h is string => typeof h === 'string') : [];
}

export function recoveryCodesRemaining(user: Pick<UserRow, 'mfa_recovery_json'>): number {
  return recoveryHashes(user).length;
}

/** New one-time recovery codes to show the user once, and the JSON of their hashes to store. */
export async function newRecoveryCodes(): Promise<{ codes: string[]; hashesJson: string }> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const hex = randomHex(5);
    return `${hex.slice(0, 5)}-${hex.slice(5)}`;
  });
  const hashes = await Promise.all(codes.map((code) => sha256Hex(normalizeRecoveryCode(code))));
  return { codes, hashesJson: JSON.stringify(hashes) };
}

/**
 * Accepts a TOTP code or an unused recovery code of a user with two-step verification on, and uses it up
 * so that it is never accepted again. Returns how the code was accepted, or null.
 */
export async function useSecondFactor(db: D1Database, user: MfaUser, code: string): Promise<'totp' | 'recovery_code' | null> {
  if (!user.mfa_secret || !user.mfa_enabled_at || code.length > 64) return null;
  const counter = await matchTotp(user.mfa_secret, code, Date.now(), user.mfa_last_counter);
  if (counter !== null) {
    const res = await orm(db)
      .update(users)
      .set({ mfa_last_counter: counter })
      .where(and(eq(users.id, user.id), or(isNull(users.mfa_last_counter), lt(users.mfa_last_counter, counter))));
    return res.meta.changes ? 'totp' : null;
  }
  const hash = await sha256Hex(normalizeRecoveryCode(code));
  const hashes = recoveryHashes(user);
  if (!user.mfa_recovery_json || !hashes.includes(hash)) return null;
  const res = await orm(db)
    .update(users)
    .set({ mfa_recovery_json: JSON.stringify(hashes.filter((h) => h !== hash)) })
    .where(and(eq(users.id, user.id), eq(users.mfa_recovery_json, user.mfa_recovery_json)));
  return res.meta.changes ? 'recovery_code' : null;
}

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_MAX_FAILURES = 5;
/** Wrong codes one user may enter across all challenges within the window before sign-in pauses. */
const USER_FAILURE_LIMIT = 10;
const USER_FAILURE_WINDOW_MS = 15 * 60 * 1000;
// Kept apart from the challenges, which are deleted after 15 minutes, so 10 guesses every 15 minutes cannot go on for days.
const USER_DAILY_FAILURE_LIMIT = 30;
const dailyFailureKey = (userId: number) => `mfa:fail-day:${userId}`;
export const MFA_PAUSED_MESSAGE = '確認コードの誤りが続いたため、しばらく待ってからもう一度ログインしてください。';

interface ChallengeRow {
  id: number;
  user_id: number;
  failed_attempts: number;
}

/** A claimed attempt. A valid code gives back its place in the day's wrong-code count, which restarts at `dailyResetAt`. */
export interface MfaChallenge extends ChallengeRow {
  dailyResetAt: string;
}

/**
 * The user has entered too many wrong codes across all their challenges in the last 15 minutes, or in
 * the last day, so sign-in pauses: opening many challenges first does not buy more guesses.
 */
async function mfaPaused(db: D1Database, userId: number): Promise<boolean> {
  if (!(await isRateLimited(db, dailyFailureKey(userId), USER_DAILY_FAILURE_LIMIT)).allowed) return true;
  const windowStart = sqlTime(Date.now() - USER_FAILURE_WINDOW_MS);
  await orm(db).delete(mfaChallenges).where(lte(mfaChallenges.created_at, windowStart));
  const recent = await failuresSince(db, userId, windowStart).get();
  return (recent?.failures ?? 0) >= USER_FAILURE_LIMIT;
}

function failuresSince(db: D1Database, userId: number, windowStart: string) {
  return orm(db)
    .select({ failures: sql<number>`COALESCE(SUM(${mfaChallenges.failed_attempts}), 0)` })
    .from(mfaChallenges)
    .where(and(eq(mfaChallenges.user_id, userId), gt(mfaChallenges.created_at, windowStart)));
}

/**
 * Starts the code step for a user whose password was accepted, and returns the token the client sends
 * with the code. Returns null while sign-in is paused for too many wrong codes.
 */
export async function issueMfaChallenge(db: D1Database, userId: number): Promise<string | null> {
  if (await mfaPaused(db, userId)) return null;
  const now = Date.now();
  const token = randomHex(32);
  await orm(db)
    .insert(mfaChallenges)
    .values({ token_hash: await sha256Hex(token), user_id: userId, expires_at: sqlTime(now + CHALLENGE_TTL_MS), created_at: sqlTime(now) });
  return token;
}

export type MfaAttemptReservation =
  { ok: true; challenge: MfaChallenge; attemptsLeft: number } | { ok: false; reason: 'invalid' | 'locked' };

/**
 * Atomically claims one verification attempt on the challenge before checking the code, so
 * concurrent requests cannot all pass the per-challenge (5) and per-user (10 / 15m) caps together.
 */
export async function reserveMfaAttempt(db: D1Database, token: unknown): Promise<MfaAttemptReservation> {
  if (typeof token !== 'string' || !token) return { ok: false, reason: 'invalid' };
  const now = Date.now();
  const nowStr = sqlTime(now);
  const windowStart = sqlTime(now - USER_FAILURE_WINDOW_MS);
  const o = orm(db);
  const { id, user_id, failed_attempts, expires_at, created_at } = mfaChallenges;
  const lookup = await o
    .select({ id, user_id, failed_attempts })
    .from(mfaChallenges)
    .where(and(eq(mfaChallenges.token_hash, await sha256Hex(token)), gt(expires_at, nowStr)))
    .get();
  if (!lookup) return { ok: false, reason: 'invalid' };
  const dailyKey = dailyFailureKey(lookup.user_id);
  const daily = await consumeRateLimit(db, { key: dailyKey, limit: USER_DAILY_FAILURE_LIMIT, windowSec: 24 * 60 * 60 });
  const dailySlot = { key: dailyKey, resetAt: daily.resetAt };
  if (!daily.allowed) {
    await refundRateLimits(db, [dailySlot]);
    return { ok: false, reason: 'locked' };
  }

  await o.delete(mfaChallenges).where(lte(created_at, windowStart));
  const claimed = (
    await o
      .update(mfaChallenges)
      .set({ failed_attempts: sql`${failed_attempts} + 1` })
      .where(
        and(
          eq(id, lookup.id),
          gt(expires_at, nowStr),
          lt(failed_attempts, CHALLENGE_MAX_FAILURES),
          lt(failuresSince(db, lookup.user_id, windowStart), USER_FAILURE_LIMIT)
        )
      )
      .returning({ id, user_id, failed_attempts })
  ).at(0);

  if (!claimed) {
    await refundRateLimits(db, [dailySlot]);
    return (await mfaPaused(db, lookup.user_id)) ? { ok: false, reason: 'locked' } : { ok: false, reason: 'invalid' };
  }
  return {
    ok: true,
    challenge: { ...claimed, dailyResetAt: daily.resetAt },
    attemptsLeft: Math.max(0, CHALLENGE_MAX_FAILURES - claimed.failed_attempts),
  };
}

/** Uses a challenge up after a valid code, removing the pre-reserved attempt count. */
export async function consumeMfaChallenge(db: D1Database, challenge: MfaChallenge): Promise<boolean> {
  const res = await orm(db).delete(mfaChallenges).where(eq(mfaChallenges.id, challenge.id));
  // The code is already used up, so a failed refund must not stop the sign-in: it only leaves one wrong code counted.
  await refundRateLimits(db, [{ key: dailyFailureKey(challenge.user_id), resetAt: challenge.dailyResetAt }]).catch((err: unknown) =>
    console.error('A valid code could not be taken off the wrong-code count:', err)
  );
  return res.meta.changes > 0;
}
