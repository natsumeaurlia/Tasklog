import { defineScheduled } from 'void';
import { pruneExpiredUnlockAttempts } from '#server/file-share.ts';
import { pruneExpiredRateLimits } from '#server/rate-limit.ts';
import { runDueRecurringIssues } from '#server/recurring.ts';

export const cron = '0 * * * *';

export default defineScheduled(async (controller, env, ctx) => {
  const scheduledAt = controller.scheduledTime ? new Date(controller.scheduledTime) : new Date();
  // First and on its own: recurring issues run whatever it meets, a database not yet migrated to the share link tables too.
  await pruneExpiredUnlockAttempts(env.DB, scheduledAt.getTime()).catch((err: unknown) =>
    console.error('File share password attempt cleanup failed:', err)
  );
  const result = await runDueRecurringIssues(env.DB, scheduledAt, {
    env,
    ctx,
    origin: env.APP_URL || '',
  });
  await pruneExpiredRateLimits(env.DB, scheduledAt.getTime());
  if (result.failed > 0) {
    console.error(`Recurring issues cron completed with ${result.failed} failure(s), created ${result.created}`);
  }
});
