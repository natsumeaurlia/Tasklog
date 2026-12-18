import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { error, json } from '#server/http.ts';
import { answerMemory, oneOf, projectIdOf, recallMemories, SCOPE_TYPES, timeValue } from '#server/memory.ts';
import { parseBoolFlag } from '#server/projects.ts';
import { consumeRateLimit, rateLimitError } from '#server/rate-limit.ts';

// Each recall may query AI Search once per audience, which the organization pays for.
const RECALLS_PER_HOUR = 300;

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const q = (name: string) => c.req.query(name);
  const query = (q('q') ?? '').trim();
  if (!query) return error('検索する内容を q に指定してください', 400);
  return answerMemory(async () => {
    const options = {
      query,
      projectId: q('project') ? await projectIdOf(c.env.DB, q('project')) : undefined,
      scopeType: oneOf(q('scope_type'), SCOPE_TYPES, 'scope_type'),
      asOf: timeValue(q('as_of') || undefined, 'as_of') ?? undefined,
      includeHistory: parseBoolFlag(q('include_history')),
      limit: Number(q('limit')) || undefined,
      threshold: Number(q('match_threshold')) || undefined,
    };
    const limit = await consumeRateLimit(c.env.DB, { key: `memory-recall:${user.id}`, limit: RECALLS_PER_HOUR, windowSec: 3600 });
    if (!limit.allowed) return rateLimitError(limit.retryAfterSec);
    return json(await recallMemories(c.env, user, options));
  });
});
