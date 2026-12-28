import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { error, json, parseBodyStrict } from '#server/http.ts';
import { answerMemory, createMemory, idValue, listMemories, MemoryError, oneOf, projectIdOf, SCOPE_TYPES } from '#server/memory.ts';
import { parseBoolFlag } from '#server/projects.ts';

const STATUSES = ['all', 'proposed', 'approved', 'superseded', 'revoked'] as const;
const SYNC_STATES = ['local_only', 'pending', 'synced', 'stale', 'failed'] as const;

function parseNonNegInt(raw: string | undefined, fallback: number, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) throw new MemoryError(`${name} は ${min} 以上の整数で指定してください`);
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new MemoryError(`${name} は ${min} から ${max} の整数で指定してください`);
  }
  return n;
}

export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMemory(async () => {
    const q = (name: string) => c.req.query(name);
    const project = q('project');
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
        limit: parseNonNegInt(q('limit'), 50, 'limit', 1, 100),
        offset: parseNonNegInt(q('offset'), 0, 'offset', 0, 1_000_000),
      })
    );
  });
});

export const POST = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const body = await parseBodyStrict(c.req.raw);
  if (!body) return error('リクエスト本文の JSON が正しくありません', 400, 'INVALID_JSON');
  return answerMemory(async () => json(await createMemory(c.env, user, body), 201));
});
