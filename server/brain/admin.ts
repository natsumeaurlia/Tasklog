import { sql } from 'drizzle-orm';
import { flushKeys, idValue, MemoryError, projectIdOf, type MemoryEnv } from '../memory.ts';
import { nowSql } from '../http.ts';
import { orm } from '../orm.ts';
import type { AuthUser, RequestBody } from '../types.ts';
import { pendingEdges } from './consolidation.ts';
import { failedTaskProposals, pendingTaskProposals } from './dreaming.ts';
import { pruneEntities } from './entities.ts';
import { queueBackfill } from './ingest.ts';
import { deleteTargets, MAX_DELETE_ATTEMPTS, queueStatus, runBrainQueue } from './queue.ts';
import { VALID_EDGE } from './recall.ts';
import { brainSettings, budgetToday, externalBlock, forgetPrivacyTerms, RERANK_MODES, type External, type RerankMode } from './settings.ts';

const LEVELS = [0, 1, 2] as const;
const SOURCE_KINDS = ['issues', 'wikis', 'documents'] as const;
const SWITCHES = {
  ai_enabled: 'brain_ai_enabled',
  vector_enabled: 'brain_vector_enabled',
  agent_memory_enabled: 'brain_agent_memory_enabled',
} as const;
const LIMITS = {
  daily_calls: ['brain_daily_calls', 100_000],
  daily_tokens: ['brain_daily_tokens', 50_000_000],
  search_daily_calls: ['brain_search_daily_calls', 1_000_000],
  search_daily_tokens: ['brain_search_daily_tokens', 500_000_000],
} as const;

interface ProjectLevels {
  project_id: number;
  project_key: string;
  name: string;
  issues: number;
  wikis: number;
  documents: number;
}

const WEEK = sql`date('now', '-6 days')`;
const rate = (n: number, of: number) => (of ? Math.round((n / of) * 1000) / 1000 : null);

/**
 * How retrieval has gone over the last 7 days, from counters alone: searches answered from D1 because an outside
 * service failed or was held back, with no answer, or failed; memories used per memory shown; approved memories with an
 * outdated original or a contradiction; how long the oldest job that could run now has waited; and deletes that used up
 * their attempts. A rate is null with nothing to divide by.
 */
async function health(env: MemoryEnv) {
  const db = env.DB;
  const [[searches], [usage], [memories], [queue]] = await Promise.all([
    orm(db).all<{ total: number; fallback: number; empty: number; error: number }>(sql`SELECT COALESCE(SUM(search_total), 0) AS total,
      COALESCE(SUM(search_fallback), 0) AS fallback, COALESCE(SUM(search_empty), 0) AS empty, COALESCE(SUM(search_error), 0) AS error
      FROM brain_budget WHERE day >= ${WEEK}`),
    orm(db).all<{ used: number; retrieved: number }>(sql`SELECT COALESCE(SUM(CASE WHEN event = 'used' THEN count END), 0) AS used,
      COALESCE(SUM(CASE WHEN event = 'retrieved' THEN count END), 0) AS retrieved
      FROM brain_usage WHERE target_type = 'memory' AND day >= ${WEEK}`),
    orm(db).all<{ approved: number; stale: number; conflicted: number }>(sql`
      WITH approved AS (SELECT id FROM shared_memories WHERE status = 'approved'),
      pairs AS (
        SELECT memory_id AS a, target_id AS b FROM shared_memory_links WHERE target_type = 'memory' AND relation = 'contradicts'
        UNION ALL SELECT e.memory_id, e.target_id FROM brain_edges e WHERE e.relation = 'contradicts' AND ${VALID_EDGE}),
      conflicted AS (SELECT a AS id FROM pairs WHERE b IN (SELECT id FROM approved) UNION SELECT b FROM pairs WHERE a IN (SELECT id FROM approved))
      SELECT (SELECT COUNT(*) FROM approved) AS approved,
        (SELECT COUNT(*) FROM conflicted WHERE id IN (SELECT id FROM approved)) AS conflicted,
        (SELECT COUNT(*) FROM shared_memories sm WHERE sm.status = 'approved' AND (
          EXISTS (SELECT 1 FROM wikis w WHERE w.id = sm.source_wiki_id AND w.version > sm.source_wiki_version)
          OR EXISTS (SELECT 1 FROM brain_sources bs
            LEFT JOIN issues i ON bs.source_type = 'issue' AND i.id = bs.source_id
            LEFT JOIN issue_comments c ON bs.source_type = 'comment' AND c.id = bs.source_id
            LEFT JOIN wikis w ON bs.source_type = 'wiki' AND w.id = bs.source_id
            LEFT JOIN documents d ON bs.source_type = 'document' AND d.id = bs.source_id
            WHERE bs.memory_id = sm.id
              AND bs.source_version <> COALESCE(i.updated_at, c.updated_at, CAST(w.version AS TEXT), d.updated_at, bs.source_version)))) AS stale`),
    orm(db).all<{ lag: number; exhausted: number }>(sql`SELECT
      COALESCE(CAST((julianday('now') - julianday(MIN(created_at))) * 86400 AS INTEGER), 0) AS lag,
      (SELECT COUNT(*) FROM brain_external_deletes WHERE attempts >= ${MAX_DELETE_ATTEMPTS}) AS exhausted
      FROM (SELECT created_at FROM brain_queue WHERE (state = 'pending' AND run_after <= datetime('now')) OR state = 'running'
        UNION ALL SELECT created_at FROM brain_external_deletes WHERE attempts < ${MAX_DELETE_ATTEMPTS} AND run_after <= datetime('now')
          AND target IN (SELECT value FROM json_each(${JSON.stringify(deleteTargets(env))})))`),
  ]);
  return {
    fallback_rate: rate(searches.fallback, searches.total),
    empty_result_rate: rate(searches.empty, searches.total),
    retrieval_error_rate: rate(searches.error, searches.total),
    // Several people may report one shown memory as used, so the rate stops at 1 and the counts come as they are.
    usefulness_rate: rate(Math.min(usage.used, usage.retrieved), usage.retrieved),
    used_count: usage.used,
    retrieved_count: usage.retrieved,
    staleness_rate: rate(memories.stale, memories.approved),
    conflict_rate: rate(memories.conflicted, memories.approved),
    write_queue_lag_seconds: Math.max(0, queue.lag),
    exhausted_external_deletes: queue.exhausted,
  };
}

/** Everything the settings screen shows: the switches, whether each service is bound and usable, today's budget, and the queue. */
export async function brainOverview(env: MemoryEnv, user: AuthUser) {
  const db = env.DB;
  const s = await brainSettings(db);
  const [budget, queue, projects, counts, consent, legs, edges, retrieval, tasks, failed] = await Promise.all([
    budgetToday(db),
    queueStatus(db),
    db
      .prepare(
        `SELECT p.id AS project_id, p.project_key, p.name, COALESCE(b.issues, 0) AS issues, COALESCE(b.wikis, 0) AS wikis,
          COALESCE(b.documents, 0) AS documents FROM projects p LEFT JOIN brain_project_settings b ON b.project_id = p.id
         WHERE p.importing = 0 ORDER BY p.project_key`
      )
      .all<ProjectLevels>(),
    db
      .prepare(
        `SELECT origin, status, privacy_state, COUNT(*) AS n FROM shared_memories WHERE origin IN ('source', 'ai') GROUP BY origin, status, privacy_state`
      )
      .all<{ origin: string; status: string; privacy_state: string; n: number }>(),
    db
      .prepare('SELECT u.name FROM org_settings o LEFT JOIN users u ON u.id = o.brain_consent_by WHERE o.id = 1')
      .first<{ name: string | null }>(),
    db
      .prepare(
        `SELECT leg, SUM(found) AS found, SUM(kept) AS kept FROM brain_leg_stats WHERE day >= date('now', '-6 days') GROUP BY leg ORDER BY leg`
      )
      .all<{ leg: string; found: number; kept: number }>(),
    pendingEdges(db, user),
    health(env),
    pendingTaskProposals(db, user),
    failedTaskProposals(db),
  ]);
  const external = (kind: External) => ({ ready: externalBlock(env, s, kind) === null, block: externalBlock(env, s, kind) });
  return {
    settings: {
      enabled: s.enabled,
      ai_enabled: s.ai,
      vector_enabled: s.vector,
      agent_memory_enabled: s.agentMemory,
      consent_at: s.consentAt,
      consent_by: s.consentAt ? (consent?.name ?? null) : null,
      daily_calls: s.dailyCalls,
      daily_tokens: s.dailyTokens,
      search_daily_calls: s.searchDailyCalls,
      search_daily_tokens: s.searchDailyTokens,
      rerank_mode: s.rerankMode,
      rerank_paused_until: s.rerankPausedUntil,
      consolidation_enabled: s.consolidation,
      paused: s.paused,
      paused_until: s.pausedUntil,
      pause_reason: s.pauseReason,
      private_terms: s.privateTerms.join('\n'),
    },
    bound: { ai: !!env.AI, vector: !!env.VECTORIZE, agent_memory: !!env.AGENT_MEMORY, ai_search: !!env.AI_SEARCH, storage: !!env.STORAGE },
    external: { ai: external('ai'), vector: external('vector'), agent_memory: external('agent_memory') },
    budget,
    queue,
    projects: projects.results,
    knowledge: counts.results,
    leg_stats: legs.results,
    pending_edges: edges,
    task_proposals: tasks,
    failed_task_proposals: failed,
    health: retrieval,
  };
}

function flag(body: RequestBody, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new MemoryError(`${key} は true か false で指定してください`);
  return value;
}

function count(body: RequestBody, key: string, max: number): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new MemoryError(`${key} は 0 から ${max} までの整数で指定してください`);
  }
  return value;
}

/**
 * Changes the switches. An external service is turned on only with the administrator's consent, given in this request or
 * before; withdrawing the consent or turning a service off removes the copies already sent, through the deletion queue.
 * Turning Vectorize or Agent Memory on queues existing approved memories for synchronization.
 */
export async function updateBrain(env: MemoryEnv, user: AuthUser, body: RequestBody) {
  const db = env.DB;
  const s = await brainSettings(db);
  const consent = flag(body, 'consent');
  const sets: string[] = [];
  const binds: unknown[] = [];
  const set = (column: string, value: unknown) => {
    sets.push(`${column} = ?`);
    binds.push(value);
  };
  const enabled = flag(body, 'enabled');
  if (enabled !== undefined) set('brain_enabled', enabled ? 1 : 0);
  const next = { ai_enabled: s.ai, vector_enabled: s.vector, agent_memory_enabled: s.agentMemory };
  for (const key of Object.keys(SWITCHES) as (keyof typeof SWITCHES)[]) {
    const value = consent === false ? false : flag(body, key);
    if (value === undefined) continue;
    next[key] = value;
    set(SWITCHES[key], value ? 1 : 0);
  }
  const consented = consent === true || (consent === undefined && !!s.consentAt);
  if (!consented && (next.ai_enabled || next.vector_enabled || next.agent_memory_enabled)) {
    throw new MemoryError('外部サービスを使うには、送信内容と費用への同意（consent: true）が必要です', 409, 'CONSENT_REQUIRED');
  }
  if (consent === true && !s.consentAt) {
    set('brain_consent_at', nowSql());
    set('brain_consent_by', user.id);
    sets.push('brain_consent_generation = brain_consent_generation + 1');
  }
  if (consent === false) {
    set('brain_consent_at', null);
    set('brain_consent_by', null);
    sets.push('brain_consent_generation = brain_consent_generation + 1');
  }
  for (const [key, [column, max]] of Object.entries(LIMITS)) {
    const value = count(body, key, max);
    if (value !== undefined) set(column, value);
  }
  if (body.rerank_mode !== undefined) {
    if (!RERANK_MODES.includes(body.rerank_mode as RerankMode))
      throw new MemoryError(`rerank_mode は ${RERANK_MODES.join(' / ')} のいずれかで指定してください`);
    set('brain_rerank_mode', body.rerank_mode);
    set('brain_rerank_paused_until', null);
    set('brain_rerank_failures', 0);
  }
  const consolidation = flag(body, 'consolidation_enabled');
  if (consolidation !== undefined) set('brain_consolidation_enabled', consolidation ? 1 : 0);
  const paused = flag(body, 'paused');
  if (paused !== undefined) {
    set('brain_paused', paused ? 1 : 0);
    if (!paused) {
      set('brain_paused_until', null);
      set('brain_pause_reason', '');
    }
  }
  if (body.private_terms !== undefined) {
    if (typeof body.private_terms !== 'string' || body.private_terms.length > 4000) {
      throw new MemoryError('private_terms は 4000 文字までの文字列で指定してください');
    }
    set('brain_private_terms', body.private_terms);
  }
  if (!sets.length) throw new MemoryError('変更する項目を指定してください');

  const removals: D1PreparedStatement[] = [];
  if (consent === false) {
    removals.push(
      db.prepare(
        "INSERT OR IGNORE INTO pending_storage_deletes (r2_key) SELECT index_key FROM shared_memories WHERE index_key IS NOT NULL AND origin IN ('source', 'ai') RETURNING r2_key"
      ),
      db.prepare(
        "UPDATE shared_memories SET index_key = NULL, sync_state = 'local_only', sync_error = '外部処理の同意前のため、D1 の外には出していません' WHERE index_key IS NOT NULL AND origin IN ('source', 'ai')"
      )
    );
  }
  if (!next.vector_enabled) removals.push(db.prepare('UPDATE shared_memories SET vector_id = NULL WHERE vector_id IS NOT NULL'));
  if (!next.agent_memory_enabled)
    removals.push(db.prepare('UPDATE shared_memories SET external_memory_id = NULL WHERE external_memory_id IS NOT NULL'));

  const syncNew: D1PreparedStatement[] = [];
  const vectorTurnedOn = consented && next.vector_enabled && (!s.vector || !s.consentAt);
  const agentTurnedOn = consented && next.agent_memory_enabled && (!s.agentMemory || !s.consentAt);
  if (vectorTurnedOn || agentTurnedOn) {
    syncNew.push(
      db
        .prepare(
          `INSERT INTO brain_queue (task, target_type, target_id)
           SELECT 'sync', 'memory', id FROM shared_memories
           WHERE status = 'approved' AND privacy_state <> 'held'
             AND ((? = 1 AND vector_id IS NULL) OR (? = 1 AND external_memory_id IS NULL))
           ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = datetime('now'), generation = generation + 1, state = 'pending', attempts = 0`
        )
        .bind(vectorTurnedOn ? 1 : 0, agentTurnedOn ? 1 : 0)
    );
  }

  const results = await db.batch([
    ...removals,
    db.prepare(`UPDATE org_settings SET ${sets.join(', ')} WHERE id = 1`).bind(...binds),
    ...syncNew,
  ]);
  if (consent === false) await flushKeys(env, results);
  forgetPrivacyTerms();
  if (body.private_terms !== undefined) await pruneEntities(db);
  return brainOverview(env, user);
}

/** Which originals of one project are taken in: 0 none, 1 as candidates a person approves, 2 approved at once. Unspecified fields keep their stored values. */
export async function updateProjectLevels(env: MemoryEnv, user: AuthUser, body: RequestBody) {
  const db = env.DB;
  const projectId = await projectIdOf(db, body.project);
  if (projectId < 0) throw new MemoryError('プロジェクトが見つかりません', 404, 'NOT_FOUND');
  const existing = await db
    .prepare('SELECT issues, wikis, documents FROM brain_project_settings WHERE project_id = ?')
    .bind(projectId)
    .first<{ issues: number; wikis: number; documents: number }>();
  if (!SOURCE_KINDS.some((kind) => body[kind] !== undefined)) {
    throw new MemoryError('issues / wikis / documents のいずれかを指定してください');
  }
  const levels = SOURCE_KINDS.map((kind) => {
    if (body[kind] === undefined) return existing?.[kind] ?? 0;
    const value = body[kind];
    if (!LEVELS.some((l) => l === value)) throw new MemoryError(`${kind} は 0 / 1 / 2 のいずれかで指定してください`);
    return Number(value);
  });
  await db
    .prepare(
      `INSERT INTO brain_project_settings (project_id, issues, wikis, documents, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET issues = excluded.issues, wikis = excluded.wikis, documents = excluded.documents,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`
    )
    .bind(projectId, ...levels, user.id, nowSql())
    .run();
  return brainOverview(env, user);
}

/** Queues what already exists in a project, by the kinds an administrator names, for the scheduled worker to take in. Supports cursor pagination via `after_id`. */
export async function backfill(env: MemoryEnv, body: RequestBody) {
  const db = env.DB;
  const s = await brainSettings(db);
  if (!s.enabled) throw new MemoryError('ナレッジの取り込みを有効にしてから実行してください', 409, 'BRAIN_DISABLED');
  const projectId = await projectIdOf(db, body.project);
  if (projectId < 0) throw new MemoryError('プロジェクトが見つかりません', 404, 'NOT_FOUND');
  const asked = Array.isArray(body.types) ? body.types : [];
  const types = (['issue', 'wiki', 'document'] as const).filter((t) => asked.includes(t));
  if (!types.length) throw new MemoryError('types に issue / wiki / document のいずれかを指定してください');
  const afterId =
    body.after_id === undefined || body.after_id === 0 || body.after_id === '0' ? 0 : (idValue(body.after_id, 'after_id') ?? 0);
  return queueBackfill(db, projectId, types, afterId);
}

/** An administrator runs a short pass now instead of waiting for the next scheduled one. */
export const processNow = (env: MemoryEnv) => runBrainQueue(env, { maxItems: 8, deadlineMs: 12_000 });
