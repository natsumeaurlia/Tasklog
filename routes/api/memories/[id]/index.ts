import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { digitsParam } from '#server/context.ts';
import { error, json, parseBodyStrict } from '#server/http.ts';
import { answerMemory, deleteMemory, getMemory, memoryIdOf, updateMemory } from '#server/memory.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => json(await getMemory(c.env.DB, user, memoryIdOf(digitsParam(c, 'id')))));
});

export const PATCH = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBodyStrict(c.req.raw);
  if (!body) return error('リクエスト本文の JSON が正しくありません', 400, 'INVALID_JSON');
  return answerMemory(async () => json(await updateMemory(c.env, user, memoryIdOf(digitsParam(c, 'id')), body)));
});

export const DELETE = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    await deleteMemory(c.env, user, memoryIdOf(digitsParam(c, 'id')));
    return json({ ok: true });
  });
});
