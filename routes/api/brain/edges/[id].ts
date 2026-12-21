import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { decideEdge } from '#server/brain/consolidation.ts';
import { digitsParam } from '#server/context.ts';
import { error, json, parseBodyStrict } from '#server/http.ts';
import { answerMemory, memoryIdOf } from '#server/memory.ts';

export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBodyStrict(c.req.raw);
  if (!body) return error('リクエストボディの JSON が正しくありません', 400);
  return answerMemory(async () => json(await decideEdge(c.env, user, memoryIdOf(digitsParam(c, 'id')), body)));
});
