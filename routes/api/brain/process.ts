import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { processNow } from '#server/brain/admin.ts';
import { retryFailed } from '#server/brain/queue.ts';
import { json, parseBody } from '#server/http.ts';
import { answerMemory } from '#server/memory.ts';

export const POST = defineHandler(async (c) => {
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    const body = await parseBody(c.req.raw);
    const retried = body.retry_failed === true ? await retryFailed(c.env.DB) : 0;
    return json({ retried, ...(await processNow(c.env)) });
  });
});
