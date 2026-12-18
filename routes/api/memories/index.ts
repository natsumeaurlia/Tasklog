import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { json, parseBody } from '#server/http.ts';
import { answerMemory, createMemory, idValue, listMemories, oneOf, projectIdOf, SCOPE_TYPES } from '#server/memory.ts';
import { parseBoolFlag } from '#server/projects.ts';

const STATUSES = ['all', 'proposed', 'approved', 'superseded', 'revoked'] as const;
const SYNC_STATES = ['local_only', 'pending', 'synced', 'stale', 'failed'] as const;

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    const q = (name: string) => c.req.query(name);
    const project = q('project');
    const limit = Number(q('limit') ?? 50);
    return json(
      await listMemories(c.env.DB, user, {
        projectId: project ? await projectIdOf(c.env.DB, project) : undefined,
        scopeType: oneOf(q('scope_type'), SCOPE_TYPES, 'scope_type'),
        status: oneOf(q('status'), STATUSES, 'status'),
        sourceIssueId: idValue(q('source_issue_id'), 'source_issue_id'),
        sourceWikiId: idValue(q('source_wiki_id'), 'source_wiki_id'),
        syncState: oneOf(q('sync_state'), SYNC_STATES, 'sync_state'),
        q: q('q')?.trim().slice(0, 200) || undefined,
        includeExpired: parseBoolFlag(q('include_expired')),
        limit: Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 50,
        offset: Math.max(0, Math.trunc(Number(q('offset') ?? 0)) || 0),
      })
    );
  });
});

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => json(await createMemory(c.env, user, await parseBody(c.req.raw)), 201));
});
