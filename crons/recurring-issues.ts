import { defineScheduled } from 'void';
import { pruneCliAuthRequests } from '#server/cli-auth.ts';
import { pruneExpiredRateLimits } from '#server/rate-limit.ts';
import { runDueRecurringIssues } from '#server/recurring.ts';

export const cron = '0 * * * *';

export default defineScheduled(async (controller, env, ctx) => {
  const scheduledAt = controller.scheduledTime ? new Date(controller.scheduledTime) : new Date();
  const result = await runDueRecurringIssues(env.DB, scheduledAt, {
    env,
    ctx,
    origin: env.APP_URL || '',
  });
  const nowMs = scheduledAt.getTime();
  // Both cleanups run to the end. The one of CLI sign-ins only logs its failure, as its table is missing on a schema a
  // deploy with --skip-migrations left behind; the rate limit one fails the tick, as it always did.
  const [rateLimits, cliAuth] = await Promise.allSettled([pruneExpiredRateLimits(env.DB, nowMs), pruneCliAuthRequests(env.DB, nowMs)]);
  if (cliAuth.status === 'rejected') console.error('Cleaning up CLI sign-in requests failed:', cliAuth.reason);
  if (rateLimits.status === 'rejected') throw rateLimits.reason;
  if (result.failed > 0) {
    console.error(`Recurring issues cron completed with ${result.failed} failure(s), created ${result.created}`);
  }
});
