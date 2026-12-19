import { defineHandler } from 'void';
import { requireAdmin } from '#server/auth.ts';
import { updateProjectLevels } from '#server/brain/admin.ts';
import { json, parseBody } from '#server/http.ts';
import { answerMemory } from '#server/memory.ts';

export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => json(await updateProjectLevels(c.env, user, await parseBody(c.req.raw))));
});
