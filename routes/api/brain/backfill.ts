import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { backfill } from '#server/brain/admin.ts';
import { json, parseBody } from '#server/http.ts';
import { answerMemory } from '#server/memory.ts';

export const POST = defineHandler(async (c) => {
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => json(await backfill(c.env, await parseBody(c.req.raw))));
});
