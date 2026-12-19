import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { digitsParam } from '#server/context.ts';
import { json } from '#server/http.ts';
import { answerMemory, memoryIdOf, promoteMemory } from '#server/memory.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => json(await promoteMemory(c.env, user, memoryIdOf(digitsParam(c, 'id'))), 201));
});
