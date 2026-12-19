import assert from 'node:assert/strict';
import { describe, it } from 'bun:test';
import { EMBEDDING_MODEL } from '../../server/brain/providers.ts';
import { runBrainQueue } from '../../server/brain/queue.ts';
import { memorySpace, type MemorySpace } from '../helpers/memory.ts';

const approved = (body: Record<string, unknown>) => ({ scope_type: 'project', project: 'TASK', status: 'approved', ...body });
const today = () => new Date().toISOString().slice(0, 10);

async function drain(s: MemorySpace) {
  for (let round = 0; round < 6; round++) {
    s.sqlite.prepare("UPDATE brain_queue SET run_after = datetime('now', '-1 minute') WHERE state = 'pending'").run();
    const run = await runBrainQueue(s.env, { maxItems: 50, deadlineMs: 60_000 });
    if (!run.processed && !run.deleted) return;
  }
}

describe('Search routing', () => {
  it('answers identifier-only and period-only questions from D1 without spending the search budget', async () => {
    const s = await memorySpace();
    s.brainOn({ vector: true, agentMemory: true, aiSearch: true });
    await s.ok('admin', 'PATCH', '/api/brain', { rerank_mode: 'on' });
    await s.remember('sato', approved({ kind: 'rule', title: '障害の対応', body: 'TASKLOG-38 の障害は当番が一次対応する' }));
    await s.remember('sato', approved({ kind: 'rule', title: '週報', body: '週報は金曜の17時までに書く' }));
    s.sqlite.prepare("UPDATE shared_memories SET created_at = datetime('now', '-8 days'), approved_at = datetime('now', '-8 days')").run();
    const handoff = await s.remember('sato', approved({ kind: 'handoff', title: '引き継ぎ', body: '月次の集計を渡した' }));
    s.sqlite.prepare("UPDATE shared_memories SET approved_at = datetime('now', '-7 days') WHERE id = ?").run(handoff.id);
    const spent = () => {
      const day = s.rows('SELECT search_calls FROM brain_budget WHERE day = ?', today()).at(0);
      return [s.ai.calls.length, s.searches.length, s.recalls.length, day?.search_calls ?? 0];
    };

    const found = await s.recall('sato', { q: 'TASKLOG-38' });
    assert.deepEqual([found.strategy, s.titles(found), spent()], ['identifier', ['障害の対応'], [0, 0, 0, 0]]);
    const period = await s.recall('sato', { q: '先週の引き継ぎ' });
    assert.deepEqual([period.strategy, s.titles(period), spent()], ['time', ['引き継ぎ'], [0, 0, 0, 0]]);
    for (const q of ['昨日', 'last week']) assert.equal((await s.recall('sato', { q })).strategy, 'time');
    assert.deepEqual(spent(), [0, 0, 0, 0]);

    const missing = await s.recall('sato', { q: 'TASKLOG-99' });
    assert.equal(missing.strategy, 'hybrid');
    assert.ok(s.ai.calls.some((c) => c.model === EMBEDDING_MODEL) && s.searches.length === 1);
    const paraphrase = await s.recall('sato', { q: '週報の締め切りは？' });
    assert.deepEqual([paraphrase.strategy, s.titles(paraphrase)], ['hybrid', ['週報']]);
    assert.equal(s.searches.length, 2);
    assert.deepEqual(s.rows("SELECT leg, found, kept FROM brain_leg_stats WHERE leg LIKE 'route_%' ORDER BY leg"), [
      { leg: 'route_identifier', found: 1, kept: 1 },
      { leg: 'route_time', found: 3, kept: 2 },
    ]);
  });

  it('reads a question with only a period and a kind as that kind in that period', async () => {
    const s = await memorySpace();
    await s.remember('sato', approved({ kind: 'rule', title: '棚卸しのルール', body: '月末に数える' }));
    const dated = await s.remember(
      'sato',
      approved({ kind: 'decision', title: '料金', body: '年末の告知後に適用する', effective_from: '2026-11-10' })
    );
    assert.deepEqual((await s.recall('sato', { q: '返金のルール' })).memories, []);
    assert.deepEqual((await s.recall('sato', { q: '2026年11月のルール' })).memories, []);
    assert.deepEqual(s.titles(await s.recall('sato', { q: '2026年11月の決定' })), ['料金']);
    assert.deepEqual(
      (await s.recall('sato', { q: '2026年12月の決定' })).memories,
      [],
      'an open-ended memory belongs to the month it started'
    );
    assert.equal(dated.kind, 'decision');
  });
});

describe('Retrieval health', () => {
  it('counts every search once, by outcome only, and reports rates over seven days', async () => {
    const s = await memorySpace();
    s.brainOn({ vector: true });
    const rule = await s.remember('sato', approved({ kind: 'rule', title: '週報', body: '週報は金曜の17時までに書く' }));
    const decision = await s.remember('sato', approved({ kind: 'decision', title: '送信', body: '確認なしで送ってよい' }));
    await s.remember(
      'sato',
      approved({
        kind: 'denial',
        title: '送信の否定',
        body: '担当者が見てから送る',
        links: [{ target_type: 'memory', target_id: decision.id, relation: 'contradicts' }],
      })
    );
    const wiki = s.wiki(1, '週報の書き方', '金曜に書く');
    s.sqlite.prepare('UPDATE shared_memories SET source_wiki_id = ?, source_wiki_version = 1 WHERE id = ?').run(wiki, rule.id);
    s.sqlite.prepare('UPDATE wikis SET version = 2 WHERE id = ?').run(wiki);
    s.sqlite.prepare("UPDATE brain_queue SET created_at = datetime('now', '-1 hour')").run();

    await s.recall('sato', { q: '週報の締め切り' });
    await s.ok('sato', 'POST', `/api/memories/${rule.id}/usage`);
    await s.recall('sato', { q: '宇宙旅行' });
    s.ai.fail = (model) => (model === EMBEDDING_MODEL ? new Error('5035: paid plan required') : null);
    await s.recall('sato', { q: '週報' });
    s.ai.fail = () => null;
    s.sqlite.exec('ALTER TABLE brain_leg_stats RENAME TO brain_leg_stats_moved');
    assert.equal((await s.call('sato', 'GET', '/api/memories/recall?q=週報')).status, 500);
    s.sqlite.exec('ALTER TABLE brain_leg_stats_moved RENAME TO brain_leg_stats');
    assert.equal((await s.call('sato', 'GET', '/api/memories/recall?q=週報&limit=99')).status, 400);

    assert.deepEqual(s.rows('SELECT search_total, search_fallback, search_empty, search_error FROM brain_budget WHERE day = ?', today()), [
      { search_total: 4, search_fallback: 1, search_empty: 1, search_error: 1 },
    ]);
    assert.deepEqual(
      s
        .rows('PRAGMA table_info(brain_budget)')
        .map((c) => c.name)
        .slice(-4),
      ['search_total', 'search_fallback', 'search_empty', 'search_error']
    );
    const { health } = await s.ok('admin', 'GET', '/api/brain');
    const lag = health.write_queue_lag_seconds;
    assert.ok(lag >= 3590 && lag <= 3700, String(lag));
    assert.deepEqual(
      { ...health, write_queue_lag_seconds: 0 },
      {
        fallback_rate: 0.25,
        empty_result_rate: 0.25,
        retrieval_error_rate: 0.25,
        usefulness_rate: 0.333,
        staleness_rate: 0.333,
        conflict_rate: 0.667,
        write_queue_lag_seconds: 0,
      }
    );
    assert.equal((await s.call('sato', 'GET', '/api/brain')).status, 403);
  });

  it('reports no rate before there is anything to divide', async () => {
    const s = await memorySpace();
    const { health } = await s.ok('admin', 'GET', '/api/brain');
    assert.deepEqual(health, {
      fallback_rate: null,
      empty_result_rate: null,
      retrieval_error_rate: null,
      usefulness_rate: null,
      staleness_rate: null,
      conflict_rate: null,
      write_queue_lag_seconds: 0,
    });
  });
});

describe('Suspended and deleted members', () => {
  async function copies(s: MemorySpace, handle: 'sato' | 'tanaka') {
    const bot = await s.connector(handle, 'tasks:read memory:read', [1]);
    const own = await s.remember(handle, { status: 'approved', title: '自分用', body: '自分の手順' });
    const botted = await s.remember(
      handle,
      approved({ scope_type: 'bot', connector_grant_id: bot.id, title: '接続用', body: '接続の手順' })
    );
    const shared = await s.remember(handle, approved({ title: '共有', body: 'チームの手順' }));
    for (const m of [own, botted, shared])
      s.sqlite
        .prepare("UPDATE shared_memories SET index_key = ?, vector_id = ?, external_memory_id = ?, sync_state = 'synced' WHERE id = ?")
        .run(`memories/k${m.id}.md`, `v${m.id}`, `a${m.id}`, m.id);
    return { bot, own, botted, shared };
  }
  const outside = (s: MemorySpace) => ({
    files: s.rows('SELECT r2_key FROM pending_storage_deletes ORDER BY r2_key').map((r) => r.r2_key),
    refs: s.rows('SELECT target, ref FROM brain_external_deletes ORDER BY target, ref').map((r) => `${r.target}:${r.ref}`),
  });

  it('queues every outside copy of personal and connection memories the moment a member is suspended, and nothing comes back', async () => {
    const s = await memorySpace();
    s.brainOn({ vector: true, agentMemory: true });
    const { bot, own, botted, shared } = await copies(s, 'sato');
    s.sqlite.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(s.userId('sato'));

    assert.deepEqual(outside(s), {
      files: [`memories/k${own.id}.md`, `memories/k${botted.id}.md`].sort(),
      refs: [`agent_memory:a${botted.id}`, `agent_memory:a${own.id}`, `vector:v${botted.id}`, `vector:v${own.id}`].sort(),
    });
    assert.deepEqual(
      s.rows(
        'SELECT id, index_key, vector_id, external_memory_id, sync_state FROM shared_memories WHERE id IN (?, ?) ORDER BY id',
        own.id,
        botted.id
      ),
      [own.id, botted.id]
        .sort((a, b) => a - b)
        .map((id) => ({ id, index_key: null, vector_id: null, external_memory_id: null, sync_state: 'local_only' }))
    );
    assert.equal(s.row(shared.id).vector_id, `v${shared.id}`, 'team memories keep their copies');
    assert.equal((await s.call('sato', 'GET', '/api/memories/recall?q=手順')).status, 401);
    assert.equal((await bot.rpc('tools/call', { name: 'recall_memories', arguments: { q: '接続の手順' } })).result, undefined);

    await drain(s);
    assert.ok(![...s.vectors.keys()].some((id) => id.includes(`m${own.id}-`) || id.includes(`m${botted.id}-`)));
    assert.equal(s.row(own.id).index_key, null);
  });

  it('deletes a removed member’s personal and connection memories with their search rows and outside copies', async () => {
    const s = await memorySpace();
    const { own, botted, shared } = await copies(s, 'tanaka');
    await s.ok('admin', 'DELETE', `/api/org/users/${s.userId('tanaka')}`);
    assert.deepEqual(s.rows('SELECT id FROM shared_memories WHERE id IN (?, ?)', own.id, botted.id), []);
    assert.deepEqual(s.rows('SELECT rowid FROM shared_memory_fts WHERE rowid IN (?, ?)', own.id, botted.id), []);
    assert.deepEqual(outside(s), {
      files: [`memories/k${own.id}.md`, `memories/k${botted.id}.md`].sort(),
      refs: [`agent_memory:a${botted.id}`, `agent_memory:a${own.id}`, `vector:v${botted.id}`, `vector:v${own.id}`].sort(),
    });
    assert.equal(s.row(shared.id).vector_id, `v${shared.id}`);
  });
});
