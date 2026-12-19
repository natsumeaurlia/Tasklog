import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { brainOverview, updateBrain } from '#server/brain/admin.ts';
import { json, parseBody } from '#server/http.ts';
import { answerMemory } from '#server/memory.ts';

export const GET = defineHandler(async (c) => {
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => json(await brainOverview(c.env)));
});

export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => json(await updateBrain(c.env, user, await parseBody(c.req.raw))));
});
