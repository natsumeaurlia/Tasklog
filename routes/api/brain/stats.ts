import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { brainStats } from '#server/brain/graph.ts';
import { json } from '#server/http.ts';
import { answerMemory, projectIdOf } from '#server/memory.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    const project = c.req.query('project');
    return json(
      await brainStats(c.env.DB, user, {
        projectId: project ? await projectIdOf(c.env.DB, project) : undefined,
        days: Number(c.req.query('days')) || undefined,
      })
    );
  });
});
