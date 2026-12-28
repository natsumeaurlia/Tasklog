// The one-hop neighborhood of seeds follows rahilp/second-brain-cloudflare (src/recall/neighborhood.ts).
// Copyright (c) 2026 Rahil Pirani, MIT License.
import { sql, type SQL } from 'drizzle-orm';
import { redactText } from '../../spec/redact.ts';
import { aiSearchChunks, aiSearchRequest, chunkKey, chunkMetadata } from '../ai.ts';
import { nowSql } from '../http.ts';
import { normalizeJapanese, tokenizeJapaneseForFts } from '../jp-search.ts';
import {
  asRevision,
  audience,
  clampThreshold,
  col,
  current,
  denyLink,
  filterSql,
  isDigest,
  MAX_SCOPES,
  MemoryError,
  memorySettings,
  RECORD,
  revisionVisible,
  statement,
  withLinks,
  type MemoryEnv,
  type MemoryRecord,
  type MemoryView,
  type Revision,
} from '../memory.ts';
import { orm } from '../orm.ts';
import { visibleProjectsWhere } from '../projects.ts';
import type { AuthUser, MemoryScopeType } from '../types.ts';
import { embed, estimateMicroUsd, ProviderUnavailable, queryVectors, recallFromAgentMemory } from './providers.ts';
import {
  classifyQueryIntent,
  contentUnits,
  contentWords,
  coverage,
  enoughShare,
  floorBoundedTimeDecay,
  kindsNamed,
  lookupTokens,
  mmrSelect,
  onlyIdentifiers,
  phraseQuery,
  STOP_WORDS,
  vectorClarity,
  weightedRrfFuse,
  withoutKindWords,
  wordCoverage,
  type Arm,
} from './ranking.ts';
import { rerank, RERANK } from './rerank.ts';
import {
  brainSettings,
  countSearch,
  externalReady,
  privacyTerms,
  settleSearchBudget,
  takeSearchBudget,
  type SearchTicket,
} from './settings.ts';
import { parseTimeIntent } from './time-intent.ts';
import { countUsage } from './usage.ts';

export type Leg = 'exact' | 'loose' | 'lookup' | 'temporal' | 'semantic' | 'agent_memory' | 'ai_search' | 'graph';

export const LEG_WEIGHTS: Record<Leg, number> = {
  exact: 1,
  loose: 0.5,
  lookup: 1.2,
  temporal: 1,
  semantic: 1,
  agent_memory: 0.7,
  ai_search: 0.7,
  graph: 0.25,
};
const FAMILY: Record<Leg, string> = {
  exact: 'lexical',
  loose: 'lexical',
  lookup: 'lexical',
  temporal: 'temporal',
  semantic: 'semantic',
  agent_memory: 'agent_memory',
  ai_search: 'ai_search',
  graph: 'graph',
};
const POOL = 30;
/**
 * Vector similarity lines: matches under `floor` are ignored, `keep` is the least a relevant one needs and `strong` alone
 * makes a confident answer. With at least `sample` matches, how many of them to trust scales with the memories the
 * caller may read: the nearest `share` of them (at least one) while they share a word with the question or the best
 * stands `clear` of the rest, and the nearest `wide` share of them holding `overlap` of the question's words.
 */
export const VECTOR = { floor: 0.3, keep: 0.5, strong: 0.6, sample: 8, share: 0.05, clear: 6, wide: 0.1, overlap: 0.4 };
const COMPANIONS_PER_SEED = 2;

export interface RecallOptions {
  query: string;
  projectId?: number;
  scopeType?: MemoryScopeType;
  asOf?: string;
  includeHistory?: boolean;
  limit?: number;
  threshold?: number;
}

/** Particles and endings make bigrams that match almost any Japanese text. */
const PARTICLE = /[のはがをにでとへもやかねよな]/;
const HIRAGANA = /[\u3041-\u309f]+/g;

/**
 * The words of a question for D1 full-text search: content words and bigrams (every word when none carries meaning), or
 * a prefix of single characters. Hiragana is mostly grammar, so it counts only when the question has nothing else.
 */
export function recallTerms(query: string): string[] {
  const words = (text: string) => [...new Set(tokenizeJapaneseForFts(text).split(' '))].filter(Boolean);
  const stripped = words(query.replace(HIRAGANA, ' '));
  const tokens = stripped.length ? stripped : words(query).filter((t) => !PARTICLE.test(t));
  const content = tokens.filter((t) => (/^[a-z0-9]/.test(t) ? t.length > 1 : t.length === 2));
  const meaningful = content.filter((t) => !STOP_WORDS.has(t));
  const picked = meaningful.length ? meaningful : content.length ? content : tokens.filter((t) => t.length === 1).map((t) => `${t}*`);
  return picked.slice(0, 12);
}

/** Full-text hits holding at least half the content words, best bm25 first. */
function looseHits(scoped: SQL, terms: string[]): SQL | null {
  if (!terms.length) return null;
  const match = terms.map((t) => (t.endsWith('*') ? `"${t.slice(0, -1)}"*` : `"${t}"`)).join(' OR ');
  const words = terms.filter((t) => !t.endsWith('*'));
  const held = words.map((t) => sql`(instr(' ' || f.title_tokens || ' ' || f.body_tokens || ' ', ${` ${t} `}) > 0)`);
  const enough = words.length > 1 ? sql`AND (${sql.join(held, sql` + `)}) * 2 >= ${words.length}` : sql``;
  return sql`SELECT f.rowid AS id FROM shared_memory_fts f JOIN shared_memories sm ON sm.id = f.rowid
    WHERE shared_memory_fts MATCH ${match} ${enough} AND ${scoped} ORDER BY bm25(shared_memory_fts, 5.0, 1.0) LIMIT 50`;
}

/** The ids of up to `total` seeds for the graph: dense hits first in their slots, the lexical ones taking what is left. */
export function seedSlots(dense: readonly number[], lexical: readonly number[], total = 12, denseSlots = 6): number[] {
  const seeds = new Set(dense.slice(0, denseSlots));
  for (const id of lexical) if (seeds.size < total && !seeds.has(id)) seeds.add(id);
  for (const id of dense) if (seeds.size < total) seeds.add(id);
  return [...seeds];
}

interface Window {
  from: string | null;
  to: string | null;
  point: string | null;
}

/** When a memory took effect, else when it was approved or written. */
const TAKEN = sql`COALESCE(sm.effective_from, sm.approved_at, sm.created_at)`;

/** Taken in the period, or valid through part of it. A memory with no end date belongs to the period it started in. */
function temporalHits(scoped: SQL, w: Window): SQL {
  const inside = w.point
    ? sql`${TAKEN} <= ${w.point} AND (sm.expires_at IS NULL OR sm.expires_at > ${w.point})`
    : sql`((${TAKEN} >= ${w.from ?? ''} AND ${TAKEN} < ${w.to ?? '9999'})
        OR (sm.expires_at IS NOT NULL AND COALESCE(sm.effective_from, '') < ${w.to ?? '9999'} AND sm.expires_at > ${w.from ?? ''}))`;
  return sql`SELECT sm.id FROM shared_memories sm WHERE ${inside} AND ${scoped} ORDER BY ${TAKEN} DESC, sm.id DESC LIMIT ${POOL}`;
}

const sqlTime = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

/** The period a question names, with a release tag read as the time that release was published in a visible project. */
async function windowOf(
  db: D1Database,
  user: AuthUser,
  options: RecallOptions,
  time: ReturnType<typeof parseTimeIntent>
): Promise<Window | null> {
  if (options.asOf) return { from: null, to: null, point: options.asOf };
  if (time.from || time.to || time.asOf) return { from: time.from, to: time.to, point: time.asOf };
  if (!time.release) return null;
  const version = time.release.tag.slice(1).toLowerCase();
  const release = (
    await orm(db).all<{ published_at: string }>(sql`SELECT pr.published_at FROM project_releases pr
    WHERE ltrim(lower(pr.tag), 'v') IN (SELECT value FROM json_each(${JSON.stringify([version, `${version}.0`])}))
      AND ${visibleProjectsWhere(user, col('pr.project_id'))}
      ${options.projectId === undefined ? sql`` : sql`AND pr.project_id = ${options.projectId}`}
    ORDER BY pr.published_at LIMIT 1`)
  ).at(0);
  if (!release) return null;
  const at = release.published_at;
  const ms = Date.parse(at.replace(' ', 'T') + 'Z');
  const { edge } = time.release;
  if (edge === 'from') return { from: at, to: null, point: null };
  if (edge === 'to' || edge === 'before') return { from: null, to: at, point: null };
  return edge === 'at'
    ? { from: null, to: null, point: at }
    : { from: sqlTime(ms - 30 * 86_400_000), to: sqlTime(ms + 30 * 86_400_000), point: null };
}

const byRank = (lists: string[][]) => [
  ...new Set(
    lists
      .flatMap((list) => list.map((ref, rank) => ({ ref, rank })))
      .sort((a, b) => a.rank - b.rank)
      .map((h) => h.ref)
  ),
];
const settled = <T>(results: PromiseSettledResult<T>[]) => results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));

interface External {
  refs: string[];
  degraded: boolean;
  scores?: Map<string, number>;
}

/** Index keys AI Search returned for exactly the scope it was asked about. */
async function searchKeys(env: MemoryEnv, ticket: SearchTicket, scopes: string[], query: string, threshold: number): Promise<External> {
  const search = env.AI_SEARCH!;
  const results = await Promise.allSettled(
    scopes.map(async (scope) => {
      ticket.microUsd += estimateMicroUsd('ai_search');
      return aiSearchChunks(await search.search(aiSearchRequest(query, threshold, { scope }))).flatMap((chunk) => {
        const key = chunkKey(chunk);
        return chunkMetadata(chunk).scope === scope && key ? [key] : [];
      });
    })
  );
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) console.error('AI Search memory recall failed:', failed.reason instanceof Error ? failed.reason.name : 'error');
  return { refs: byRank(settled(results)), degraded: !!failed };
}

/** Session ids Agent Memory found, one profile per audience. Its answer and summaries are never used. */
async function agentMemoryIds(env: MemoryEnv, ticket: SearchTicket, scopes: string[], query: string): Promise<External> {
  const results = await Promise.allSettled(scopes.map((scope) => recallFromAgentMemory(env, ticket.settings, scope, query, ticket)));
  return { refs: byRank(settled(results)), degraded: results.some((r) => r.status === 'rejected') };
}

/** Vector ids at least `VECTOR.floor` similar to the question in each audience's namespace, most similar first. */
async function vectorIds(env: MemoryEnv, ticket: SearchTicket, scopes: string[], query: string): Promise<External> {
  try {
    const [values] = await embed(env, ticket.settings, [query], 'query', undefined, { ticket });
    const results = await Promise.allSettled(scopes.map((scope) => queryVectors(env, ticket.settings, values, scope, ticket)));
    const scores = new Map<string, number>();
    for (const { id, score } of settled(results).flat()) if (score >= VECTOR.floor && score > (scores.get(id) ?? 0)) scores.set(id, score);
    const refs = [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    return { refs, scores, degraded: results.some((r) => r.status === 'rejected') };
  } catch (err) {
    if (!(err instanceof ProviderUnavailable)) throw err;
    return { refs: [], degraded: true };
  }
}

interface Neighbor {
  id: number;
  seed: number;
  kind: string;
  relation: string;
  dir: 'in' | 'out' | 'source' | 'entity';
}

/** Entities so common that sharing one says nothing: mentioned by more than a fifth of the memories the caller may read. */
const common = (
  scoped: SQL
) => sql`common AS (SELECT m.entity_id FROM brain_entity_mentions m JOIN shared_memories sm ON sm.id = m.memory_id
  WHERE ${scoped} GROUP BY m.entity_id HAVING COUNT(*) > MAX(3, (SELECT COUNT(*) FROM shared_memories sm WHERE ${scoped}) / 5))`;
/** A relation a person accepted holds while both memories stay approved, whatever later edits change. */
export const VALID_EDGE = sql`e.state = 'accepted' AND (SELECT status FROM shared_memories WHERE id = e.memory_id) = 'approved'
  AND (SELECT status FROM shared_memories WHERE id = e.target_id) = 'approved'`;

/**
 * One hop from the seeds in one D1 batch: memory links both ways, accepted relations of the current versions, shared
 * originals and shared entities, plus memories of entities the question names (seed 0). Each neighbor is read
 * through the caller's audience so a hidden one takes no slot, and denials, exceptions and contradictions come first
 * so a crowded original never pushes them out.
 */
async function neighbors(env: MemoryEnv, user: AuthUser, scoped: SQL, seeds: number[], question: string): Promise<Neighbor[]> {
  const s = JSON.stringify(seeds);
  const inSeeds = (column: string) => sql`${col(column)} IN (SELECT value FROM json_each(${s}))`;
  const read = (inner: SQL, prefix = sql``) =>
    statement(
      env.DB,
      sql`${prefix} SELECT sm.id, x.seed, sm.kind, x.relation, x.dir FROM (${inner}) x JOIN shared_memories sm ON sm.id = x.id
        WHERE ${scoped} ORDER BY (sm.kind IN ('denial', 'exception') OR x.relation = 'contradicts') DESC, x.seed, sm.id LIMIT 80`
    );
  const batch = await env.DB.batch([
    read(sql`SELECT l.target_id AS id, l.memory_id AS seed, l.relation, 'out' AS dir FROM shared_memory_links l
      WHERE l.target_type = 'memory' AND ${inSeeds('l.memory_id')}
      UNION ALL SELECT l.memory_id, l.target_id, l.relation, 'in' FROM shared_memory_links l WHERE l.target_type = 'memory' AND ${inSeeds('l.target_id')}`),
    read(sql`SELECT e.target_id AS id, e.memory_id AS seed, e.relation, 'out' AS dir FROM brain_edges e WHERE ${VALID_EDGE} AND ${inSeeds('e.memory_id')}
      UNION ALL SELECT e.memory_id, e.target_id, e.relation, 'in' FROM brain_edges e WHERE ${VALID_EDGE} AND ${inSeeds('e.target_id')}`),
    read(sql`SELECT o.id, s.id AS seed, '' AS relation, 'source' AS dir FROM shared_memories s JOIN shared_memories o ON o.id <> s.id
        AND (o.source_wiki_id = s.source_wiki_id OR o.source_issue_id = s.source_issue_id OR o.source_document_id = s.source_document_id)
        WHERE ${inSeeds('s.id')}
      UNION ALL SELECT b2.memory_id, b1.memory_id, '', 'source' FROM brain_sources b1 JOIN brain_sources b2
        ON b2.source_type = b1.source_type AND b2.source_id = b1.source_id AND b2.memory_id <> b1.memory_id WHERE ${inSeeds('b1.memory_id')}`),
    read(
      sql`SELECT m2.memory_id AS id, m1.memory_id AS seed, '' AS relation, 'entity' AS dir FROM brain_entity_mentions m1
        JOIN brain_entity_mentions m2 ON m2.entity_id = m1.entity_id AND m2.memory_id <> m1.memory_id
        WHERE ${inSeeds('m1.memory_id')} AND m1.entity_id NOT IN (SELECT entity_id FROM common)
      UNION ALL SELECT m.memory_id, 0, '', 'entity' FROM brain_entity_aliases a JOIN brain_entity_mentions m ON m.entity_id = a.entity_id
        JOIN brain_entities e ON e.id = a.entity_id AND (e.project_id IS NULL OR ${visibleProjectsWhere(user, col('e.project_id'))})
        WHERE length(a.norm) >= 2 AND instr(${normalizeJapanese(question)}, a.norm) > 0 AND a.entity_id NOT IN (SELECT entity_id FROM common)`,
      sql`WITH ${common(scoped)}`
    ),
  ]);
  return batch.flatMap((r) => r.results as Neighbor[]);
}

interface Candidate {
  id: number;
  row: MemoryRecord;
  score: number;
  legs: string[];
  units: Set<string>;
  fingerprint: string;
}

const textOf = (row: Pick<MemoryRecord, 'title' | 'body' | 'applies_to' | 'source_section'>) =>
  `${row.title}\n${row.body}\n${row.applies_to}\n${row.source_section}`;

const strongly = (c: Candidate, units: string[], vector: number) =>
  c.legs.includes('lookup') ||
  (c.legs.includes('exact') && units.length > 0 && coverage(units, textOf(c.row)) === 1) ||
  vector >= VECTOR.strong ||
  new Set(c.legs.filter((l) => l !== 'graph' && l !== 'companion').map((l) => FAMILY[l as Leg])).size >= 2;

/**
 * Approved memories the caller may read that answer `query`. Candidates come from four legs (full text, meaning,
 * one hop of relations, and the time the question names), are fused by weighted reciprocal rank, aged toward the floor
 * of their kind, optionally reranked, cut to what is relevant and diversified. Allowed scopes come from D1 before any
 * external call, and one final read checks access, approval, validity and the current index key again, so a hit for a
 * revoked, edited or no longer shared memory is dropped even while a search index still holds it.
 */
/** Bookkeeping once an answer is settled: a failure is logged by name and never fails the search. */
const quietly = (what: string, work: Promise<unknown> | undefined) =>
  work?.catch((err: unknown) => console.error(`Tasklog Brain ${what} failed:`, err instanceof Error ? err.name : 'error'));

export async function recallMemories(env: MemoryEnv, user: AuthUser, options: RecallOptions) {
  denyLink(user);
  try {
    const answer = await recall(env, user, options);
    await Promise.all([
      countSearch(env.DB, { empty: !answer.memories.length, fallback: Object.values(answer.degraded).some(Boolean) }),
      countUsage(env.DB, [
        { type: options.projectId === undefined ? 'space' : 'project', id: options.projectId ?? 0, event: 'search' },
        ...answer.memories
          .filter((m) => !('historical' in m))
          .map((m) => ({ type: 'memory' as const, id: m.id, event: 'retrieved' as const })),
      ]),
    ]);
    return answer;
  } catch (err) {
    if (!(err instanceof MemoryError)) await countSearch(env.DB, { error: true });
    throw err;
  }
}

/**
 * Which legs a question needs. One made only of identifiers that D1 finds, or only of a period (and perhaps a kind),
 * is answered from D1 without spending the search budget.
 */
type Strategy = 'hybrid' | 'identifier' | 'time';

async function recall(env: MemoryEnv, user: AuthUser, options: RecallOptions) {
  const db = orm(env.DB);
  const settings = await memorySettings(env.DB);
  const threshold = clampThreshold(options.threshold ?? settings.memory_match_threshold);
  const degraded = { ai_search: false, agent_memory: false, vector: false, privacy_hold: false, rerank: false };
  const query = options.query.trim().slice(0, 2000);
  const nowMs = Date.now();
  const now = nowSql();
  const time = parseTimeIntent(query, nowMs);
  const fingerprints = new Map<number, string>();
  let confidence: 'strong' | 'weak' | 'none' = 'none';
  let window: Window | null = null;
  let strategy: Strategy = 'hybrid';
  const result = (memories: MemoryView[]) => {
    const evidence = new Set(memories.map((m) => fingerprints.get(m.id) ?? '').filter(Boolean)).size;
    return {
      memories,
      grounded: memories.length > 0,
      insufficient_evidence: evidence === 0,
      independent_evidence_count: evidence,
      degraded,
      threshold,
      match_confidence: memories.length ? confidence : 'none',
      strategy,
      time_intent: {
        from: window?.from ?? null,
        to: window?.to ?? null,
        as_of: window?.point ?? null,
        release: time.release,
        history: time.history,
      },
    };
  };
  window = await windowOf(env.DB, user, options, time);
  // A point the question names ("v3.2 時点") reads as of then, and a period that has ended may want versions replaced since.
  const asOf = options.asOf ?? window?.point ?? undefined;
  const history = !!asOf || !!options.includeHistory || time.history || (!!window?.to && window.to <= now);
  const live = history ? sql`sm.status IN ('approved', 'superseded')` : current(now);
  const scoped = sql`${audience(user)} AND ${live} ${filterSql(options)}`;
  const scopeRows = query
    ? await db.all<{ scope_key: string; n: number }>(sql`SELECT sm.scope_key, COUNT(*) AS n FROM shared_memories sm WHERE ${scoped}
        GROUP BY sm.scope_key ORDER BY MAX(sm.updated_at) DESC LIMIT ${MAX_SCOPES}`)
    : [];
  if (!scopeRows.length) return result([]);
  const scopes = scopeRows.map((r) => r.scope_key);

  // Services outside D1 need administrator consent, active status, the search budget and a non-held question. One
  // search reserves the budget once, when its first external call starts.
  const brain = await brainSettings(env.DB);
  const terms = await privacyTerms(env.DB, brain);
  const wanted = {
    aiSearch: externalReady(env, brain, 'ai_search', settings.memory_ai_search_enabled !== 0),
    agentMemory: externalReady(env, brain, 'agent_memory'),
    vector: externalReady(env, brain, 'vector'),
  };
  const outbound = redactText(time.cleanedQuery, terms);
  const sendable = outbound.state === 'held' ? '' : outbound.text.trim();
  degraded.privacy_hold = outbound.state === 'held' && (wanted.aiSearch || wanted.agentMemory || wanted.vector);
  let taken: Promise<SearchTicket | null> | undefined;
  const reserve = Math.ceil(sendable.length * 0.75) + (brain.rerankMode === 'off' ? 0 : RERANK.maxTokens);
  const ticket = () => (taken ??= takeSearchBudget(env.DB, brain, reserve));
  const ask = async (want: boolean, leg: (t: SearchTicket) => Promise<External>): Promise<External | null> => {
    if (!want || !sendable) return null;
    const t = await ticket();
    return t ? leg(t) : { refs: [], degraded: true };
  };

  // Words that name a kind choose the kind; the rest is what the question is about.
  const plain = withoutKindWords(time.cleanedQuery);
  const units = contentUnits(plain);
  const words = contentWords(plain);
  const kinds = kindsNamed(time.cleanedQuery);
  const phrase = phraseQuery(query);
  const lookups = [...new Set([...(query.length > 1 ? [query] : []), ...lookupTokens(query)].map((t) => t.toLowerCase()))];
  const lanes: [Leg, SQL | null][] = [
    [
      'exact',
      phrase
        ? sql`SELECT f.rowid AS id FROM shared_memory_fts f JOIN shared_memories sm ON sm.id = f.rowid
      WHERE shared_memory_fts MATCH ${phrase} AND ${scoped} ORDER BY bm25(shared_memory_fts, 5.0, 1.0) LIMIT 50`
        : null,
    ],
    ['loose', looseHits(scoped, recallTerms(query))],
    [
      'lookup',
      sql`SELECT sm.id FROM shared_memories sm WHERE EXISTS (SELECT 1 FROM json_each(${JSON.stringify(lookups)}) t
      WHERE instr(lower(sm.title || char(10) || sm.body || char(10) || sm.applies_to), t.value) > 0) AND ${scoped}
      ORDER BY sm.updated_at DESC LIMIT 20`,
    ],
    ['temporal', window && temporalHits(scoped, window)],
  ];
  const used = lanes.filter((lane): lane is [Leg, SQL] => lane[1] !== null);
  const lexicalHits = () => env.DB.batch(used.map(([, q]) => statement(env.DB, q)));
  const externals = () =>
    Promise.all([
      ask(wanted.aiSearch, (t) => searchKeys(env, t, scopes, sendable, threshold)),
      ask(wanted.agentMemory, (t) => agentMemoryIds(env, t, scopes, sendable)),
      ask(wanted.vector, (t) => vectorIds(env, t, scopes, sendable)),
    ]);
  const skipped = [null, null, null] as const;
  let lexical: Awaited<ReturnType<typeof lexicalHits>>;
  let aiSearch: External | null, agentMemory: External | null, vector: External | null;
  if ((window || time.release) && !words.length) {
    strategy = 'time';
    lexical = await lexicalHits();
    [aiSearch, agentMemory, vector] = skipped;
  } else if (onlyIdentifiers(time.cleanedQuery)) {
    lexical = await lexicalHits();
    if (lexical[used.findIndex(([leg]) => leg === 'lookup')].results.length) strategy = 'identifier';
    [aiSearch, agentMemory, vector] = strategy === 'identifier' ? skipped : await externals();
  } else [lexical, [aiSearch, agentMemory, vector]] = await Promise.all([lexicalHits(), externals()]);
  if (aiSearch) degraded.ai_search = aiSearch.degraded;
  if (agentMemory) degraded.agent_memory = agentMemory.degraded;
  if (vector) degraded.vector = vector.degraded;

  // External ids name a memory only while they are the current copy of a row the caller may read.
  const refs = { index_key: aiSearch?.refs ?? [], external_memory_id: agentMemory?.refs ?? [], vector_id: vector?.refs ?? [] };
  const named = Object.values(refs).some((list) => list.length)
    ? await db.all<{ id: number; index_key: string | null; external_memory_id: string | null; vector_id: string | null }>(sql`
        SELECT sm.id, sm.index_key, sm.external_memory_id, sm.vector_id FROM shared_memories sm
        WHERE (sm.index_key IN (SELECT value FROM json_each(${JSON.stringify(refs.index_key)}))
          OR sm.external_memory_id IN (SELECT value FROM json_each(${JSON.stringify(refs.external_memory_id)}))
          OR sm.vector_id IN (SELECT value FROM json_each(${JSON.stringify(refs.vector_id)}))) AND ${scoped}`)
    : [];
  const idsOf = (column: keyof typeof refs) => {
    const ids = new Map(named.map((r) => [r[column], r.id]));
    return refs[column].flatMap((ref) => (ids.has(ref) ? [ids.get(ref)!] : []));
  };
  const vectorScore = new Map(
    named.flatMap((r) => (r.vector_id && vector?.scores?.has(r.vector_id) ? [[r.id, vector.scores.get(r.vector_id)!]] : []))
  );
  const arms: Arm[] = [
    ...used.map(([leg], i) => ({ name: leg, weight: LEG_WEIGHTS[leg], ids: (lexical[i].results as { id: number }[]).map((r) => r.id) })),
    { name: 'semantic', weight: LEG_WEIGHTS.semantic, ids: idsOf('vector_id') },
    { name: 'agent_memory', weight: LEG_WEIGHTS.agent_memory, ids: idsOf('external_memory_id') },
    { name: 'ai_search', weight: LEG_WEIGHTS.ai_search, ids: idsOf('index_key') },
  ];
  const first = weightedRrfFuse(arms);
  const dense = first.filter((f) => f.legs.some((l) => FAMILY[l as Leg] !== 'lexical' && l !== 'temporal')).map((f) => f.id);
  const seeds = seedSlots(
    dense,
    first.filter((f) => f.legs.some((l) => FAMILY[l as Leg] === 'lexical')).map((f) => f.id)
  );
  const hops = await neighbors(env, user, scoped, seeds, query);
  const seedRank = new Map(seeds.map((id, i) => [id, i + 1]));
  arms.push({
    name: 'graph',
    weight: LEG_WEIGHTS.graph,
    ids: [...hops].sort((a, b) => (seedRank.get(a.seed) ?? 0) - (seedRank.get(b.seed) ?? 0)).map((h) => h.id),
  });
  const fused = weightedRrfFuse(arms);
  const companions = hops.filter(
    (h) =>
      (h.relation === 'contradicts' && h.dir === 'in') ||
      ((h.dir === 'source' || h.dir === 'entity') && h.seed && (h.kind === 'denial' || h.kind === 'exception'))
  );
  const perSeed = new Map<number, number[]>();
  for (const h of companions) {
    const list = perSeed.get(h.seed) ?? [];
    if (list.length < COMPANIONS_PER_SEED && !list.includes(h.id)) perSeed.set(h.seed, [...list, h.id]);
  }
  const pool = [...new Set([...fused.slice(0, POOL).map((f) => f.id), ...[...perSeed.values()].flat()])];

  const limit = Math.min(20, Math.max(1, options.limit ?? 5));
  const intent = classifyQueryIntent(query);
  const byId = new Map(fused.map((f) => [f.id, f]));
  const rows = asOf
    ? []
    : await db.all<MemoryRecord>(sql`SELECT sm.*, ${RECORD(user)} WHERE sm.id IN (SELECT value FROM json_each(${JSON.stringify(pool)}))
        AND ${audience(user)} AND ${current(now)} ${filterSql(options)}`);
  const candidate = (row: MemoryRecord): Candidate => {
    const hit = byId.get(row.id);
    const stale = (row.source_wiki_current_version ?? 0) > (row.source_wiki_version ?? Infinity);
    return {
      id: row.id,
      row,
      score: (hit?.score ?? 0) * floorBoundedTimeDecay(row.kind, row.updated_at, nowMs, stale, intent),
      legs: hit?.legs ?? [],
      units: new Set(contentUnits(textOf(row))),
      fingerprint: row.source_fingerprint,
    };
  };
  const reranked = await rerank(
    rows.map(candidate).sort((a, b) => b.score - a.score || a.id - b.id),
    {
      env,
      brain: strategy === 'hybrid' ? brain : { ...brain, rerankMode: 'off' },
      ticket,
      query: sendable,
      units,
      textOf: (c) => {
        if (c.row.privacy_state === 'held') return null;
        const text = redactText(`${c.row.title}\n${c.row.body}`, terms);
        return text.state === 'held' ? null : text.text;
      },
    }
  );
  degraded.rerank = reranked.degraded;

  const corpus = scopeRows.reduce((n, r) => n + r.n, 0);
  const vectorRank = new Map(idsOf('vector_id').map((id, i) => [id, i + 1]));
  const matches = [...(vector?.scores?.values() ?? [])];
  const clear = matches.length < VECTOR.sample || vectorClarity(matches) >= VECTOR.clear;
  const standsOut = (c: Candidate, score = vectorScore.get(c.id) ?? 0, rank = vectorRank.get(c.id) ?? Infinity) => {
    if (score < VECTOR.keep || matches.length < VECTOR.sample) return score >= VECTOR.keep;
    const shared = units.length ? coverage(units, textOf(c.row)) : 0;
    return (
      (rank <= Math.max(1, VECTOR.share * corpus) && (shared > 0 || clear)) || (shared >= VECTOR.overlap && rank <= VECTOR.wide * corpus)
    );
  };
  // Relevant: names enough of the question, matched an identifier or an outside index, stands out among the vector
  // matches, or is one hop from a relevant seed.
  const relevant = (c: Candidate) =>
    c.legs.some((l) => l === 'lookup' || l === 'agent_memory' || l === 'ai_search') ||
    standsOut(c) ||
    (units.length
      ? coverage(units, textOf(c.row)) >= enoughShare(units.length) && wordCoverage(words, textOf(c.row)) >= enoughShare(words.length)
      : c.legs.some((l) => (window ? l === 'temporal' : l === 'exact' || l === 'loose')) && (!kinds.length || kinds.includes(c.row.kind)));
  const direct = new Set(reranked.ranked.filter(relevant).map((c) => c.id));
  const hop = (h: Neighbor) => h.seed === 0 || direct.has(h.seed);
  const kept = reranked.ranked.filter((c) => direct.has(c.id) || hops.some((h) => h.id === c.id && hop(h)));
  const top = new Set(kept.slice(0, limit).map((c) => c.id));
  const pinned = new Set(
    [...perSeed]
      .filter(([seed]) => top.has(seed))
      .flatMap(([, ids]) => ids)
      .filter((id) => kept.some((c) => c.id === id))
      .slice(0, limit - 1)
  );
  for (const c of kept) if (pinned.has(c.id)) c.legs = [...c.legs, 'companion'];
  // A denial a person confirmed, or one brought in to dispute an answer, leads; the rest follow the score, and an
  // exception follows the memory it qualifies.
  const leads = (c: Candidate) => c.row.kind === 'denial' && (c.row.authority === 'user_confirmed' || pinned.has(c.id));
  const ranked = mmrSelect(kept, 0.7, limit - pinned.size, pinned).sort(
    (a, b) =>
      Number(leads(b)) - Number(leads(a)) ||
      b.score - a.score ||
      Number(b.row.authority === 'user_confirmed') - Number(a.row.authority === 'user_confirmed') ||
      a.id - b.id
  );
  const kindOf = new Map(ranked.map((c) => [c.id, c.row.kind]));
  const qualified = new Map<number, number>();
  for (const [seed, ids] of perSeed)
    for (const id of ids)
      if (kindOf.get(id) === 'exception' && kindOf.has(seed) && kindOf.get(seed) !== 'exception' && !qualified.has(id))
        qualified.set(id, seed);
  const chosen = ranked.filter((c) => !qualified.has(c.id)).flatMap((c) => [c, ...ranked.filter((e) => qualified.get(e.id) === c.id)]);
  if (chosen.length) confidence = chosen.some((c) => strongly(c, units, vectorScore.get(c.id) ?? 0)) ? 'strong' : 'weak';

  const remaining = Math.max(0, limit - chosen.length);
  const past = history && remaining > 0 ? await pastVersions(env.DB, user, { ...options, asOf }, now, query, pool) : [];
  const older = past
    .map((p) => ({ past: p, c: candidate(asRevision(p)) }))
    .filter(({ c }) => relevant(c) || direct.has(c.id))
    .sort((a, b) => b.c.score - a.c.score || b.past.revision - a.past.revision)
    .slice(0, remaining)
    .map(({ past }) => past);
  if (!chosen.length && older.length) confidence = 'weak';
  // A digest restates its members, so it is no evidence of its own.
  for (const row of [...chosen.map((c) => c.row), ...older]) if (!isDigest(row)) fingerprints.set(row.id, row.source_fingerprint);
  const [views, pastViews] = await Promise.all([
    withLinks(
      env.DB,
      user,
      chosen.map((c) => c.row)
    ),
    withLinks(env.DB, user, older.map(asRevision)),
  ]);
  const legsOf = new Map(chosen.map((c) => [c.id, c.legs]));
  const annotated = annotate(views, hops, legsOf);
  const stats = new Map<string, { found: number; kept: number }>();
  for (const arm of arms) stats.set(arm.name, { found: arm.ids.length, kept: 0 });
  for (const legs of legsOf.values()) for (const leg of legs) if (stats.has(leg)) stats.get(leg)!.kept++;
  if (strategy !== 'hybrid') stats.set(`route_${strategy}`, { found: 1, kept: Number(chosen.length > 0) });
  await Promise.all([
    quietly('leg stats', recordLegStats(env.DB, stats)),
    quietly(
      'search budget',
      taken?.then((t) => t && settleSearchBudget(env.DB, t))
    ),
  ]);
  return result([
    ...annotated,
    ...pastViews.map((view, i) => ({ ...view, version: older[i].revision, current_version: older[i].version, historical: true })),
  ]);
}

/** Earlier versions of candidates, or of memories whose earlier text holds the question, as they read then. */
async function pastVersions(db: D1Database, user: AuthUser, options: RecallOptions, now: string, query: string, ids: number[]) {
  return orm(db).all<MemoryRecord & Revision>(sql`
    SELECT sm.*, r.version AS revision, r.status AS r_status, r.title AS r_title, r.body AS r_body, r.applies_to AS r_applies_to,
      r.source_section AS r_source_section, r.source_wiki_version AS r_source_wiki_version, r.effective_from AS r_effective_from,
      r.expires_at AS r_expires_at, ${RECORD(user)}
    JOIN shared_memory_revisions r ON r.memory_id = sm.id
    WHERE ${audience(user)} ${filterSql(options)} AND sm.status IN ('approved', 'superseded') AND r.status IN ('approved', 'superseded')
    AND ${revisionVisible(user)}
    AND ${
      options.asOf
        ? sql`r.created_at <= ${options.asOf} AND (r.effective_from IS NULL OR r.effective_from <= ${options.asOf}) AND (r.expires_at IS NULL OR r.expires_at > ${options.asOf})`
        : sql`(r.version < sm.version OR sm.status = 'superseded' OR sm.expires_at <= ${now})`
    }
    AND (sm.id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
      OR instr(r.title || char(10) || r.body || char(10) || r.applies_to, ${query}) > 0)
    ORDER BY sm.kind = 'denial' DESC, sm.authority = 'user_confirmed' DESC, r.version DESC LIMIT 50`);
}

/**
 * Why each memory was found and what disputes it, read only from memories in the answer: the legs that found it, the
 * denials and exceptions that contradict it or share its source or entity, and every contradiction either way.
 */
function annotate(views: MemoryView[], hops: Neighbor[], legsOf: Map<number, string[]>) {
  const shown = new Map(views.map((v) => [v.id, v]));
  const conflicts = new Map<number, Set<number>>(views.map((v) => [v.id, new Set()]));
  const deniedBy = new Map<number, Set<number>>(views.map((v) => [v.id, new Set()]));
  const pair = (a: number, b: number) => {
    conflicts.get(a)?.add(b);
    conflicts.get(b)?.add(a);
  };
  for (const v of views)
    for (const l of v.links)
      if (l.target_type === 'memory' && l.relation === 'contradicts' && shown.has(l.target_id)) pair(v.id, l.target_id);
  for (const h of hops) {
    if (!shown.has(h.id) || !shown.has(h.seed)) continue;
    if (h.relation === 'contradicts') pair(h.id, h.seed);
    const denial = h.kind === 'denial' || h.kind === 'exception';
    if (denial && (h.relation === 'contradicts' ? h.dir === 'in' : h.dir === 'source' || h.dir === 'entity'))
      deniedBy.get(h.seed)?.add(h.id);
  }
  for (const v of views) {
    if (v.kind !== 'denial' && v.kind !== 'exception') continue;
    for (const other of conflicts.get(v.id) ?? []) if (shown.get(other)?.kind !== v.kind) deniedBy.get(other)?.add(v.id);
  }
  return views.map((v) => ({
    ...v,
    match_legs: legsOf.get(v.id) ?? [],
    denied_by: [...deniedBy.get(v.id)!].sort((a, b) => a - b),
    conflicts: [...conflicts.get(v.id)!].sort((a, b) => a - b),
    evidence_strength: {
      authority: v.authority,
      independent_evidence:
        v.sources.length || Number(v.source_issue_id !== null || v.source_wiki_id !== null || v.source_document_id !== null),
      stale: v.wiki_stale || v.sources.some((s) => s.stale),
      conflict: conflicts.get(v.id)!.size > 0 || deniedBy.get(v.id)!.size > 0,
    },
  }));
}

/** Counts per UTC day how many candidates each leg found and how many reached the answer. Nothing else is kept. */
async function recordLegStats(db: D1Database, stats: Map<string, { found: number; kept: number }>) {
  const rows = [...stats].filter(([, s]) => s.found > 0).map(([leg, s]) => ({ leg, ...s }));
  if (!rows.length) return;
  await db
    .prepare(
      `INSERT INTO brain_leg_stats (day, leg, found, kept)
       SELECT date('now'), json_extract(value, '$.leg'), json_extract(value, '$.found'), json_extract(value, '$.kept') FROM json_each(?) WHERE 1
       ON CONFLICT(day, leg) DO UPDATE SET found = found + excluded.found, kept = kept + excluded.kept`
    )
    .bind(JSON.stringify(rows))
    .run();
}
