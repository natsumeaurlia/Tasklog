import { defineScheduled } from 'void';
import { dispatchReplyWebhooks } from '#server/comment-reply-webhooks.ts';
import { retryEvents } from '#server/connector/events.ts';

export const cron = '*/5 * * * *';
export default defineScheduled(async (_controller, env) => {
  await Promise.all([retryEvents(env), dispatchReplyWebhooks(env, null)]);
});
