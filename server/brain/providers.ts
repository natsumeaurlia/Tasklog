import { asText } from '../http.ts';
import type { AgentMemoryProfile } from '../types.ts';
import {
  brainSettings,
  externalReady,
  pauseForQuota,
  settleTokens,
  takeCall,
  type BrainEnv,
  type BrainSettings,
  type External,
} from './settings.ts';

/** Workers AI models of Tasklog Knowledge (checked against the Cloudflare model pages, 2026-12-19). */
export const GENERATION_MODEL = '@cf/google/gemma-4-26b-a4b-it';
export const EMBEDDING_MODEL = '@cf/google/embeddinggemma-2';
export const EMBEDDING_DIMENSIONS = 768;

const LIMITS = { generateChars: 12_000, embedChars: 2_000, embedBatch: 16, recallBytes: 1024, idBytes: 64 };
const TIMEOUT_MS = { generate: 25_000, embed: 8_000, vector: 6_000, agentMemory: 8_000 };
const utf8 = new TextEncoder();

/** The service is unavailable for now: the caller keeps its D1 answer and tries again later. */
export class ProviderUnavailable extends Error {
  readonly kind: External;
  readonly reason: 'blocked' | 'budget' | 'quota' | 'failed';
  constructor(kind: External, reason: ProviderUnavailable['reason']) {
    super(`${kind} ${reason}`);
    this.kind = kind;
    this.reason = reason;
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return Promise.reject(new Error('timeout'));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Workers AI error 3036 is the end of the daily free allocation and 5035 a model that needs the paid plan. */
const quotaError = (err: unknown) => /\b(3036|5035)\b|daily free allocation|requires a Workers Paid plan/i.test(String(err));

const boundTimeout = (baseMs: number, budgetMs?: number) => (budgetMs === undefined ? baseMs : Math.min(baseMs, budgetMs));

/**
 * Re-reads fresh settings from D1 right before every external call, reserves budget atomically (calls + estimated tokens),
 * and settles actual token usage on the same UTC day when the call returns.
 */
async function call<T>(
  env: BrainEnv,
  kind: External,
  ms: number,
  work: () => Promise<T>,
  opts: { reserveTokens?: number; actualTokens?: (value: T) => number; budgetMs?: number } = {}
): Promise<T> {
  const effectiveMs = boundTimeout(ms, opts.budgetMs);
  if (effectiveMs <= 0) throw new ProviderUnavailable(kind, 'failed');
  const fresh = await brainSettings(env.DB);
  if (!externalReady(env, fresh, kind)) throw new ProviderUnavailable(kind, 'blocked');
  const reservation = await takeCall(env.DB, fresh, opts.reserveTokens ?? 0);
  if (!reservation.ok) throw new ProviderUnavailable(kind, 'budget');
  try {
    const out = await withTimeout(work(), effectiveMs);
    const actual = opts.actualTokens ? opts.actualTokens(out) : reservation.reserved;
    await settleTokens(env.DB, reservation.day, reservation.reserved, actual);
    return out;
  } catch (err) {
    await settleTokens(env.DB, reservation.day, reservation.reserved, 0).catch(() => {});
    if (quotaError(err)) {
      await pauseForQuota(env.DB, kind === 'agent_memory' ? 'Agent Memory の利用上限' : 'Workers AI の無料枠または契約の上限');
      throw new ProviderUnavailable(kind, 'quota');
    }
    // Only the kind of failure is logged: the request held text from Tasklog.
    console.error(`Tasklog Brain ${kind} call failed:`, err instanceof Error ? err.name : 'error');
    throw new ProviderUnavailable(kind, 'failed');
  }
}

interface ChatCompletion {
  response?: unknown;
  choices?: { message?: { content?: unknown } }[];
  usage?: { total_tokens?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown };
}

const tokensOf = (usage: ChatCompletion['usage']) =>
  typeof usage?.total_tokens === 'number'
    ? usage.total_tokens
    : (Number(usage?.prompt_tokens) || 0) + (Number(usage?.completion_tokens) || 0);

const runModel = (env: BrainEnv, model: string, input: Record<string, unknown>) =>
  (env.AI!.run as (model: string, input: Record<string, unknown>) => Promise<unknown>)(model, input);

/** Rough upper-bound token estimate for Japanese/UTF-8 text before calling a model. */
const estimateTokens = (text: string) => Math.max(1, Math.ceil(text.length * 0.75));

/** One JSON answer from Gemma 4 on Workers AI. Only text that passed the privacy check is ever given. */
export async function generateJson(
  env: BrainEnv,
  _s: BrainSettings,
  system: string,
  user: string,
  maxTokens = 1200,
  budgetMs?: number
): Promise<unknown> {
  const clipped = user.slice(0, LIMITS.generateChars);
  const reserveTokens = estimateTokens(system) + estimateTokens(clipped) + maxTokens;
  const result = await call(
    env,
    'ai',
    TIMEOUT_MS.generate,
    async () =>
      (await runModel(env, GENERATION_MODEL, {
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: clipped },
        ],
        chat_template_kwargs: { enable_thinking: false },
        response_format: { type: 'json_object' },
        temperature: 0.1,
        max_tokens: maxTokens,
      })) as ChatCompletion | null,
    { reserveTokens, actualTokens: (r) => tokensOf(r?.usage), budgetMs }
  );
  const content = result?.choices?.[0]?.message?.content ?? result?.response;
  if (content && typeof content === 'object') return content;
  const text = asText(content).trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

interface EmbeddingResponse {
  data?: { index?: unknown; embedding?: unknown }[];
  usage?: { total_tokens?: unknown; prompt_tokens?: unknown };
}

/**
 * EmbeddingGemma 2 vectors of 768 dimensions. Queries and documents take the task prefixes its model page asks for.
 */
export async function embed(
  env: BrainEnv,
  _s: BrainSettings,
  texts: string[],
  as: 'query' | 'document',
  budgetMs?: number
): Promise<number[][]> {
  const input = texts
    .slice(0, LIMITS.embedBatch)
    .map((t) => (as === 'query' ? `task: search result | query: ${t}` : `title: none | text: ${t}`).slice(0, LIMITS.embedChars));
  const reserveTokens = input.reduce((sum, t) => sum + estimateTokens(t), 0);
  const result = await call(
    env,
    'vector',
    TIMEOUT_MS.embed,
    async () => (await runModel(env, EMBEDDING_MODEL, { input, dimensions: EMBEDDING_DIMENSIONS })) as EmbeddingResponse | null,
    {
      reserveTokens,
      actualTokens: (r) => Number(r?.usage?.total_tokens ?? r?.usage?.prompt_tokens) || 0,
      budgetMs,
    }
  );
  const vectors: number[][] = [];
  for (const [i, item] of (result?.data ?? []).entries()) {
    const at = typeof item.index === 'number' ? item.index : i;
    const values = item.embedding;
    if (Array.isArray(values) && values.length === EMBEDDING_DIMENSIONS && values.every((v) => typeof v === 'number')) vectors[at] = values;
  }
  if (vectors.length !== input.length || vectors.some((v) => !v)) throw new ProviderUnavailable('vector', 'failed');
  return vectors;
}

const fits = (text: string) => utf8.encode(text).length <= LIMITS.idBytes;

export async function upsertVector(
  env: BrainEnv,
  _s: BrainSettings,
  id: string,
  namespace: string,
  values: number[],
  memoryId: number,
  budgetMs?: number
) {
  if (!fits(id) || !fits(namespace)) throw new ProviderUnavailable('vector', 'failed');
  await call(
    env,
    'vector',
    TIMEOUT_MS.vector,
    () => env.VECTORIZE!.upsert([{ id, values, namespace, metadata: { memory_id: memoryId } }]),
    {
      budgetMs,
    }
  );
}

/** Ids of the nearest vectors in one audience's namespace. The caller reads each one again from D1. */
export async function queryVectors(env: BrainEnv, _s: BrainSettings, values: number[], namespace: string): Promise<string[]> {
  const result = (await call(env, 'vector', TIMEOUT_MS.vector, () =>
    env.VECTORIZE!.query(values, { topK: 10, namespace, returnMetadata: 'none' })
  )) as { matches?: { id?: unknown }[] } | null;
  return (result?.matches ?? []).flatMap((m) => (typeof m.id === 'string' && m.id ? [m.id] : []));
}

/** Deletion does not need consent or budget: once a copy exists it is removed even after the service is switched off. */
export async function deleteVectors(env: BrainEnv, ids: string[], budgetMs?: number) {
  if (!env.VECTORIZE || !ids.length) return;
  await withTimeout(env.VECTORIZE.deleteByIds(ids), boundTimeout(TIMEOUT_MS.vector, budgetMs));
}

async function profileOf(env: BrainEnv, scope: string, budgetMs?: number): Promise<AgentMemoryProfile> {
  return withTimeout(Promise.resolve(env.AGENT_MEMORY!.getProfile(scope)), boundTimeout(TIMEOUT_MS.agentMemory, budgetMs));
}

/** Stores one approved version under a session id of its own, so it can be found and deleted by that id. */
export async function rememberInAgentMemory(
  env: BrainEnv,
  _s: BrainSettings,
  scope: string,
  sessionId: string,
  content: string,
  budgetMs?: number
) {
  await call(
    env,
    'agent_memory',
    TIMEOUT_MS.agentMemory,
    async () => {
      const profile = await profileOf(env, scope, budgetMs);
      return profile.remember({ content: content.slice(0, 8000), sessionId });
    },
    { budgetMs }
  );
}

/** Session ids of the candidates Agent Memory found. Its synthesized answer is never used. */
export async function recallFromAgentMemory(env: BrainEnv, _s: BrainSettings, scope: string, query: string): Promise<string[]> {
  if (utf8.encode(query).length > LIMITS.recallBytes) return [];
  const result = (await call(env, 'agent_memory', TIMEOUT_MS.agentMemory, async () => (await profileOf(env, scope)).recall(query))) as {
    candidates?: unknown;
  } | null;
  const candidates = Array.isArray(result?.candidates) ? (result.candidates as { sessionId?: unknown }[]) : [];
  return candidates.flatMap((c) => (typeof c.sessionId === 'string' && c.sessionId ? [c.sessionId] : []));
}

export async function forgetAgentMemorySession(env: BrainEnv, scope: string, sessionId: string, budgetMs?: number) {
  if (!env.AGENT_MEMORY) return;
  await withTimeout(
    (async () => (await profileOf(env, scope, budgetMs)).deleteSession(sessionId))(),
    boundTimeout(TIMEOUT_MS.agentMemory, budgetMs)
  );
}
