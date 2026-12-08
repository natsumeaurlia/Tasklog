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
  // Each cleanup stands alone: one that fails, such as on a schema a deploy with --skip-migrations left behind,
  // neither stops the other nor fails the tick.
  const pruned = await Promise.allSettled([pruneExpiredRateLimits(env.DB, nowMs), pruneCliAuthRequests(env.DB, nowMs)]);
  for (const outcome of pruned) {
    if (outcome.status === 'rejected') console.error('Hourly cleanup failed:', outcome.reason);
  }
  if (result.failed > 0) {
    console.error(`Recurring issues cron completed with ${result.failed} failure(s), created ${result.created}`);
  }
});
