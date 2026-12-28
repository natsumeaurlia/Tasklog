import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { brainStats } from '#server/brain/graph.ts';
import { json } from '#server/http.ts';
import { answerMemory, MemoryError, projectIdOf } from '#server/memory.ts';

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
    const project = c.req.query('project');
    return json(
      await brainStats(c.env.DB, user, {
        projectId: project ? await projectIdOf(c.env.DB, project) : undefined,
        days: parseDays(c.req.query('days')),
      })
    );
  });
});
