import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { createSkill, listSkills } from '#server/brain/skills.ts';
import { error, json, parseBodyStrict } from '#server/http.ts';
import { answerMemory, projectIdOf } from '#server/memory.ts';
import { parseBoolFlag } from '#server/projects.ts';

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    const project = c.req.query('project');
    return json(
      await listSkills(c.env, user, {
        projectId: project ? await projectIdOf(c.env.DB, project) : undefined,
        q: c.req.query('q')?.trim().slice(0, 200) || undefined,
        includeDrafts: parseBoolFlag(c.req.query('include_drafts')),
      })
    );
  });
});

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBodyStrict(c.req.raw);
  if (!body) return error('リクエストボディの JSON が正しくありません', 400);
  return answerMemory(async () => json(await createSkill(c.env, user, body), 201));
});
