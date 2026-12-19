import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { brainSettings } from '#server/brain/settings.ts';
import { reflect } from '#server/brain/skills.ts';
import { json, parseBody } from '#server/http.ts';
import { answerMemory } from '#server/memory.ts';
import { consumeRateLimit, rateLimitError } from '#server/rate-limit.ts';

const DRAFTS_PER_HOUR = 30;

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    const limit = await consumeRateLimit(c.env.DB, { key: `brain-reflect:${user.id}`, limit: DRAFTS_PER_HOUR, windowSec: 3600 });
    if (!limit.allowed) return rateLimitError(limit.retryAfterSec);
    return json(await reflect(c.env, await brainSettings(c.env.DB), user, await parseBody(c.req.raw)), 201);
  });
});
