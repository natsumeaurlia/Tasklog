import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { updateProjectLevels } from '#server/brain/admin.ts';
import { error, json, parseBodyStrict } from '#server/http.ts';
import { answerMemory } from '#server/memory.ts';

export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBodyStrict(c.req.raw);
  if (!body) return error('リクエストボディの JSON が正しくありません', 400);
  return answerMemory(async () => json(await updateProjectLevels(c.env, user, body)));
});
