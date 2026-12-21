import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { brainGraph } from '#server/brain/graph.ts';
import { json } from '#server/http.ts';
import { answerMemory, MemoryError, projectIdOf, timeValue } from '#server/memory.ts';
import { parseBoolFlag } from '#server/projects.ts';

function parseDays(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new MemoryError('days は 1 から 365 の整数で指定してください');
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1 || n > 365) throw new MemoryError('days は 1 から 365 の整数で指定してください');
  return n;
}

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    const q = (name: string) => c.req.query(name);
    return json(
      await brainGraph(c.env.DB, user, {
        projectId: q('project') ? await projectIdOf(c.env.DB, q('project')) : undefined,
        until: timeValue(q('until') || undefined, 'until') ?? undefined,
        days: parseDays(q('days')),
        candidates: parseBoolFlag(q('candidates')),
      })
    );
  });
});
