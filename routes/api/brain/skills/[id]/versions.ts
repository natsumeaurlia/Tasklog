import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { proposeVersion } from '#server/brain/skills.ts';
import { digitsParam } from '#server/context.ts';
import { json, parseBody } from '#server/http.ts';
import { answerMemory, memoryIdOf } from '#server/memory.ts';

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () =>
    json(await proposeVersion(c.env, user, memoryIdOf(digitsParam(c, 'id')), await parseBody(c.req.raw)), 201)
  );
});
