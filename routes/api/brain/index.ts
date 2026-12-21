import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { brainOverview, updateBrain } from '#server/brain/admin.ts';
import { error, json, parseBodyStrict } from '#server/http.ts';
import { answerMemory } from '#server/memory.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => json(await brainOverview(c.env, user)));
});

export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBodyStrict(c.req.raw);
  if (!body) return error('リクエストボディの JSON が正しくありません', 400);
  return answerMemory(async () => json(await updateBrain(c.env, user, body)));
});
