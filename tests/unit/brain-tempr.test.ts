import assert from 'node:assert/strict';
import { describe, it } from 'bun:test';
import { redactText } from '../../spec/redact.ts';
import { runNightlyConsolidation } from '../../server/brain/consolidation.ts';
import { extractEntities } from '../../server/brain/entities.ts';
import { RERANK_MODEL } from '../../server/brain/providers.ts';
import { runBrainQueue } from '../../server/brain/queue.ts';
import {
  classifyQueryIntent,
  contentUnits,
  enoughShare,
  floorBoundedTimeDecay,
  lookupShaped,
  mmrSelect,
  vectorClarity,
  weightedRrfFuse,
} from '../../server/brain/ranking.ts';
import { recallTerms, seedSlots } from '../../server/brain/recall.ts';
import { blendRerankerScores, excerpt, percentilesFromScores, shouldRerank } from '../../server/brain/rerank.ts';
import { parseTimeIntent } from '../../server/brain/time-intent.ts';
import { memorySpace, type MemorySpace } from '../helpers/memory.ts';

const approved = (project: string, body: Record<string, unknown>) => ({ scope_type: 'project', project, status: 'approved', ...body });
const ids = (result: { memories: { id: number }[] }) => result.memories.map((m) => m.id);

async function drain(s: MemorySpace) {
  for (let round = 0; round < 6; round++) {
    s.sqlite.prepare("UPDATE brain_queue SET run_after = datetime('now', '-1 minute') WHERE state = 'pending'").run();
    const run = await runBrainQueue(s.env, { maxItems: 50, deadlineMs: 60_000 });
    if (!run.processed && !run.deleted) return;
  }
}

describe('TEMPR ranking parts', () => {
  it('fuses legs by weighted reciprocal rank with k = 10, counting an id once per leg', () => {
    const fused = weightedRrfFuse([
      { name: 'exact', weight: 1, ids: [1, 2, 2, 3] },
      { name: 'loose', weight: 0.5, ids: [3, 1] },
    ]);
    assert.deepEqual(
      fused.map((f) => [f.id, f.legs]),
      [
        [1, ['exact', 'loose']],
        [3, ['exact', 'loose']],
        [2, ['exact']],
      ]
    );
    assert.equal(fused[0].score, 1 / 11 + 0.5 / 12);
    assert.equal(fused[1].score, 1 / 13 + 0.5 / 11);
  });

  it('ages a memory toward the floor of its kind, never below it, and never ages rules or denials', () => {
    const now = Date.parse('2026-12-20T00:00:00Z');
    assert.equal(floorBoundedTimeDecay('rule', '2020-01-01 00:00:00', now, false, 'direct'), 1);
    assert.equal(floorBoundedTimeDecay('denial', '2020-01-01 00:00:00', now, false, 'direct'), 1);
    assert.ok(Math.abs(floorBoundedTimeDecay('handoff', '2026-11-20 00:00:00', now, false, 'direct') - 0.85) < 1e-9);
    assert.ok(Math.abs(floorBoundedTimeDecay('decision', '2025-12-20 00:00:00', now, false, 'direct') - 0.95) < 1e-9);
    assert.ok(
      Math.abs(floorBoundedTimeDecay('observation', '2025-12-20 00:00:00', now, false, 'direct') - (0.8 + 0.2 * 0.5 ** (365 / 90))) < 1e-9
    );
    assert.ok(floorBoundedTimeDecay('handoff', '2010-01-01 00:00:00', now, false, 'direct') >= 0.7);
    assert.equal(floorBoundedTimeDecay('rule', '2026-12-20 00:00:00', now, true, 'direct'), 0.9);
    assert.equal(floorBoundedTimeDecay('rule', '2026-12-20 00:00:00', now, true, 'current'), 0.85);
  });

  it('reads the intent of Japanese and English questions', () => {
    assert.deepEqual(
      ['なぜ月末に変えた？', '集計日の経緯', '今の集計日は？', '集計日', 'Why did we switch?', 'what is the latest policy'].map(
        classifyQueryIntent
      ),
      ['causal', 'chronology', 'current', 'direct', 'causal', 'current']
    );
  });

  it('tells identifiers from prose', () => {
    assert.deepEqual(['TASKLOG-38', 'v1.2', 'config.yaml', '#149', 'snake_case', '2026-12-19'].map(lookupShaped), [
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    assert.deepEqual(['hello', 'e.g.', '1.2', 'well-known', '集計日'].map(lookupShaped), [false, false, false, false, false]);
  });

  it('reads Japanese and English dates in Asia/Tokyo and keeps everything else in the question', () => {
    const now = Date.parse('2026-12-20T03:00:00Z');
    const last = parseTimeIntent('先月の決定', now);
    assert.deepEqual([last.from, last.to, last.cleanedQuery], ['2026-10-31 15:00:00', '2026-11-30 15:00:00', 'の決定']);
    const since = parseTimeIntent('decisions since March 2026', now);
    assert.deepEqual([since.from, since.to, since.cleanedQuery], ['2026-02-28 15:00:00', null, 'decisions']);
    assert.equal(parseTimeIntent('rules as of March 15, 2026', now).asOf, '2026-03-15 14:59:59');
    assert.equal(parseTimeIntent('2026年4月以前のルール', now).to, '2026-04-30 15:00:00');
    const ago = parseTimeIntent('3日前の障害', now);
    assert.deepEqual([ago.from, ago.to], ['2026-12-16 15:00:00', '2026-12-17 15:00:00']);
    const release = parseTimeIntent('v3.2 時点の手順', now);
    assert.deepEqual([release.release, release.cleanedQuery], [{ tag: 'v3.2', edge: 'at' }, 'の手順']);
    assert.equal(parseTimeIntent('集計日の経緯', now).history, true);
    for (const q of ['春の施策の結果は？', '月末の締めはいつ？', '今の集計日は？', '毎週月曜に集計する', '2026年度の予算', '1.2秒'])
      assert.equal(parseTimeIntent(q, now).cleanedQuery, q);
  });

  it('sends a dated question without holding the date as a personal number', () => {
    const dated = parseTimeIntent('20261201 の障害', Date.parse('2026-12-20T03:00:00Z'));
    assert.equal(dated.from, '2026-11-30 15:00:00');
    assert.equal(redactText('20261201 の障害').state, 'held');
    assert.equal(redactText(dated.cleanedQuery).state, 'clean');
  });

  it('reranks only when asked, never an identifier, and only among the places the model saw', () => {
    assert.equal(shouldRerank('off', [3, 2, 1], []), false);
    assert.equal(shouldRerank('on', [3, 2], []), false);
    assert.equal(shouldRerank('on', [3, 1, 0.5], ['TASKLOG-38']), false);
    assert.equal(shouldRerank('on', [3, 1, 0.5], []), true);
    assert.equal(shouldRerank('auto', [1, 0.9, 0.1], []), true);
    assert.equal(shouldRerank('auto', [1, 0.5, 0.1], []), false);
    assert.deepEqual(percentilesFromScores([0.1, 0.9, 0.5]), [0, 1, 0.5]);
    assert.deepEqual(percentilesFromScores([2, 2, 2]), [0.5, 0.5, 0.5]);
    const blended = blendRerankerScores(
      [
        { id: 1, score: 3 },
        { id: 2, score: 2 },
        { id: 3, score: 1 },
        { id: 4, score: 0.5 },
      ],
      new Map([
        [1, 0],
        [2, 0.5],
        [3, 1],
      ])
    );
    assert.deepEqual(
      blended.map((b) => [b.id, b.score]),
      [
        [2, 3],
        [1, 2],
        [3, 1],
        [4, 0.5],
      ]
    );
  });

  it('shows the reranker the passage holding the most different query words, or the start when none appears', () => {
    const text = `alpha ${'x'.repeat(800)} beta gamma ${'y'.repeat(800)}`;
    const shown = excerpt(text, ['alpha', 'beta', 'gamma']);
    assert.equal(shown.length, 600);
    assert.ok(shown.includes('beta gamma') && !shown.includes('alpha'));
    assert.equal(excerpt(text, ['delta']), text.slice(0, 600));
    assert.equal(excerpt('short alpha', ['alpha']), 'short alpha');
  });

  it('reads a question by its content words, keeping a word whole when its ending would leave a fragment', () => {
    assert.deepEqual(recallTerms('What are we using Redis for?'), ['using', 'redis']);
    assert.deepEqual(recallTerms('What is R?'), ['what', 'is'], 'a question of function words only keeps them');
    assert.deepEqual(contentUnits('Are they doing it?'), ['doing']);
    assert.deepEqual([4, 9, 16].map(enoughShare), [0.5, 1 / 3, 0.25]);
  });

  it('measures how far the best vector score stands out, whatever the scale of the scores', () => {
    const scores = [0.9, 0.8, 0.81, 0.82, 0.79];
    assert.ok(Math.abs(vectorClarity(scores) - 9) < 1e-9);
    assert.ok(Math.abs(vectorClarity(scores.map((v) => 3 * v + 1)) - 9) < 1e-9);
    assert.equal(vectorClarity([0.5, 0.5, 0.5]), Infinity);
  });

  it('diversifies by MMR and always keeps a pinned denial', () => {
    const c = (id: number, score: number, units: string[], fingerprint = '') => ({ id, score, units: new Set(units), fingerprint });
    const picked = mmrSelect([c(1, 1, ['a', 'b']), c(2, 0.99, ['a', 'b']), c(3, 0.6, ['x']), c(4, 0.01, ['z'])], 0.7, 2, new Set([4]));
    assert.deepEqual(
      picked.map((p) => p.id),
      [1, 3, 4]
    );
    // The second memory of the same section scores higher, yet the one from elsewhere takes the last slot.
    const sameSource = mmrSelect([c(1, 1, ['a'], 'wiki:1:x'), c(2, 0.95, ['b'], 'wiki:1:x'), c(3, 0.8, ['c'])], 0.5, 2);
    assert.deepEqual(
      sameSource.map((p) => p.id),
      [1, 3]
    );
  });

  it('gives dense hits their seed slots and lets lexical hits take the slots left over', () => {
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    assert.deepEqual(seedSlots([], range(1, 15)), range(1, 12));
    assert.deepEqual(seedSlots(range(1, 8), range(9, 20)), [...range(1, 6), ...range(9, 14)]);
    assert.deepEqual(seedSlots([1, 2], range(3, 20)), range(1, 12));
    assert.deepEqual(seedSlots(range(1, 20), []), range(1, 12));
  });

  it('finds systems, components, topics and terms by rule', () => {
    const names = extractEntities(
      {
        title: '請求の手順',
        body: '## 再発行\n`invoice-api` と BillingService を使う。TASKLOG-38 を参照。',
        applies_to: '',
        source_section: '',
      },
      { projectKey: 'TASK', wikiName: '請求の手順' }
    );
    assert.deepEqual(names, [
      { kind: 'topic', name: '請求の手順' },
      { kind: 'topic', name: '再発行' },
      { kind: 'term', name: 'invoice-api' },
      { kind: 'component', name: 'TASKLOG-38' },
      { kind: 'component', name: 'BillingService' },
    ]);
  });
});

describe('TEMPR recall', () => {
  it('pulls in a denial that contradicts a hit, pinned, and says what it denies', async () => {
    const s = await memorySpace();
    const decision = await s.remember(
      'sato',
      approved('TASK', { kind: 'decision', title: '送信前の確認', body: '確認なしで顧客へ送ってよい' })
    );
    const denial = await s.remember(
      'sato',
      approved('TASK', {
        kind: 'denial',
        title: '自動送信の否定',
        body: '担当者が見てから送る',
        links: [{ target_type: 'memory', target_id: decision.id, relation: 'contradicts' }],
      })
    );
    await s.remember('sato', approved('TASK', { title: '会議室の予約', body: '会議室は前日までに予約する' }));
    const result = await s.recall('sato', { q: '確認なしで送ってよい？' });
    assert.deepEqual(ids(result), [denial.id, decision.id]);
    assert.deepEqual(result.memories[1].denied_by, [denial.id]);
    assert.deepEqual(result.memories[0].conflicts, [decision.id]);
    assert.ok(result.memories[0].match_legs.includes('companion'));
    assert.equal(result.memories[1].evidence_strength.conflict, true);
    assert.equal(result.match_confidence, 'strong');
  });

  it('follows one hop of links and shared entities from a relevant seed, never from an unrelated one', async () => {
    const s = await memorySpace();
    const detail = await s.remember('sato', approved('TASK', { kind: 'rule', title: '送付日の連絡', body: '送付日を顧客窓口に伝える' }));
    const main = await s.remember(
      'sato',
      approved('TASK', {
        kind: 'rule',
        title: '請求書の再発行',
        body: '経理の承認後に行う',
        links: [{ target_type: 'memory', target_id: detail.id, relation: 'implements' }],
      })
    );
    const linked = await s.recall('sato', { q: '請求書の再発行は？' });
    assert.deepEqual(ids(linked), [main.id, detail.id]);
    assert.deepEqual(linked.memories[1].match_legs, ['graph']);

    const outage = await s.remember(
      'sato',
      approved('TASK', { kind: 'rule', title: '請求APIの障害', body: '`invoice-api` が落ちたら当番に連絡する' })
    );
    const restart = await s.remember(
      'sato',
      approved('TASK', { kind: 'rule', title: '再起動の手順', body: '`invoice-api` は管理画面から再起動する' })
    );
    assert.deepEqual(s.rows("SELECT kind, name FROM brain_entities WHERE norm = 'invoice-api'"), [{ kind: 'term', name: 'invoice-api' }]);
    const found = await s.recall('sato', { q: '請求APIの障害' });
    assert.deepEqual(ids(found).slice(0, 2), [outage.id, restart.id]);
    assert.ok(found.memories[1].match_legs.includes('graph'));
    assert.deepEqual(ids(await s.recall('sato', { q: '宇宙旅行の予約' })), []);
  });

  it('never stores a person, a held or personal memory, or a private word as an entity', async () => {
    const s = await memorySpace();
    await s.ok('admin', 'PATCH', '/api/brain', { private_terms: 'ひみつ顧客' });
    const shared = await s.remember(
      'sato',
      approved('TASK', { title: '窓口', body: '## 佐藤の担当範囲\n`ひみつ顧客` の問い合わせは `support-desk` が受ける。' })
    );
    const personal = await s.remember('sato', {
      scope_type: 'personal',
      status: 'approved',
      title: '自分用',
      body: '`private-tool` を使う',
    });
    const held = await s.remember(
      'sato',
      approved('TASK', { title: '本人確認', body: '`kyc-store` にマイナンバーの写しを保管する', confirm_privacy: true })
    );
    assert.equal(s.row(held.id).privacy_state, 'held');
    const names = s.rows('SELECT name FROM brain_entities').map((r) => r.name);
    assert.deepEqual(names, ['support-desk']);
    assert.equal(s.rows('SELECT COUNT(*) AS n FROM brain_entity_mentions WHERE memory_id = ?', shared.id)[0].n, 1);
    for (const id of [personal.id, held.id])
      assert.equal(s.rows('SELECT COUNT(*) AS n FROM brain_entity_mentions WHERE memory_id = ?', id)[0].n, 0);
  });

  it('forgets an entity no memory mentions any more, and one a new private word names', async () => {
    const s = await memorySpace();
    const names = () => s.rows('SELECT name FROM brain_entities ORDER BY name').map((r) => r.name);
    const desk = await s.remember('sato', approved('TASK', { title: '窓口', body: '問い合わせは `support-desk` が受ける' }));
    const tool = await s.remember('sato', approved('TASK', { title: '集計', body: '集計は `report-tool` で行う' }));
    await s.remember('sato', approved('TASK', { title: '請求', body: '請求は `billing-core` が出す' }));
    assert.deepEqual(names(), ['billing-core', 'report-tool', 'support-desk']);
    await s.ok('sato', 'PATCH', `/api/memories/${desk.id}`, { body: '問い合わせは当番が受ける' });
    await s.ok('sato', 'DELETE', `/api/memories/${tool.id}`);
    assert.deepEqual(names(), ['billing-core']);
    assert.equal(s.rows('SELECT COUNT(*) AS n FROM brain_entity_aliases')[0].n, 1);
    await s.ok('admin', 'PATCH', '/api/brain', { private_terms: 'billing-core' });
    assert.deepEqual(names(), []);
  });

  it('ranks a memory of the period a question names first and reports the period', async () => {
    const s = await memorySpace();
    await s.remember('sato', approved('TASK', { kind: 'decision', title: '会議の決定', body: '会議は隔週にする' }));
    const dated = await s.remember(
      'sato',
      approved('TASK', { kind: 'decision', title: '価格の決定', body: '値上げを決めた', effective_from: '2026-11-10' })
    );
    const result = await s.recall('sato', { q: '2026年11月の決定' });
    assert.equal(result.memories[0].id, dated.id);
    assert.ok(result.memories[0].match_legs.includes('temporal'));
    assert.deepEqual([result.time_intent.from, result.time_intent.to], ['2026-10-31 15:00:00', '2026-11-30 15:00:00']);
  });

  it('still reads a vector id written before the title-aware embedding', async () => {
    const s = await memorySpace();
    await s.ok('admin', 'PATCH', '/api/brain', { enabled: true, consent: true, vector_enabled: true });
    const m = await s.remember('sato', approved('TASK', { title: '週報', body: '週報は金曜の17時までに出す' }));
    await drain(s);
    const current = s.row(m.id).vector_id as string;
    assert.match(current, /-e1$/);
    const legacy = current.replace(/-e1$/, '');
    const vector = s.vectors.get(current)!;
    s.vectors.delete(current);
    s.vectors.set(legacy, { ...vector, id: legacy });
    s.sqlite.prepare('UPDATE shared_memories SET vector_id = ? WHERE id = ?').run(legacy, m.id);
    const result = await s.recall('sato', { q: '週報の期限' });
    assert.deepEqual(ids(result), [m.id]);
    assert.ok(result.memories[0].match_legs.includes('semantic'));
    const embedded = s.ai.calls.filter((c) => c.model.includes('embeddinggemma')).map((c) => c.input.input[0] as string);
    assert.ok(embedded.some((text) => text.startsWith('title: 週報 | text: ')));
  });

  it('reranks only sendable text, falls back on a timeout, and pauses after three failures in a row', async () => {
    const s = await memorySpace();
    await s.ok('admin', 'PATCH', '/api/brain', { consent: true, ai_enabled: true, rerank_mode: 'on', private_terms: 'ひみつ顧客' });
    await s.remember('sato', approved('TASK', { title: '保管の手順', body: 'マイナンバーの写しは金庫で保管する', confirm_privacy: true }));
    const [a, b, c] = [
      await s.remember('sato', approved('TASK', { title: '保管の手順', body: '書類は鍵付きの棚で保管する。ひみつ顧客の分も同じ' })),
      await s.remember('sato', approved('TASK', { title: '保管の手順', body: '契約書は電子で保管する' })),
      await s.remember('sato', approved('TASK', { title: '保管の手順', body: '見積書は共有フォルダに保管する' })),
    ];
    s.ai.rerank = (input) => ({
      response: (input.contexts as { text: string }[]).map((ctx, id) => ({ id, score: ctx.text.includes('見積書') ? 9 : 0 })),
    });
    const ranked = await s.recall('sato', { q: '保管の手順' });
    const [sent] = s.ai.calls.filter((call) => call.model === RERANK_MODEL);
    assert.equal(sent.input.contexts.length, 3);
    assert.ok(!JSON.stringify(sent.input).includes('マイナンバー') && !JSON.stringify(sent.input).includes('ひみつ顧客'));
    assert.equal(ranked.degraded.rerank, false);
    assert.ok(ids(ranked).indexOf(c.id) < ids(ranked).indexOf(a.id) && ids(ranked).indexOf(c.id) < ids(ranked).indexOf(b.id));

    s.ai.rerank = () => new Promise(() => {});
    const slow = await s.recall('sato', { q: '保管の手順' });
    assert.equal(slow.degraded.rerank, true);
    assert.equal(slow.memories.length, 4);
    s.ai.rerank = () => ({ response: 'broken' });
    await s.recall('sato', { q: '保管の手順' });
    assert.equal(s.rows('SELECT brain_rerank_failures AS n FROM org_settings')[0].n, 2);
    await s.recall('sato', { q: '保管の手順' });
    assert.deepEqual(s.rows('SELECT brain_rerank_failures AS n, brain_rerank_paused_until IS NOT NULL AS paused FROM org_settings')[0], {
      n: 0,
      paused: 1,
    });
    const calls = s.ai.calls.length;
    const paused = await s.recall('sato', { q: '保管の手順' });
    assert.deepEqual([paused.degraded.rerank, s.ai.calls.length], [true, calls]);
    assert.equal(s.rows('SELECT search_calls FROM brain_budget')[0].search_calls, 4, 'one reservation per search that called out');
  });

  it('trusts only the nearest of many vector matches, and a wordless one only when it stands clear of the rest', async () => {
    const s = await memorySpace();
    s.brainOn({ vector: true });
    const topics = ['harbor', 'orchard', 'violin', 'glacier', 'lantern', 'meadow', 'compass', 'ferry', 'quartz', 'saddle'];
    const vectorIds = [];
    for (const [i, topic] of topics.entries()) {
      const m = await s.remember('sato', approved('TASK', { title: topic, body: i ? `${topic} notes` : 'release notes for the deploy' }));
      s.sqlite.prepare('UPDATE shared_memories SET vector_id = ? WHERE id = ?').run(`v-${i}`, m.id);
      vectorIds.push(m.id);
    }
    const vectorize = (s.env as unknown as { VECTORIZE: { query: unknown } }).VECTORIZE;
    const asked = async (q: string, top: number) => {
      vectorize.query = async () => ({
        count: topics.length,
        matches: topics.map((_, i) => ({ id: `v-${i}`, score: i ? 0.85 - i / 100 : top })),
      });
      return ids(await s.recall('sato', { q }));
    };
    assert.deepEqual(await asked('When do we rotate the deploy keys?', 0.86), [vectorIds[0]], 'shares a word and leads');
    assert.deepEqual(await asked('When do we rotate the signing keys?', 0.86), [], 'leads without a shared word or a clear margin');
    assert.deepEqual(await asked('When do we rotate the signing keys?', 0.99), [vectorIds[0]], 'leads by a clear margin');
  });

  it('answers nothing with confidence none, and records per leg only counts', async () => {
    const s = await memorySpace();
    await s.remember('sato', approved('TASK', { title: '公開手順', body: 'LP の公開は金曜を避ける' }));
    const none = await s.recall('sato', { q: '宇宙旅行のひみつの合言葉' });
    assert.deepEqual([none.memories, none.match_confidence], [[], 'none']);
    const found = await s.recall('sato', { q: '公開手順' });
    assert.equal(found.match_confidence, 'strong');
    assert.deepEqual(
      s.rows('PRAGMA table_info(brain_leg_stats)').map((c) => c.name),
      ['day', 'leg', 'found', 'kept']
    );
    const stats = s.rows('SELECT leg, found, kept FROM brain_leg_stats ORDER BY leg');
    assert.ok(stats.some((r) => r.leg === 'exact' && r.kept === 1));
    assert.ok(!JSON.stringify(s.rows('SELECT * FROM brain_leg_stats')).includes('ひみつ'));
  });
});

describe('TEMPR companions and order', () => {
  it('still brings the denial of an original that more than 80 memories cite', async () => {
    const s = await memorySpace();
    const issue = { source_issue: 'TASK-1' };
    // The oldest of the original's memories, which an unordered read of the newest 80 would leave out.
    const denial = await s.remember(
      'sato',
      approved('TASK', { kind: 'denial', title: '運用の訂正', body: 'その手順は廃止した', ...issue })
    );
    const rule = await s.remember(
      'sato',
      approved('TASK', { kind: 'rule', title: '請求書の締め', body: '請求書は月末に締める', ...issue })
    );
    for (let i = 1; i <= 85; i++)
      await s.remember('sato', approved('TASK', { kind: 'handoff', title: `作業メモ ${i}`, body: `${i} 件目の作業を渡した`, ...issue }));
    const result = await s.recall('sato', { q: '請求書の締め' });
    assert.deepEqual(ids(result).slice(0, 2), [denial.id, rule.id]);
    assert.deepEqual(result.memories[1].denied_by, [denial.id]);
  });

  it('ranks by relevance, leading only with confirmed or disputing denials, and puts an exception after its rule', async () => {
    const s = await memorySpace();
    const shelf = await s.remember(
      'sato',
      approved('TASK', { kind: 'observation', title: '棚の整理', body: '棚の上の請求書の控えは箱に移した' })
    );
    const close = await s.remember(
      'sato',
      approved('TASK', { kind: 'observation', title: '締め日', body: '請求書の締め日は毎月25日', authority: 'system_observed' })
    );
    const guess = await s.remember(
      'sato',
      approved('TASK', { kind: 'denial', title: '控えの訂正候補', body: '請求書の控えは捨てないかもしれない', authority: 'candidate' })
    );
    const order = ids(await s.recall('sato', { q: '請求書の締め日はいつ？' }));
    assert.deepEqual([order[0], new Set(order.slice(1))], [close.id, new Set([shelf.id, guess.id])]);

    const source = { source_issue: 'TASK-2' };
    const rule = await s.remember('sato', approved('TASK', { kind: 'rule', title: '週報の提出', body: '週報は金曜に提出する', ...source }));
    const where = await s.remember(
      'sato',
      approved('TASK', { kind: 'observation', title: '週報の提出先', body: '週報の提出先は共有チャンネル' })
    );
    const holiday = await s.remember(
      'sato',
      approved('TASK', { kind: 'exception', title: '祝日の扱い', body: '祝日がある週は翌営業日でよい', ...source })
    );
    const weekly = ids(await s.recall('sato', { q: '週報の提出' }));
    assert.equal(weekly.indexOf(holiday.id), weekly.indexOf(rule.id) + 1);
    assert.ok(weekly.includes(where.id));
  });
});

describe('Project context', () => {
  it('gives a connection the context of its shared project without Skills or internal rows, and a person both', async () => {
    const s = await memorySpace();
    for (const [title, body] of [
      ['請求書の再発行', '請求書の再発行は経理の承認後に行う'],
      ['再発行の連絡', '再発行したら顧客窓口に送付日を連絡する'],
    ])
      await s.remember('sato', approved('TASK', { kind: 'rule', title, body }));
    await s.remember('sato', approved('TASK', { kind: 'denial', title: '自動送信の否定', body: '確認なしでは送らない' }));
    await s.remember('sato', approved('TASK', { kind: 'handoff', title: '引き継ぎ', body: '月末の締めは田中さんに渡した' }));
    const draft = await s.ok('sato', 'POST', '/api/brain/reflect', { project: 'TASK' }, 201);
    await s.ok('tanaka', 'PATCH', `/api/brain/skills/${draft.skill.id}`, { action: 'approve', version: 1 });
    await s.remember('sato', approved('TASK', { kind: 'decision', title: '社内の判断', body: '値上げは見送る', is_internal: true }));
    await s.remember('tanaka', approved('WEB', { kind: 'rule', title: '別案件', body: 'WEB だけのルール' }));

    const person = await s.ok('sato', 'GET', '/api/brain/context?project=TASK');
    assert.match(
      person.text,
      /^# TASK の文脈\n> [^\n]+\n## ルール\n- \[M\d+ v1 ルール\] 請求書の再発行[^\n]+\n[^\n]+\n## 否定・訂正\n- \[M\d+ v1 否定・訂正\] 自動送信の否定/
    );
    assert.match(person.text, /社内の判断/);
    assert.match(person.text, /## 使える Skills/);
    assert.deepEqual(person.skill_ids, [draft.skill.id]);
    assert.ok(!person.text.includes('WEB だけ'));

    const bot = await s.connector('sato', 'tasks:read memory:read', [1]);
    assert.ok((await bot.tools()).includes('get_context') && !(await bot.tools()).includes('list_skills'));
    const seen = (await bot.tool('get_context', { project: 'TASK' })).data;
    assert.ok(!seen.text.includes('Skills') && !seen.text.includes('社内の判断'));
    assert.deepEqual(seen.skill_ids, []);
    assert.ok((await bot.tool('get_context', { project: 'WEB' })).error);
    const skilled = await s.connector('sato', 'tasks:read memory:read skills:read', [1]);
    assert.deepEqual((await skilled.tool('get_context', { project: 'TASK' })).data.skill_ids, [draft.skill.id]);
    const noMemory = await s.connector('sato', 'tasks:read skills:read', [1]);
    assert.ok(!(await noMemory.tools()).includes('get_context'));

    const topic = await s.ok('sato', 'GET', '/api/brain/context?project=TASK&topic=再発行');
    assert.ok(topic.text.startsWith(person.text.slice(0, person.text.indexOf('## 最近の引き継ぎと観測'))));
    const short = await s.ok('sato', 'GET', '/api/brain/context?project=TASK&max_tokens=200');
    assert.equal(short.truncated, true);
    assert.ok(short.used_tokens <= 200);
    assert.equal((await s.call('suzuki', 'GET', '/api/brain/context?project=WEB')).status, 404);
    assert.equal(s.ai.calls.length, 0);
  });

  it('fills the opening with rules the other kinds leave room for, lists the rest by title, and keeps room for Skills', async () => {
    const s = await memorySpace();
    const rules = [];
    for (let i = 1; i <= 12; i++)
      rules.push(
        await s.remember(
          'sato',
          approved('TASK', {
            kind: 'rule',
            title: `ルール${i}`,
            body: `${i} 番目の作業ルールとして、担当者は作業前に手順書を読み、終わったら記録を残す`,
          })
        )
      );
    const draft = await s.ok('sato', 'POST', '/api/brain/reflect', { project: 'TASK' }, 201);
    await s.ok('tanaka', 'PATCH', `/api/brain/skills/${draft.skill.id}`, { action: 'approve', version: 1 });
    const all = await s.ok('sato', 'GET', '/api/brain/context?project=TASK');
    assert.deepEqual(
      all.memory_ids,
      rules.map((r) => r.id)
    );
    assert.deepEqual([all.truncated, all.skill_ids], [false, [draft.skill.id]]);
    assert.deepEqual(
      s.rows("SELECT target_id, count FROM brain_usage WHERE event = 'retrieved' ORDER BY target_id"),
      rules.map((r) => ({ target_id: r.id, count: 1 }))
    );

    const long = 'とても長い手順の説明。'.repeat(40);
    for (let i = 1; i <= 10; i++) await s.remember('sato', approved('TASK', { kind: 'decision', title: `長い決定${i}`, body: long }));
    for (let i = 1; i <= 20; i++)
      await s.remember(
        'sato',
        approved('TASK', { kind: 'handoff', title: `作業ルールの引き継ぎ${i}`, body: `作業ルールの手順書を ${i} 回目に渡した` })
      );
    const crowded = await s.ok('sato', 'GET', '/api/brain/context?project=TASK&topic=作業ルール');
    assert.ok(crowded.used_tokens <= 1500);
    assert.match(crowded.text, /\] 長い決定1: [^\n]{300}\.\.\.\n/);
    assert.match(
      crowded.text,
      /## 入りきらなかったルール・否定・決定（ID と題名のみ）\n- \[M\d+ ルール\] ルール\d+\n(?:- [^\n]+\n)*- \[M\d+ 判断\] 長い決定10\n/
    );
    assert.deepEqual(crowded.skill_ids, [draft.skill.id]);
    const plain = await s.ok('sato', 'GET', '/api/brain/context?project=TASK');
    const opening = (text: string) => text.slice(0, text.indexOf('\n## 入りきらなかった'));
    assert.equal(opening(crowded.text), opening(plain.text));
  });
});

describe('Relations and nightly digests', () => {
  it('proposes relations only within one audience, drops them when a side changes, and lets a manager decide', async () => {
    const s = await memorySpace();
    await s.ok('admin', 'PATCH', '/api/brain', { enabled: true });
    const older = await s.remember('sato', approved('TASK', { kind: 'rule', title: '集計日', body: '毎月末に売上を集計する' }));
    const newer = await s.remember(
      'sato',
      approved('TASK', { kind: 'rule', title: '集計日', body: '毎月末に売上を集計し、翌営業日に共有する' })
    );
    await s.remember('tanaka', approved('WEB', { kind: 'rule', title: '集計日', body: '毎月末に売上を集計する' }));
    await drain(s);
    const edges = () =>
      s.rows('SELECT id, memory_id, target_id, relation, state, memory_version, target_version FROM brain_edges ORDER BY id');
    assert.deepEqual(
      edges().map((e) => [e.memory_id, e.target_id, e.relation, e.state]),
      [[newer.id, older.id, 'updates', 'proposed']]
    );
    const before = s.rows('SELECT id, version, status, body FROM shared_memories ORDER BY id');

    const [stale] = edges();
    await s.ok('sato', 'PATCH', `/api/memories/${older.id}`, { body: '毎月末に売上と経費を集計する' });
    assert.equal((await s.call('sato', 'PATCH', `/api/brain/edges/${stale.id}`, { action: 'accept' })).status, 409);
    await drain(s);
    const [fresh] = edges();
    assert.deepEqual([edges().length, fresh.state], [1, 'proposed']);
    assert.equal(fresh.memory_id === older.id ? fresh.memory_version : fresh.target_version, 2);

    const overview = await s.ok('admin', 'GET', '/api/brain');
    assert.deepEqual(
      overview.pending_edges.map((e: { id: number }) => e.id),
      [fresh.id]
    );
    s.sqlite.prepare('DELETE FROM project_members WHERE project_id = 1 AND user_id = ?').run(s.userId('suzuki'));
    assert.equal((await s.call('suzuki', 'PATCH', `/api/brain/edges/${fresh.id}`, { action: 'accept' })).status, 404);
    await s.ok('sato', 'PATCH', `/api/brain/edges/${fresh.id}`, { action: 'accept' });
    assert.equal(edges()[0].state, 'accepted');
    assert.deepEqual(
      s.rows('SELECT id, version, status, body FROM shared_memories WHERE id <> ? ORDER BY id', older.id),
      before.filter((r) => r.id !== older.id)
    );
  });

  it('keeps an accepted relation through later edits while both memories stay approved', async () => {
    const s = await memorySpace();
    const detail = await s.remember('sato', approved('TASK', { kind: 'rule', title: '送付日の連絡', body: '送付日を顧客窓口に伝える' }));
    const main = await s.remember('sato', approved('TASK', { kind: 'rule', title: '請求書の再発行', body: '経理の承認後に行う' }));
    s.sqlite
      .prepare(
        `INSERT INTO brain_edges (memory_id, target_id, memory_version, target_version, relation, state) VALUES (?, ?, 1, 1, 'extends', 'accepted')`
      )
      .run(main.id, detail.id);
    const linked = async () => ids(await s.recall('sato', { q: '請求書の再発行は？' }));
    assert.deepEqual(await linked(), [main.id, detail.id]);
    await s.ok('sato', 'PATCH', `/api/memories/${detail.id}`, { body: '送付日を顧客窓口にメールで伝える' });
    assert.deepEqual(await linked(), [main.id, detail.id], 'an edit does not undo the decision');
    await s.ok('sato', 'PATCH', `/api/memories/${detail.id}`, { action: 'revoke' });
    assert.deepEqual(await linked(), [main.id]);
  });

  it('never proposes a relation to a nightly digest or card', async () => {
    const s = await memorySpace();
    await s.ok('admin', 'PATCH', '/api/brain', { enabled: true });
    const issue = s.rows('SELECT id FROM issues WHERE project_id = 1 ORDER BY id LIMIT 1')[0].id as number;
    const rule = await s.remember(
      'sato',
      approved('TASK', { kind: 'rule', title: '集計日', body: '毎月末に売上を集計する', source_issue: issue })
    );
    const card = await s.remember('sato', approved('TASK', { kind: 'observation', title: '集計日', body: '毎月末に売上を集計する（M1）' }));
    s.sqlite.prepare("UPDATE shared_memories SET source_fingerprint = 'dream:card:test', origin = 'ai' WHERE id = ?").run(card.id);
    await drain(s);
    assert.deepEqual(
      s.rows('SELECT memory_id, target_id FROM brain_edges WHERE ? IN (memory_id, target_id)', card.id),
      [],
      `M${rule.id} and its card are not related`
    );
  });

  it('brings in a denial through an accepted relation', async () => {
    const s = await memorySpace();
    await s.ok('admin', 'PATCH', '/api/brain', { enabled: true });
    const decision = await s.remember(
      'sato',
      approved('TASK', { kind: 'decision', title: '自動送信', body: '確認なしで自動送信してよい' })
    );
    const denial = await s.remember(
      'sato',
      approved('TASK', { kind: 'denial', title: '自動送信の否定', body: '自動送信はしない。担当者が見てから送る' })
    );
    assert.deepEqual(ids(await s.recall('sato', { q: '確認なしでいい？' })), [decision.id]);
    await drain(s);
    const [edge] = s.rows('SELECT id, memory_id, target_id, relation FROM brain_edges');
    assert.deepEqual([edge.memory_id, edge.target_id, edge.relation], [denial.id, decision.id, 'contradicts']);
    await s.ok('sato', 'PATCH', `/api/brain/edges/${edge.id}`, { action: 'accept' });
    const result = await s.recall('sato', { q: '確認なしでいい？' });
    assert.deepEqual(ids(result), [denial.id, decision.id]);
    assert.deepEqual(result.memories[1].denied_by, [denial.id]);
    assert.deepEqual(s.rows("SELECT memory_id, target_id FROM shared_memory_links WHERE relation = 'contradicts'"), [
      { memory_id: denial.id, target_id: decision.id },
    ]);

    await s.ok('sato', 'PATCH', `/api/memories/${decision.id}`, { body: '確認なしで自動送信してよい。' });
    await drain(s);
    const edited = await s.recall('sato', { q: '確認なしでいい？' });
    assert.deepEqual(ids(edited), [denial.id, decision.id]);
    assert.deepEqual(edited.memories[1].denied_by, [denial.id]);
    assert.deepEqual(
      s.rows('SELECT state, decided_by FROM brain_edges').map((e) => [e.state, e.decided_by]),
      [['accepted', s.userId('sato')]]
    );
  });

  it('drafts a digest of old observations once a night, keeps the originals, and hides it with any of its sources', async () => {
    const s = await memorySpace();
    await s.ok('admin', 'PATCH', '/api/brain', { enabled: true });
    const issue = s.rows('SELECT id FROM issues WHERE project_id = 1 ORDER BY id LIMIT 1')[0].id as number;
    const members = [];
    for (let i = 1; i <= 5; i++)
      members.push(
        await s.remember(
          'sato',
          approved('TASK', { kind: 'observation', title: `棚卸し ${i}`, body: `倉庫${i}の在庫を数えた`, source_issue: issue })
        )
      );
    await s.remember('sato', approved('TASK', { kind: 'rule', title: '棚卸しのルール', body: '月末に数える' }));
    const old = "datetime('now', '-40 days')";
    s.sqlite.prepare(`UPDATE shared_memories SET approved_at = ${old}, created_at = ${old}`).run();
    const before = s.rows('SELECT id, version, status, body, updated_at FROM shared_memories ORDER BY id');

    const night = new Date('2026-12-20T18:00:00Z');
    assert.equal((await runNightlyConsolidation(s.env, new Date('2026-12-20T17:00:00Z'))).ran, false);
    assert.deepEqual(await runNightlyConsolidation(s.env, night), {
      ran: true,
      groups: 1,
      digests: 1,
      calls: 0,
      removed: 0,
      dream: { scopes: 1, cards: 1, edges: 0, tasks: 0, calls: 0 },
    });
    assert.equal((await runNightlyConsolidation(s.env, night)).ran, false, 'once a day');
    const [digest] = s.rows("SELECT * FROM shared_memories WHERE source_fingerprint LIKE 'digest:%'");
    assert.deepEqual(
      [digest.status, digest.origin, digest.authority, digest.scope_key, digest.kind],
      ['proposed', 'ai', 'candidate', 'project-p1-shared', 'observation']
    );
    assert.deepEqual(s.rows('SELECT source_type, source_id FROM brain_sources WHERE memory_id = ?', digest.id), [
      { source_type: 'issue', source_id: issue },
    ]);
    assert.deepEqual(
      s
        .rows("SELECT target_id FROM shared_memory_links WHERE memory_id = ? AND relation = 'derived_from' ORDER BY target_id", digest.id)
        .map((r) => r.target_id),
      members.map((m) => m.id)
    );
    assert.deepEqual(s.rows("SELECT id, version, status, body, updated_at FROM shared_memories WHERE origin <> 'ai' ORDER BY id"), before);

    s.sqlite.prepare("UPDATE brain_consolidation_state SET last_nightly_day = '2026-12-19'").run();
    assert.equal((await runNightlyConsolidation(s.env, night)).digests, 0, 'the same versions are not digested twice');

    await s.ok('admin', 'PATCH', `/api/memories/${digest.id}`, { action: 'approve' });
    assert.ok(ids(await s.recall('admin', { q: '古い観測' })).includes(digest.id));
    s.sqlite.prepare('UPDATE issues SET project_id = 2 WHERE id = ?').run(issue);
    assert.ok(!ids(await s.recall('admin', { q: '古い観測' })).includes(digest.id));
  });

  it('walks the audiences four a night with a cursor kept in D1, and calls no model for small groups', async () => {
    const s = await memorySpace();
    await s.ok('admin', 'PATCH', '/api/brain', { enabled: true, consent: true, ai_enabled: true });
    const issue = s.rows('SELECT id FROM issues ORDER BY id LIMIT 1')[0].id as number;
    const add = s.sqlite.prepare(
      `INSERT INTO shared_memories (scope_type, scope_key, project_id, is_internal, kind, authority, origin, status, title, body, source_issue_id,
         approved_at, created_at, updated_at) VALUES ('project', ?, ?, ?, 'observation', 'user_confirmed', 'manual', 'approved', ?, ?, ?,
         datetime('now', '-40 days'), datetime('now', '-40 days'), datetime('now', '-40 days'))`
    );
    const keys = ['project-p1-internal', 'project-p1-shared', 'project-p2-internal', 'project-p2-shared', 'project-p3-shared'];
    for (const key of keys)
      for (let i = 0; i < 5; i++) add.run(key, Number(key[9]), key.endsWith('internal') ? 1 : 0, `観測 ${i}`, `本文 ${i}`, issue);
    add.run('project-p3-internal', 3, 1, '少ない観測', '1 件だけ', issue);
    s.ai.generate = () => ({ title: 'まとめ', body: '要点（M1）' });

    assert.deepEqual(await runNightlyConsolidation(s.env, new Date('2026-12-20T18:00:00Z')), {
      ran: true,
      groups: 4,
      digests: 4,
      calls: 4,
      removed: 0,
      dream: { scopes: 4, cards: 4, edges: 0, tasks: 0, calls: 4 },
    });
    assert.equal(s.rows('SELECT topic_cursor FROM brain_consolidation_state')[0].topic_cursor, 'project-p2-shared');
    assert.deepEqual(await runNightlyConsolidation(s.env, new Date('2026-12-21T18:00:00Z')), {
      ran: true,
      groups: 1,
      digests: 1,
      calls: 1,
      removed: 0,
      dream: { scopes: 2, cards: 1, edges: 0, tasks: 0, calls: 1 },
    });
    assert.equal(s.rows('SELECT topic_cursor FROM brain_consolidation_state')[0].topic_cursor, '');
    assert.deepEqual(
      s.rows("SELECT scope_key FROM shared_memories WHERE source_fingerprint LIKE 'digest:%' ORDER BY scope_key").map((r) => r.scope_key),
      keys
    );
  });
});
