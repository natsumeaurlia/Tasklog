import { memberTerms, type PrivacyTerms } from '../../spec/redact.ts';
import type { Env } from '../types.ts';

export type BrainEnv = Pick<Env, 'DB' | 'AI_SEARCH' | 'AGENT_MEMORY' | 'VECTORIZE'> & { STORAGE?: Env['STORAGE']; AI?: Env['AI'] };

export interface BrainSettings {
  enabled: boolean;
  ai: boolean;
  vector: boolean;
  agentMemory: boolean;
  consentAt: string | null;
  dailyCalls: number;
  dailyTokens: number;
  paused: boolean;
  pausedUntil: string | null;
  pauseReason: string;
  privateTerms: string[];
}

interface Row {
  brain_enabled: number;
  brain_ai_enabled: number;
  brain_vector_enabled: number;
  brain_agent_memory_enabled: number;
  brain_consent_at: string | null;
  brain_daily_calls: number;
  brain_daily_tokens: number;
  brain_paused: number;
  brain_paused_until: string | null;
  brain_pause_reason: string;
  brain_private_terms: string;
}

const OFF: Row = {
  brain_enabled: 0,
  brain_ai_enabled: 0,
  brain_vector_enabled: 0,
  brain_agent_memory_enabled: 0,
  brain_consent_at: null,
  brain_daily_calls: 200,
  brain_daily_tokens: 200000,
  brain_paused: 0,
  brain_paused_until: null,
  brain_pause_reason: '',
  brain_private_terms: '',
};

export async function brainSettings(db: D1Database): Promise<BrainSettings> {
  const row =
    (await db
      .prepare(
        `SELECT brain_enabled, brain_ai_enabled, brain_vector_enabled, brain_agent_memory_enabled, brain_consent_at, brain_daily_calls,
          brain_daily_tokens, brain_paused, brain_paused_until, brain_pause_reason, brain_private_terms FROM org_settings WHERE id = 1`
      )
      .first<Row>()) ?? OFF;
  return {
    enabled: row.brain_enabled === 1,
    ai: row.brain_ai_enabled === 1,
    vector: row.brain_vector_enabled === 1,
    agentMemory: row.brain_agent_memory_enabled === 1,
    consentAt: row.brain_consent_at,
    dailyCalls: row.brain_daily_calls,
    dailyTokens: row.brain_daily_tokens,
    paused: row.brain_paused === 1,
    pausedUntil: row.brain_paused_until,
    pauseReason: row.brain_pause_reason,
    privateTerms: row.brain_private_terms
      .split('\n')
      .map((t) => t.trim())
      .filter(Boolean),
  };
}

export type External = 'ai' | 'vector' | 'agent_memory';

const nowText = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

/** Why an external service is not used right now, or null when it may be. Every one needs the administrator's consent. */
export function externalBlock(env: BrainEnv, s: BrainSettings, kind: External): string | null {
  const bound = kind === 'ai' ? !!env.AI : kind === 'vector' ? !!env.AI && !!env.VECTORIZE : !!env.AGENT_MEMORY;
  const on = kind === 'ai' ? s.ai : kind === 'vector' ? s.vector : s.agentMemory;
  if (!bound) return 'not_bound';
  if (!on || !s.consentAt) return 'off';
  if (s.paused) return 'stopped';
  if (s.pausedUntil && s.pausedUntil > nowText()) return 'quota';
  return null;
}

export const externalReady = (env: BrainEnv, s: BrainSettings, kind: External) => externalBlock(env, s, kind) === null;

const today = () => new Date().toISOString().slice(0, 10);

/** Takes one call from today's budget, or answers false when the day's calls or tokens are used up. */
export async function takeCall(db: D1Database, s: BrainSettings): Promise<boolean> {
  const day = today();
  const [, taken] = await db.batch([
    db.prepare('INSERT OR IGNORE INTO brain_budget (day) VALUES (?)').bind(day),
    db
      .prepare('UPDATE brain_budget SET calls = calls + 1 WHERE day = ? AND calls < ? AND tokens < ? RETURNING calls')
      .bind(day, s.dailyCalls, s.dailyTokens),
  ]);
  return taken.results.length > 0;
}

export async function addTokens(db: D1Database, tokens: number) {
  if (tokens > 0) await db.prepare('UPDATE brain_budget SET tokens = tokens + ? WHERE day = ?').bind(Math.round(tokens), today()).run();
}

export async function budgetToday(db: D1Database) {
  return (
    (await db.prepare('SELECT calls, tokens FROM brain_budget WHERE day = ?').bind(today()).first<{ calls: number; tokens: number }>()) ?? {
      calls: 0,
      tokens: 0,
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

let cachedTerms: { at: number; db: D1Database; terms: PrivacyTerms } | null = null;

/** The names, handles and addresses of everyone in the space, and the administrator's private words, for redaction. */
export async function privacyTerms(db: D1Database): Promise<PrivacyTerms> {
  if (cachedTerms && cachedTerms.db === db && Date.now() - cachedTerms.at < 60_000) return cachedTerms.terms;
  const [people, s] = await Promise.all([
    db.prepare('SELECT name, user_id AS handle, email FROM users').all<{ name: string; handle: string; email: string }>(),
    brainSettings(db),
  ]);
  const terms = { members: memberTerms(people.results), private: s.privateTerms };
  cachedTerms = { at: Date.now(), db, terms };
  return terms;
}

/** Forget the cached words after an administrator changes them or a member joins. */
export function forgetPrivacyTerms() {
  cachedTerms = null;
}
