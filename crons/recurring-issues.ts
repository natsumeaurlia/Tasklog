import { defineScheduled } from 'void';
import { pruneCliAuthRequests } from '#server/cli-auth.ts';
import { runNightlyConsolidation } from '#server/brain/consolidation.ts';
import { collectAbandonedCopies } from '#server/diagrams/copy-jobs.ts';
import { runDiagramIssueEffects } from '#server/diagrams/issue-effects.ts';
import { flushStorageDeletes } from '#server/files.ts';
import { cleanupStaleImports } from '#server/import-export.ts';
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
  // All cleanups run to the end. The one of CLI sign-ins only logs its failure, as its table is missing on a schema a
  // deploy with --skip-migrations left behind; the rate limit one fails the tick, as it always did.
  const [rateLimits, cliAuth, imports, diagramEffects, copies, storage, digests] = await Promise.allSettled([
    pruneExpiredRateLimits(env.DB, nowMs),
    pruneCliAuthRequests(env.DB, nowMs),
    cleanupStaleImports(env.DB),
    runDiagramIssueEffects(env),
    collectAbandonedCopies(env),
    flushStorageDeletes(env),
    runNightlyConsolidation(env, scheduledAt),
  ]);
  if (cliAuth.status === 'rejected') console.error('Cleaning up CLI sign-in requests failed:', cliAuth.reason);
  if (copies.status === 'rejected') console.error('Cleaning up abandoned diagram copies failed:', copies.reason);
  if (diagramEffects.status === 'rejected') console.error('Recovering diagram issue effects failed:', diagramEffects.reason);
  if (digests.status === 'rejected') console.error('Drafting Tasklog Brain digests failed:', digests.reason);
  if (rateLimits.status === 'rejected') throw rateLimits.reason;
  if (imports.status === 'rejected') throw imports.reason;
  if (storage.status === 'rejected') throw storage.reason;
  if (result.failed > 0) {
    console.error(`Recurring issues cron completed with ${result.failed} failure(s), created ${result.created}`);
  }
});
