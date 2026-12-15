import { defineScheduled } from 'void';
import { retryEvents } from '#server/connector/events.ts';

export const cron = '*/5 * * * *';
export default defineScheduled(async (_controller, env) => {
  await retryEvents(env);
});
