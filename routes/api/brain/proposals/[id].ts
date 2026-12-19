import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { decideTaskProposal } from '#server/brain/dreaming.ts';
import { apiContext, digitsParam } from '#server/context.ts';
import { error, json, parseBodyStrict } from '#server/http.ts';
import { answerMemory, memoryIdOf } from '#server/memory.ts';

export const POST = defineHandler(async (c) => {
  const { request, env, ctx } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBodyStrict(request);
  if (!body) return error('リクエストボディの JSON が正しくありません', 400);
  const id = memoryIdOf(digitsParam(c, 'id'));
  return answerMemory(async () => json(await decideTaskProposal(env, ctx, user, id, body, new URL(request.url).origin)));
});
