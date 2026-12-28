import { defineScheduled } from 'void';
import { runBrainQueue } from '#server/brain/queue.ts';
import { dispatchReplyEmails } from '#server/comment-reply-mail.ts';
import { dispatchReplyWebhooks } from '#server/comment-reply-webhooks.ts';
import { waitForDeliveries } from '#server/deliveries.ts';
import { retryEvents } from '#server/connector/events.ts';

export const cron = '*/5 * * * *';
export default defineScheduled(async (_controller, env) => {
  await waitForDeliveries([retryEvents(env), dispatchReplyWebhooks(env, null), dispatchReplyEmails(env), runBrainQueue(env)]);
});
