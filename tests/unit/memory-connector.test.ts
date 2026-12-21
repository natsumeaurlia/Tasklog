import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createSession } from '../../server/auth.ts';
import { memorySpace, origin, type MemorySpace } from '../helpers/memory.ts';

const MEMORY_TOOLS = ['recall_memories', 'list_memories', 'get_memory', 'propose_memory'];
const BEFORE_MEMORIES =
  'tasks:read tasks:write content:read content:write diagrams:read diagrams:write items:delete events:subscribe offline_access';

const session = async (s: MemorySpace, handle: string) => ({
  Cookie: 'tasklog_session=' + (await createSession(s.env.DB, s.userId(handle))).token,
});

/** Connects a client the way an AI app does, with the choices `options` makes on the consent screen. */
async function authorize(s: MemorySpace, options: object) {
  const redirect_uri = 'https://claude.ai/api/mcp/auth_callback';
  const resource = origin + '/api/connector/mcp';
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    s.app.request(path, { method: 'POST', headers, body });
  const { client_id } = (await post('/api/connector/register', { redirect_uris: [redirect_uri], token_endpoint_auth_method: 'none' })).data;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({
    client_id,
    redirect_uri,
    resource,
    response_type: 'code',
    state: 's',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  const consent = { action: 'allow', userId: s.userId('sato'), projects: [1], ...options };
  const allowed = await post('/api/connector/grants?' + query, consent, await session(s, 'sato'));
  const code = new URL(allowed.data.redirect).searchParams.get('code')!;
  const token = await post(
    '/api/connector/token',
    new URLSearchParams({ client_id, resource, grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri })
  );
  return { scope: token.data.scope as string, ...s.client(token.data.access_token) };
}

const memoryTools = async (client: { tools: () => Promise<string[]> }) => (await client.tools()).filter((t) => MEMORY_TOOLS.includes(t));

describe('shared memory through AI connections', () => {
  it('gives a connection memory access only when the person opts in on the consent screen', async () => {
    const s = await memorySpace();
    const everything = await authorize(s, { write: true, events: true, content: true, contentWrite: true, delete: true });
    assert.ok(!everything.scope.includes('memory'));
    assert.deepEqual(await memoryTools(everything), []);
    assert.deepEqual(await memoryTools(await authorize(s, { memoryRead: true })), ['recall_memories', 'list_memories', 'get_memory']);
    assert.deepEqual(await memoryTools(await authorize(s, { memoryPropose: true })), ['propose_memory']);

    const existing = await s.connector('sato', BEFORE_MEMORIES, [1]);
    assert.deepEqual(await memoryTools(existing), []);
    await s.remember('sato', { scope_type: 'project', project: 'TASK', status: 'approved', title: '手順', body: '本文' });
    const refused = await existing.rpc('tools/call', { name: 'recall_memories', arguments: { q: '手順' } });
    assert.equal(refused.error.message, 'Unknown tool: recall_memories');
  });

  it('reads project-shared memories and its own bot memories, never personal, org or internal ones', async () => {
    const s = await memorySpace();
    s.brainOn({ aiSearch: true });
    const bot = await s.connector('sato', 'tasks:read memory:read', [1]);
    const other = await s.connector('sato', 'tasks:read memory:read', [1]);
    const shared = { scope_type: 'project', project: 'TASK', status: 'approved' };
    const visible = [
      await s.remember('sato', { ...shared, title: '共有', body: '手順の要点' }),
      await s.remember('sato', { ...shared, scope_type: 'bot', connector_grant_id: bot.id, title: '自分の bot', body: '手順の要点' }),
    ];
    const hidden = [
      await s.remember('sato', { status: 'approved', title: '個人', body: '手順の要点' }),
      await s.remember('admin', { scope_type: 'org', status: 'approved', title: '社内共通', body: '手順の要点' }),
      await s.remember('sato', { ...shared, is_internal: true, title: '社内限定', body: '手順の要点' }),
      await s.remember('sato', { ...shared, project: 'WEB', title: '別案件', body: '手順の要点' }),
      await s.remember('sato', { ...shared, scope_type: 'bot', connector_grant_id: other.id, title: '別の bot', body: '手順の要点' }),
      await s.remember('sato', { scope_type: 'project', project: 'TASK', title: '候補', body: '手順の要点' }),
    ];
    s.ai.hits = () => [...hidden, ...visible].map((m) => ({ key: s.row(m.id).index_key ?? `memories/x/m${m.id}.md` }));
    const ids = (result: { memories: { id: number }[] }) => new Set(result.memories.map((m) => m.id));
    const expected = new Set(visible.map((m) => m.id));

    const recalled = (await bot.tool('recall_memories', { q: '手順の要点', limit: 20 })).data;
    assert.deepEqual(ids(recalled), expected);
    assert.ok(recalled.memories.every((m: Record<string, unknown>) => !('index_key' in m) && !('sync_state' in m)));
    assert.deepEqual(
      new Set(s.searches.map((r) => r.ai_search_options.retrieval.filters.scope)),
      new Set([`bot-p1-g${bot.id}`, 'project-p1-shared'])
    );
    assert.deepEqual(ids((await bot.tool('list_memories', { status: 'all' })).data), expected);
    assert.deepEqual((await bot.tool('list_memories', { scope_type: 'personal' })).data.memories, []);
    const missing = await bot.tool('get_memory', { memory: 99999 });
    assert.deepEqual(missing, { error: true, data: 'エラー (404 NOT_FOUND): 共有メモリが見つかりません' });
    for (const m of hidden) assert.deepEqual(await bot.tool('get_memory', { memory: m.id }), missing);
    assert.equal((await bot.tool('get_memory', { memory: visible[0].id })).data.memory.title, '共有');
  });

  it('proposes candidates only, which a person approves in Tasklog', async () => {
    const s = await memorySpace();
    const bot = await s.connector('sato', 'tasks:read memory:read memory:propose', [1]);
    const tools = await bot.tools();
    for (const name of ['create_memory', 'update_memory', 'delete_memory', 'sync_memory']) assert.ok(!tools.includes(name), name);
    for (const extra of [
      { status: 'approved' },
      { authority: 'user_confirmed' },
      { is_internal: true },
      { scope_type: 'org' },
      { project: 'WEB' },
    ])
      assert.ok(
        (await bot.tool('propose_memory', { project: 'TASK', title: '提案', body: '本文', ...extra })).error,
        JSON.stringify(extra)
      );

    const { memory } = (
      await bot.tool('propose_memory', {
        project: 'TASK',
        kind: 'decision',
        title: '提案',
        body: '次回は先に検品する',
        source_issue: 'TASK-1',
      })
    ).data;
    assert.deepEqual([memory.status, memory.authority], ['proposed', 'candidate']);
    assert.deepEqual((await bot.tool('recall_memories', { q: '検品' })).data.memories, []);
    const call = await bot.rpc('tools/call', { name: 'update_memory', arguments: { memory: memory.id, action: 'approve' } });
    assert.equal(call.error.message, 'Unknown tool: update_memory');
    assert.equal(s.row(memory.id).status, 'proposed');

    const approved = (await s.ok('sato', 'PATCH', `/api/memories/${memory.id}`, { action: 'approve' })).memory;
    assert.deepEqual([approved.status, approved.authority, approved.source_issue_key], ['approved', 'candidate', 'TASK-1']);
    assert.deepEqual(s.titles((await bot.tool('recall_memories', { q: '検品' })).data), ['提案']);
  });

  it('withdraws the bot memories of a connection when a project is unshared or the connection is removed', async () => {
    const s = await memorySpace();
    const bot = await s.connector('sato', 'tasks:read memory:read memory:propose', [1, 2]);
    const [task, web] = await Promise.all(
      ['TASK', 'WEB'].map(async (project) => {
        const { memory } = (await bot.tool('propose_memory', { project, scope_type: 'bot', title: `${project} の要点`, body: '要点' }))
          .data;
        return (await s.ok('sato', 'PATCH', `/api/memories/${memory.id}`, { action: 'approve' })).memory;
      })
    );
    const taskKey = s.row(task.id).index_key;
    const webKey = s.row(web.id).index_key;
    assert.deepEqual(new Set(s.bucket.objects.keys()), new Set([taskKey, webKey]));
    const headers = await session(s, 'sato');

    const narrowed = await s.app.request(`/api/connector/grants/${bot.id}`, {
      method: 'PATCH',
      headers,
      body: { userId: s.userId('sato'), projects: [2] },
    });
    assert.equal(narrowed.status, 200);
    assert.deepEqual([s.row(task.id).status, s.row(task.id).index_key], ['revoked', null]);
    assert.deepEqual([...s.bucket.objects.keys()], [webKey]);
    assert.deepEqual(s.titles((await bot.tool('recall_memories', { q: '要点' })).data), ['WEB の要点']);

    const removed = await s.app.request(`/api/connector/grants/${bot.id}`, { method: 'DELETE', headers });
    assert.equal(removed.status, 200);
    assert.equal(s.row(web.id), undefined);
    assert.deepEqual([...s.bucket.objects.keys()], []);
    assert.deepEqual(s.rows('SELECT r2_key FROM pending_storage_deletes'), []);
  });
});
