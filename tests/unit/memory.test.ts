import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { recallMemories, recallTerms } from '../../server/memory.ts';
import type { AuthUser } from '../../server/types.ts';
import { memorySpace } from '../helpers/memory.ts';
import { seededApiKey } from '../helpers/memory-db.ts';

const TASK = 'project-p1-shared';

async function seeded() {
  const space = await memorySpace();
  const current = await space.remember('sato', {
    scope_type: 'project',
    project: 'TASK',
    status: 'approved',
    title: '集計日',
    body: '月末集計',
  });
  const other = await space.remember('admin', {
    scope_type: 'project',
    project: 'MKT',
    status: 'approved',
    title: '他案件の集計',
    body: '毎週集計',
  });
  const draft = await space.remember('sato', { scope_type: 'project', project: 'TASK', title: '未承認', body: '未承認の集計' });
  const expired = await space.remember('sato', {
    scope_type: 'project',
    project: 'TASK',
    status: 'approved',
    title: '期限切れ',
    body: '期限切れの集計',
    effective_from: '2020-01-01',
    expires_at: '2020-02-01',
  });
  const keyOf = (id: number) => `memories/${space.row(id).scope_key}/m${id}-v${space.row(id).version}-g1.md`;
  return { ...space, current, other, draft, expired, keyOf };
}

describe('shared memory recall', () => {
  it('reads Japanese text from D1 alone and leaves out drafts, expired rows and other audiences', async () => {
    const s = await seeded();
    Object.assign(s.env, { AI_SEARCH: undefined, AGENT_MEMORY: undefined });
    const result = await s.recall('sato', { q: '集計' });
    assert.deepEqual(s.titles(result), ['集計日']);
    assert.equal(result.memories[0].body, '月末集計');
    assert.deepEqual(result.degraded, { ai_search: false, agent_memory: false, vector: false, privacy_hold: false, rerank: false });
  });

  it('filters AI Search by scope before retrieval and returns canonical D1 text in hit order', async () => {
    const s = await seeded();
    s.brainOn({ aiSearch: true });
    const second = await s.remember('sato', {
      scope_type: 'project',
      project: 'TASK',
      status: 'approved',
      title: '締め日',
      body: '翌月5日',
    });
    s.ai.hits = () => [
      { key: s.keyOf(second.id) },
      { key: s.keyOf(s.other.id) },
      { key: `memories/${TASK}/m${s.draft.id}-v1-g1.md` },
      { key: s.keyOf(s.expired.id) },
      { key: s.keyOf(s.current.id) },
    ];
    const result = await s.recall('sato', { q: '締めの日はいつ？' });
    assert.deepEqual(s.titles(result), ['締め日', '集計日']);
    assert.ok(result.memories.every((m: { body: string }) => !m.body.includes('検索側')));
    const [request] = s.searches;
    assert.deepEqual(request.ai_search_options, {
      retrieval: {
        retrieval_type: 'hybrid',
        max_num_results: 10,
        match_threshold: 0.4,
        return_on_failure: false,
        filters: { scope: TASK },
      },
      reranking: { enabled: false },
    });
  });

  it('takes only candidate session ids from Agent Memory and counts a memory found twice once', async () => {
    const s = await seeded();
    s.brainOn({ agentMemory: true });
    s.sqlite.prepare("UPDATE shared_memories SET external_memory_id = 'am-1' WHERE id = ?").run(s.current.id);
    s.sqlite.prepare("UPDATE shared_memories SET external_memory_id = 'am-2' WHERE id = ?").run(s.draft.id);
    s.ai.candidates = () => ({
      count: 3,
      answer: '未検証の回答',
      candidates: [{ id: 'x1', summary: '未検証', sessionId: 'am-1', score: 0.9 }, { id: 'x2', sessionId: 'am-2' }, { id: 7 }],
    });
    s.ai.hits = () => [{ key: s.keyOf(s.current.id) }];
    const result = await s.recall('sato', { q: '支払いの段取り' });
    assert.deepEqual(s.titles(result), ['集計日']);
    assert.ok(!JSON.stringify(result).includes('未検証'));
  });

  it('calls no external service for a caller who can read no scope, and keeps long questions out of Agent Memory', async () => {
    const s = await seeded();
    s.brainOn({ agentMemory: true });
    const before = s.searches.length;
    assert.deepEqual(s.titles(await s.recall('suzuki', { q: '集計', project: 'MKT' })), []);
    const link: AuthUser = {
      id: 3,
      user_id: 'suzuki',
      email: '',
      name: '',
      role: 'member',
      avatar_color: '',
      avatar_url: '',
      created_at: '',
      link: { id: 1, project_id: 1, project_key: 'TASK' },
    };
    await assert.rejects(recallMemories(s.env, link, { query: '集計' }), /共有リンク/);
    assert.equal(s.searches.length, before);
    assert.equal(s.recalls.length, 0);
    await s.recall('sato', { q: 'あ'.repeat(342) });
    assert.equal(s.recalls.length, 0);
    await s.recall('sato', { q: '集計' });
    assert.deepEqual(s.recalls, [{ scope: TASK, query: '集計' }]);
  });

  it('ignores the index key and recalled id of an edited version and reads the new one from D1', async () => {
    const s = await seeded();
    const oldKey = s.keyOf(s.current.id);
    s.sqlite.prepare("UPDATE shared_memories SET external_memory_id = 'am-old' WHERE id = ?").run(s.current.id);
    const edited = (await s.ok('sato', 'PATCH', `/api/memories/${s.current.id}`, { body: '翌月初', expected_version: 1 })).memory;
    assert.equal(edited.version, 2);
    assert.equal(s.row(s.current.id).external_memory_id, null);
    s.ai.hits = () => [{ key: oldKey }];
    s.ai.candidates = () => ({ candidates: [{ id: 'x', sessionId: 'am-old' }] });
    assert.deepEqual(s.titles(await s.recall('sato', { q: '支払い' })), []);
    const fresh = await s.recall('sato', { q: '翌月' });
    assert.equal(fresh.memories[0].body, '翌月初');
    assert.equal(fresh.memories[0].version, 2);
  });

  it('drops a hit when access is withdrawn while AI Search is answering', async () => {
    const s = await seeded();
    s.brainOn({ aiSearch: true });
    s.ai.hits = () => {
      s.sqlite.prepare('DELETE FROM project_members WHERE project_id = 1 AND user_id = ?').run(s.userId('suzuki'));
      return [{ key: s.keyOf(s.current.id) }];
    };
    const result = await s.recall('suzuki', { q: '集計' });
    assert.deepEqual(s.titles(result), []);
    assert.equal(s.searches.length, 1);
  });

  it('falls back to D1 full-text search when AI Search and Agent Memory fail', async () => {
    const s = await seeded();
    s.brainOn({ agentMemory: true, aiSearch: true });
    s.ai.hits = () => {
      throw new Error('upstream 500');
    };
    s.ai.candidates = () => {
      throw new Error('not allowed');
    };
    const result = await s.recall('sato', { q: '今の集計日は？' });
    assert.deepEqual(s.titles(result), ['集計日']);
    assert.deepEqual(result.degraded, { ai_search: true, agent_memory: true, vector: false, privacy_hold: false, rerank: false });
  });

  it('searches D1 by the content words of a question, leaving out grammar', () => {
    assert.deepEqual(recallTerms('今の集計日は？'), ['集計', '計日']);
    assert.deepEqual(recallTerms('自動送信してよい？'), ['自動', '動送', '送信']);
    assert.deepEqual(recallTerms('おすすめは？'), ['おす', 'すす', 'すめ']);
    assert.deepEqual(recallTerms('メモリの上限は？'), ['めも', 'もり', '上限']);
    assert.deepEqual(recallTerms('の'), []);
    assert.deepEqual(recallTerms('税'), ['税*']);
  });
});

describe('shared memory storage sync', () => {
  it('writes the approved version under its key, replaces it on edit and removes it on revoke', async () => {
    const s = await memorySpace();
    const m = await s.remember('sato', { scope_type: 'project', project: 'TASK', status: 'approved', title: '手順', body: 'v1 の本文' });
    const v1 = `memories/${TASK}/m${m.id}-v1-g1.md`;
    assert.equal(s.row(m.id).index_key, v1);
    assert.equal(s.row(m.id).sync_state, 'synced');
    assert.deepEqual(s.metadata.get(v1), { scope: TASK, memory_id: String(m.id), version: '1', project_key: 'TASK' });
    assert.match(new TextDecoder().decode(s.bucket.objects.get(v1)), /^---\nscope: "project-p1-shared"\nmemory_id: \d+\nversion: 1\n/);

    await s.ok('sato', 'PATCH', `/api/memories/${m.id}`, { body: 'v2 の本文' });
    const v2 = `memories/${TASK}/m${m.id}-v2-g1.md`;
    assert.deepEqual([...s.bucket.objects.keys()], [v2]);

    await s.ok('sato', 'PATCH', `/api/memories/${m.id}`, { action: 'revoke' });
    assert.deepEqual([...s.bucket.objects.keys()], []);
    assert.equal(s.row(m.id).index_key, null);
  });

  it('queues a key whose deletion failed and keeps everything local when sync is off', async () => {
    const s = await memorySpace();
    const m = await s.remember('sato', { scope_type: 'project', project: 'TASK', status: 'approved', title: '手順', body: '本文' });
    Object.assign(s.bucket, {
      async delete() {
        throw new Error('R2 unavailable');
      },
    });
    await s.ok('sato', 'PATCH', `/api/memories/${m.id}`, { action: 'revoke' });
    assert.deepEqual(s.rows('SELECT r2_key FROM pending_storage_deletes'), [{ r2_key: `memories/${TASK}/m${m.id}-v1-g1.md` }]);

    await s.ok('admin', 'PATCH', '/api/org', { memory_r2_sync_enabled: false });
    const local = await s.remember('sato', { scope_type: 'project', project: 'TASK', status: 'approved', title: '手順2', body: '本文' });
    assert.equal(s.row(local.id).sync_state, 'local_only');
    assert.equal(s.row(local.id).index_key, null);
  });

  it('queues the object of a memory removed by a cascade', async () => {
    const s = await memorySpace();
    const m = await s.remember('admin', { scope_type: 'project', project: 'MKT', status: 'approved', title: '手順', body: '本文' });
    s.sqlite.prepare('DELETE FROM projects WHERE id = 3').run();
    assert.deepEqual(s.rows('SELECT r2_key FROM pending_storage_deletes'), [{ r2_key: `memories/project-p3-shared/m${m.id}-v1-g1.md` }]);
    assert.deepEqual(s.rows('SELECT rowid FROM shared_memory_fts WHERE rowid = ?', m.id), []);
  });
});

describe('shared memory lifecycle', () => {
  it('moves memories citing a page that turns internal out of every shared index', async () => {
    const s = await memorySpace();
    const page = s.wiki(1, '会議メモ', '結論は保留');
    const shared = await s.remember('sato', {
      scope_type: 'project',
      project: 'TASK',
      status: 'approved',
      title: '会議の結論',
      body: '保留',
      source_wiki_id: page,
    });
    const grant = await s.connector('sato', 'tasks:read memory:read', [1]);
    s.sqlite
      .prepare(
        "INSERT INTO shared_memories (scope_type, scope_key, project_id, connector_grant_id, status, title, body, source_wiki_id, index_key) VALUES ('bot', ?, 1, ?, 'approved', 'bot の要約', '保留', ?, 'memories/bot/x.md')"
      )
      .run(`bot-p1-g${grant.id}`, grant.id, page);
    const res = await s.ok('sato', 'PATCH', `/api/projects/TASK/wikis/${page}`, { is_internal: true });
    assert.equal(res.wiki.is_internal, 1);
    const moved = s.row(shared.id);
    assert.deepEqual([moved.scope_key, moved.is_internal, moved.scope_generation], ['project-p1-internal', 1, 2]);
    assert.deepEqual([...s.bucket.objects.keys()], [`memories/project-p1-internal/m${shared.id}-v1-g2.md`]);
    assert.equal(
      (s.sqlite.prepare("SELECT status FROM shared_memories WHERE scope_type = 'bot'").get() as { status: string }).status,
      'revoked'
    );
    assert.deepEqual(s.rows("SELECT r2_key FROM pending_storage_deletes WHERE r2_key = 'memories/bot/x.md'"), []);
    s.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE project_id = 1 AND user_id = ?").run(s.userId('suzuki'));
    assert.deepEqual(s.titles(await s.recall('suzuki', { q: '会議' })), []);
    assert.deepEqual(s.titles(await s.recall('sato', { q: '会議' })), ['会議の結論']);
    assert.equal((await grant.tool('recall_memories', { q: '会議' })).data.memories.length, 0);
  });

  it('shows earlier versions only to readers who could see them when they were saved', async () => {
    const s = await memorySpace();
    s.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE project_id = 1 AND user_id = ?").run(s.userId('suzuki'));
    const bot = await s.connector('sato', 'tasks:read memory:read memory:propose', [1]);
    const m = await s.remember('sato', {
      scope_type: 'project',
      project: 'TASK',
      status: 'approved',
      is_internal: true,
      title: '値上げ',
      body: '社内だけの経緯',
    });
    await s.ok('sato', 'PATCH', `/api/memories/${m.id}`, { is_internal: false, body: '来月から値上げする' });
    const bodies = (result: { revisions: { body: string }[] }) => result.revisions.map((r) => r.body);
    assert.deepEqual(bodies(await s.ok('sato', 'GET', `/api/memories/${m.id}`)), ['来月から値上げする', '社内だけの経緯']);
    assert.deepEqual(bodies(await s.ok('suzuki', 'GET', `/api/memories/${m.id}`)), ['来月から値上げする']);
    assert.deepEqual(bodies((await bot.tool('get_memory', { memory: m.id })).data), ['来月から値上げする']);
    for (const result of [
      await s.recall('suzuki', { q: '値上げ', include_history: 'true' }),
      (await bot.tool('recall_memories', { q: '値上げ', include_history: true })).data,
    ])
      assert.deepEqual(s.titles(result), ['値上げ']);

    const { data } = await bot.tool('propose_memory', { project: 'TASK', title: '手順', body: '下書きの文面' });
    await s.ok('sato', 'PATCH', `/api/memories/${data.memory.id}`, { body: '確定した文面' });
    await s.ok('sato', 'PATCH', `/api/memories/${data.memory.id}`, { action: 'approve' });
    assert.deepEqual(bodies((await bot.tool('get_memory', { memory: data.memory.id })).data), ['確定した文面']);
  });

  it('refuses a stale edit and reports the current memory', async () => {
    const s = await memorySpace();
    const m = await s.remember('sato', { scope_type: 'project', project: 'TASK', title: '候補', body: '本文' });
    await s.ok('tanaka', 'PATCH', `/api/memories/${m.id}`, { body: '先に保存', expected_version: 1 });
    const stale = await s.call('sato', 'PATCH', `/api/memories/${m.id}`, { body: '後から保存', expected_version: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.current.memory.body, '先に保存');
  });

  it('lets only managers approve: guests propose, connections cannot approve, and other users see nothing', async () => {
    const s = await memorySpace();
    s.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE project_id = 1 AND user_id = ?").run(s.userId('suzuki'));
    const proposed = await s.remember('suzuki', { scope_type: 'project', project: 'TASK', title: 'ゲストの提案', body: '本文' });
    assert.equal(proposed.status, 'proposed');
    assert.equal((await s.call('suzuki', 'PATCH', `/api/memories/${proposed.id}`, { action: 'approve' })).status, 403);
    assert.equal(
      (
        await s.call('suzuki', 'POST', '/api/memories', {
          scope_type: 'project',
          project: 'TASK',
          is_internal: true,
          title: 't',
          body: 'b',
        })
      ).status,
      403
    );
    assert.equal((await s.ok('sato', 'PATCH', `/api/memories/${proposed.id}`, { action: 'approve' })).memory.status, 'approved');
    const org = await s.remember('admin', { scope_type: 'org', status: 'approved', title: '社内共通', body: '全社の決まり' });
    s.sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = 'suzuki'").run();
    assert.equal((await s.call('suzuki', 'POST', '/api/memories', { scope_type: 'org', title: 't', body: 'b' })).status, 403);
    assert.equal((await s.call('suzuki', 'GET', `/api/memories/${org.id}`)).status, 404);
    assert.equal((await s.ok('sato', 'GET', `/api/memories/${org.id}`)).memory.title, '社内共通');
    const personal = await s.remember('sato', { title: '自分用', body: 'メモ' });
    assert.equal((await s.call('admin', 'GET', `/api/memories/${personal.id}`)).status, 404);
    assert.equal((await s.call('admin', 'GET', '/api/memories/99999')).status, 404);
  });

  it('enforces consent gates, redacts chat memories, validates inputs strictly, and withdraws promotions on revoke', async () => {
    const s = await memorySpace();
    const pub = await s.remember('sato', {
      scope_type: 'project',
      project: 'TASK',
      status: 'approved',
      title: '経理手順',
      body: '窓口に連絡する',
    });
    // Before consent: recall stays on D1 only (no AI Search call) and chat does not send shared memories.
    s.sqlite.prepare('UPDATE org_settings SET memory_ai_search_enabled = 1 WHERE id = 1').run();
    await s.recall('sato', { q: '経理手順' });
    assert.equal(s.searches.length, 0);
    const preChat = await s.ok('sato', 'POST', '/api/ai/chat', { projectKey: 'TASK', message: '経理手順は？' });
    assert.equal(preChat.context.memories, 0);

    // After consent: held memories are skipped and private terms are redacted before chat LLM prompt injection.
    s.brainOn({ aiSearch: true });
    s.sqlite.prepare("UPDATE org_settings SET brain_private_terms = '特別顧客' WHERE id = 1").run();
    await s.remember('sato', {
      scope_type: 'project',
      project: 'TASK',
      status: 'approved',
      title: '経理手順の補足',
      body: '特別顧客の請求は月末締め',
    });
    s.sqlite
      .prepare(
        "INSERT INTO shared_memories (scope_type, scope_key, project_id, status, privacy_state, title, body, created_by) VALUES ('project', 'project-p1-shared', 1, 'approved', 'held', '経理手順の保留', 'マイナンバー情報', ?)"
      )
      .run(s.userId('sato'));
    s.sqlite
      .prepare(
        "INSERT INTO shared_memory_fts (rowid, title_tokens, body_tokens) SELECT id, '経理 手順 保留', 'マイナンバー' FROM shared_memories WHERE title = '経理手順の保留'"
      )
      .run();
    const postChat = await s.ok('sato', 'POST', '/api/ai/chat', { projectKey: 'TASK', message: '経理手順は？' });
    assert.ok(postChat.context.memories >= 1);
    const lastPrompt = s.ai.prompts.at(-1)!;
    assert.ok(!lastPrompt.includes('特別顧客'));
    assert.ok(!lastPrompt.includes('マイナンバー'));

    // Malformed JSON and invalid numeric query params return 400.
    const badJson = await s.app.request(`/api/memories/${pub.id}`, {
      method: 'PATCH',
      headers: { 'X-API-Key': seededApiKey(s.sqlite, 'sato'), 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await s.call('sato', 'GET', '/api/memories?limit=1.5')).status, 400);
    assert.equal((await s.call('sato', 'GET', '/api/memories?offset=Infinity')).status, 400);
    assert.equal((await s.call('sato', 'GET', '/api/memories/recall?q=経理&limit=1.5')).status, 400);
    assert.equal((await s.call('sato', 'GET', '/api/memories/recall?q=経理&match_threshold=NaN')).status, 400);

    // Org proposed candidate is visible to creator and admin, hidden from unrelated members; revoking source withdraws promotion.
    const promoted = (await s.ok('sato', 'POST', `/api/memories/${pub.id}/promote`, {}, 201)).memory;
    assert.equal(promoted.status, 'proposed');
    assert.equal((await s.call('suzuki', 'GET', `/api/memories/${promoted.id}`)).status, 404);
    assert.equal((await s.call('sato', 'POST', `/api/memories/${pub.id}/promote`)).status, 409);
    await s.ok('admin', 'PATCH', `/api/memories/${promoted.id}`, { action: 'approve' });
    assert.equal(s.row(promoted.id).status, 'approved');
    await s.ok('sato', 'PATCH', `/api/memories/${pub.id}`, { action: 'revoke' });
    assert.equal(s.row(promoted.id).status, 'proposed');
    assert.equal((await s.call('suzuki', 'GET', `/api/memories/${promoted.id}`)).status, 404);

    // Internal wiki cannot back an org memory; failed wiki 409 conflict leaves citing memory untouched.
    const internalWiki = s.wiki(1, '内部議事録', '本文', 1);
    assert.equal(
      (await s.call('admin', 'POST', '/api/memories', { scope_type: 'org', title: '全社', body: '本文', source_wiki_id: internalWiki }))
        .status,
      400
    );
    const pubWiki = s.wiki(1, '手順ページ', '初版', 0);
    const linked = await s.remember('sato', {
      scope_type: 'project',
      project: 'TASK',
      status: 'approved',
      title: '手順メモ',
      body: '手順の要約',
      source_wiki_id: pubWiki,
    });
    const conflictRes = await s.call('sato', 'PATCH', `/api/projects/TASK/wikis/${pubWiki}`, {
      is_internal: true,
      expected_version: 99,
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(s.row(linked.id).is_internal, 0);
  });
});
