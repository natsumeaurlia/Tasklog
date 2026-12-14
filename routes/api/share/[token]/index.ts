import { defineHandler } from 'void';
import { rawParam } from '#server/context.ts';
import { diagramsEnabled } from '#server/diagrams/access.ts';
import { clientRateKey, consumeRateLimit, isRateLimited, rateLimitError } from '#server/rate-limit.ts';
import { handlePublicShareGet } from '#server/share.ts';

// GET /api/share/:token
export const GET = defineHandler(async (c) => {
  const ip = clientRateKey(c.req.raw);
  const missCheck = await isRateLimited(c.env.DB, `share:miss:${ip}`, 30);
  if (!missCheck.allowed) return rateLimitError(missCheck.retryAfterSec);
  const readCheck = await consumeRateLimit(c.env.DB, { key: `share:read:${ip}`, limit: 120, windowSec: 60 });
  if (!readCheck.allowed) return rateLimitError(readCheck.retryAfterSec);
  const res = await handlePublicShareGet(c.env.DB, rawParam(c, 'token'), diagramsEnabled(c.env));
  if (res.status === 404) {
    await consumeRateLimit(c.env.DB, { key: `share:miss:${ip}`, limit: 30, windowSec: 900 });
  }
  return res;
});
