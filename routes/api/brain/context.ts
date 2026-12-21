import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { projectContext } from '#server/brain/context.ts';
import { json } from '#server/http.ts';
import { answerMemory, MemoryError, projectIdOf } from '#server/memory.ts';
import { parseBoolFlag } from '#server/projects.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    const project = c.req.query('project');
    if (!project) throw new MemoryError('project にプロジェクトキーまたはIDを指定してください');
    const max = c.req.query('max_tokens');
    if (max !== undefined && max !== '' && !/^\d{1,5}$/.test(max))
      throw new MemoryError('max_tokens は 200 から 8000 の整数で指定してください');
    return json(
      await projectContext(c.env, user, {
        projectId: await projectIdOf(c.env.DB, project),
        topic: c.req.query('topic')?.trim().slice(0, 200) || undefined,
        maxTokens: max ? Number(max) : undefined,
        skills: c.req.query('skills') === undefined || parseBoolFlag(c.req.query('skills')),
      })
    );
  });
});
