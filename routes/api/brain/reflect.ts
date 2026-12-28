import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { brainSettings } from '#server/brain/settings.ts';
import { reflect } from '#server/brain/skills.ts';
import { error, json, parseBodyStrict } from '#server/http.ts';
import { answerMemory } from '#server/memory.ts';
import { consumeRateLimit, rateLimitError } from '#server/rate-limit.ts';

const DRAFTS_PER_HOUR = 30;

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBodyStrict(c.req.raw);
  if (!body) return error('リクエストボディの JSON が正しくありません', 400);
  return answerMemory(async () => {
    const limit = await consumeRateLimit(c.env.DB, { key: `brain-reflect:${user.id}`, limit: DRAFTS_PER_HOUR, windowSec: 3600 });
    if (!limit.allowed) return rateLimitError(limit.retryAfterSec);
    return json(await reflect(c.env, await brainSettings(c.env.DB), user, body), 201);
  });
});
