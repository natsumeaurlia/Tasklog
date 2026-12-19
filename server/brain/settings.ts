import { memberTerms, type PrivacyTerms } from '../../spec/redact.ts';
import type { Env } from '../types.ts';

export type BrainEnv = Pick<Env, 'DB' | 'AI_SEARCH' | 'AGENT_MEMORY' | 'VECTORIZE'> & { STORAGE?: Env['STORAGE']; AI?: Env['AI'] };

export interface BrainSettings {
  enabled: boolean;
  ai: boolean;
  vector: boolean;
  agentMemory: boolean;
  consentAt: string | null;
  consentGeneration: number;
  dailyCalls: number;
  dailyTokens: number;
  paused: boolean;
  pausedUntil: string | null;
  pauseReason: string;
  privateTerms: string[];
  searchDailyCalls: number;
  searchDailyTokens: number;
  rerankMode: RerankMode;
  rerankPausedUntil: string | null;
  rerankFailures: number;
  consolidation: boolean;
}

export const RERANK_MODES = ['off', 'auto', 'on'] as const;
export type RerankMode = (typeof RERANK_MODES)[number];

interface Row {
  brain_enabled: number;
  brain_ai_enabled: number;
  brain_vector_enabled: number;
  brain_agent_memory_enabled: number;
  brain_consent_at: string | null;
  brain_consent_generation: number;
  brain_daily_calls: number;
  brain_daily_tokens: number;
  brain_paused: number;
  brain_paused_until: string | null;
  brain_pause_reason: string;
  brain_private_terms: string;
  brain_search_daily_calls: number;
  brain_search_daily_tokens: number;
  brain_rerank_mode: string;
  brain_rerank_paused_until: string | null;
  brain_rerank_failures: number;
  brain_consolidation_enabled: number;
}

const OFF: Row = {
  brain_enabled: 0,
  brain_ai_enabled: 0,
  brain_vector_enabled: 0,
  brain_agent_memory_enabled: 0,
  brain_consent_at: null,
  brain_consent_generation: 0,
  brain_daily_calls: 200,
  brain_daily_tokens: 200000,
  brain_paused: 0,
  brain_paused_until: null,
  brain_pause_reason: '',
  brain_private_terms: '',
  brain_search_daily_calls: 1000,
  brain_search_daily_tokens: 2_000_000,
  brain_rerank_mode: 'off',
  brain_rerank_paused_until: null,
  brain_rerank_failures: 0,
  brain_consolidation_enabled: 1,
};

export async function brainSettings(db: D1Database): Promise<BrainSettings> {
  const row =
    (await db
      .prepare(
        `SELECT brain_enabled, brain_ai_enabled, brain_vector_enabled, brain_agent_memory_enabled, brain_consent_at,
          brain_consent_generation, brain_daily_calls, brain_daily_tokens, brain_paused, brain_paused_until,
          brain_pause_reason, brain_private_terms, brain_search_daily_calls, brain_search_daily_tokens, brain_rerank_mode,
          brain_rerank_paused_until, brain_rerank_failures, brain_consolidation_enabled FROM org_settings WHERE id = 1`
      )
      .first<Row>()) ?? OFF;
  return {
    enabled: row.brain_enabled === 1,
    ai: row.brain_ai_enabled === 1,
    vector: row.brain_vector_enabled === 1,
    agentMemory: row.brain_agent_memory_enabled === 1,
    consentAt: row.brain_consent_at,
    consentGeneration: row.brain_consent_generation,
    dailyCalls: row.brain_daily_calls,
    dailyTokens: row.brain_daily_tokens,
    paused: row.brain_paused === 1,
    pausedUntil: row.brain_paused_until,
    pauseReason: row.brain_pause_reason,
    privateTerms: row.brain_private_terms
      .split('\n')
      .map((t) => t.trim())
      .filter(Boolean),
    searchDailyCalls: row.brain_search_daily_calls,
    searchDailyTokens: row.brain_search_daily_tokens,
    rerankMode: RERANK_MODES.find((m) => m === row.brain_rerank_mode) ?? 'off',
    rerankPausedUntil: row.brain_rerank_paused_until,
    rerankFailures: row.brain_rerank_failures,
    consolidation: row.brain_consolidation_enabled === 1,
  };
}

export type External = 'ai' | 'vector' | 'agent_memory' | 'ai_search';
export type ExternalBlock = 'not_bound' | 'off' | 'stopped' | 'quota';

const nowText = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

/** Why an external service is not used right now, or null when it may be. Every one needs the administrator's consent. */
export function externalBlock(env: BrainEnv, s: BrainSettings, kind: External, aiSearchEnabled = false): ExternalBlock | null {
  const bound =
    kind === 'ai'
      ? !!env.AI
      : kind === 'vector'
        ? !!env.AI && !!env.VECTORIZE
        : kind === 'agent_memory'
          ? !!env.AGENT_MEMORY
          : !!env.AI_SEARCH;
  const on = kind === 'ai' ? s.ai : kind === 'vector' ? s.vector : kind === 'agent_memory' ? s.agentMemory : aiSearchEnabled;
  if (!bound) return 'not_bound';
  if (!on || !s.consentAt) return 'off';
  if (s.paused) return 'stopped';
  if (s.pausedUntil && s.pausedUntil > nowText()) return 'quota';
  return null;
}

export const externalReady = (env: BrainEnv, s: BrainSettings, kind: External, aiSearchEnabled = false) =>
  externalBlock(env, s, kind, aiSearchEnabled) === null;

const today = () => new Date().toISOString().slice(0, 10);

export interface BudgetReservation {
  ok: boolean;
  day: string;
  reserved: number;
}

/**
 * Atomically reserves one call and the estimated tokens for `today` before invoking an external model.
 * Concurrent callers see the updated totals immediately, preventing budget overruns.
 */
export async function takeCall(db: D1Database, s: BrainSettings, reserveTokens = 0): Promise<BudgetReservation> {
  const day = today();
  const reserved = Math.max(0, Math.round(reserveTokens));
  const tokenCond = reserved > 0 ? 'tokens + ? <= ?' : 'tokens < ?';
  const binds = reserved > 0 ? [reserved, day, s.dailyCalls, reserved, s.dailyTokens] : [0, day, s.dailyCalls, s.dailyTokens];
  const [, taken] = await db.batch([
    db.prepare('INSERT OR IGNORE INTO brain_budget (day) VALUES (?)').bind(day),
    db
      .prepare(
        `UPDATE brain_budget SET calls = calls + 1, tokens = tokens + ? WHERE day = ? AND calls < ? AND ${tokenCond} RETURNING calls`
      )
      .bind(...binds),
  ]);
  return { ok: taken.results.length > 0, day, reserved: taken.results.length > 0 ? reserved : 0 };
}

/** Adjusts the reserved token count on the exact UTC day the call was reserved on, once actual usage is known. */
export async function settleTokens(db: D1Database, day: string, reserved: number, actual: number, microUsd = 0) {
  const delta = Math.max(0, Math.round(actual)) - Math.max(0, Math.round(reserved));
  if (delta === 0 && microUsd <= 0) return;
  await db
    .prepare('UPDATE brain_budget SET tokens = MAX(0, tokens + ?), estimated_micro_usd = estimated_micro_usd + ? WHERE day = ?')
    .bind(delta, Math.max(0, Math.round(microUsd)), day)
    .run();
}

/** One search's reservation, taken once before any external call of that search and settled after the last one. */
export interface SearchTicket {
  day: string;
  reserved: number;
  tokens: number;
  microUsd: number;
  settings: BrainSettings;
}

/**
 * Reserves one search and its estimated tokens against the search budget, which background work never spends, so a busy
 * day of questions cannot stop taking in knowledge and the other way round.
 */
export async function takeSearchBudget(db: D1Database, s: BrainSettings, reserveTokens: number): Promise<SearchTicket | null> {
  const day = today();
  const reserved = Math.max(0, Math.round(reserveTokens));
  const [, taken] = await db.batch([
    db.prepare('INSERT OR IGNORE INTO brain_budget (day) VALUES (?)').bind(day),
    db
      .prepare(
        `UPDATE brain_budget SET search_calls = search_calls + 1, search_tokens = search_tokens + ?
         WHERE day = ? AND search_calls < ? AND search_tokens + ? <= ? RETURNING search_calls`
      )
      .bind(reserved, day, s.searchDailyCalls, reserved, s.searchDailyTokens),
  ]);
  return taken.results.length ? { day, reserved, tokens: 0, microUsd: 0, settings: s } : null;
}

export async function settleSearchBudget(db: D1Database, ticket: SearchTicket) {
  const delta = Math.round(ticket.tokens) - ticket.reserved;
  if (delta === 0 && ticket.microUsd <= 0) return;
  await db
    .prepare(
      'UPDATE brain_budget SET search_tokens = MAX(0, search_tokens + ?), estimated_micro_usd = estimated_micro_usd + ? WHERE day = ?'
    )
    .bind(delta, Math.max(0, Math.round(ticket.microUsd)), ticket.day)
    .run();
}

/** One search in today's counters, never its question or its user. A lost count never fails the search. */
export async function countSearch(db: D1Database, outcome: { empty?: boolean; fallback?: boolean; error?: boolean }) {
  await db
    .prepare(
      `INSERT INTO brain_budget (day, search_total, search_fallback, search_empty, search_error) VALUES (?, 1, ?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET search_total = search_total + 1, search_fallback = search_fallback + excluded.search_fallback,
         search_empty = search_empty + excluded.search_empty, search_error = search_error + excluded.search_error`
    )
    .bind(today(), Number(!!outcome.fallback), Number(!!outcome.empty), Number(!!outcome.error))
    .run()
    .catch((err: unknown) => console.error('Tasklog Brain search count failed:', err));
}

export async function budgetToday(db: D1Database) {
  return (
    (await db
      .prepare('SELECT calls, tokens, search_calls, search_tokens, estimated_micro_usd FROM brain_budget WHERE day = ?')
      .bind(today())
      .first<{ calls: number; tokens: number; search_calls: number; search_tokens: number; estimated_micro_usd: number }>()) ?? {
      calls: 0,
      tokens: 0,
      search_calls: 0,
      search_tokens: 0,
      estimated_micro_usd: 0,
    }
  );
}

/** The provider said the free allocation or the plan is used up: external calls stop until the next UTC day. */
export async function pauseForQuota(db: D1Database, reason: string) {
  const tomorrow = new Date();
  tomorrow.setUTCHours(24, 0, 0, 0);
  await db
    .prepare('UPDATE org_settings SET brain_paused_until = ?, brain_pause_reason = ? WHERE id = 1')
    .bind(tomorrow.toISOString().replace('T', ' ').slice(0, 19), reason.slice(0, 200))
    .run();
}

/**
 * Reads fresh member names/handles/addresses and admin private terms directly from D1 so updates take effect
 * immediately across every Worker isolate with no stale cache window.
 */
export async function privacyTerms(db: D1Database, settings?: BrainSettings): Promise<PrivacyTerms> {
  const [people, s] = await Promise.all([
    db.prepare('SELECT name, user_id AS handle, email FROM users').all<{ name: string; handle: string; email: string }>(),
    settings ? Promise.resolve(settings) : brainSettings(db),
  ]);
  return { members: memberTerms(people.results), private: s.privateTerms };
}

/** Kept for callers that explicitly signal privacy-term updates. */
export function forgetPrivacyTerms() {}
