import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { brainGraph } from '#server/brain/graph.ts';
import { json } from '#server/http.ts';
import { answerMemory, projectIdOf, timeValue } from '#server/memory.ts';
import { parseBoolFlag } from '#server/projects.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    const q = (name: string) => c.req.query(name);
    return json(
      await brainGraph(c.env.DB, user, {
        projectId: q('project') ? await projectIdOf(c.env.DB, q('project')) : undefined,
        until: timeValue(q('until') || undefined, 'until') ?? undefined,
        days: Number(q('days')) || undefined,
        candidates: parseBoolFlag(q('candidates')),
      })
    );
  });
});
