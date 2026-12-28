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
  type SearchTicket,
} from './settings.ts';

/** Workers AI models of Tasklog Knowledge (checked against the Cloudflare model pages, 2026-12-19). */
export const GENERATION_MODEL = '@cf/google/gemma-4-26b-a4b-it';
export const EMBEDDING_MODEL = '@cf/google/embeddinggemma-2';
export const EMBEDDING_DIMENSIONS = 768;
export const RERANK_MODEL = '@cf/baai/bge-reranker-base';

const LIMITS = { generateChars: 12_000, embedChars: 2_000, embedBatch: 16, recallBytes: 1024, idBytes: 64, vectorTopK: 20 };
const TIMEOUT_MS = { generate: 25_000, embed: 8_000, vector: 6_000, agentMemory: 8_000, rerank: 800 };

/**
 * Conservative estimates for the daily budget only, in micro USD per token for models and per call for services that
 * do not count tokens. They are set above the published prices so the estimate errs toward stopping early.
 */
const PRICE = {
  [GENERATION_MODEL]: { perToken: 1, perCall: 0 },
  [EMBEDDING_MODEL]: { perToken: 0.05, perCall: 0 },
  [RERANK_MODEL]: { perToken: 0.01, perCall: 0 },
  vectorize: { perToken: 0, perCall: 10 },
  agent_memory: { perToken: 0, perCall: 50 },
  ai_search: { perToken: 0, perCall: 50 },
} as const;
export type Priced = keyof typeof PRICE;
export const estimateMicroUsd = (priced: Priced, tokens = 0) => PRICE[priced].perCall + PRICE[priced].perToken * Math.max(0, tokens);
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

interface CallOptions<T> {
  priced: Priced;
  reserveTokens?: number;
  actualTokens?: (value: T) => number;
  budgetMs?: number;
  /** A search's own reservation: the call is counted there instead of re-reading settings and reserving again. */
  ticket?: SearchTicket;
}

/**
 * Background work re-reads fresh settings from D1 right before every call and reserves budget atomically, settling the
 * actual tokens on the same UTC day. A search reserved once for all its calls and settles when it ends.
 */
async function call<T>(env: BrainEnv, kind: External, ms: number, work: () => Promise<T>, opts: CallOptions<T>): Promise<T> {
  const effectiveMs = boundTimeout(ms, opts.budgetMs);
  if (effectiveMs <= 0) throw new ProviderUnavailable(kind, 'failed');
  const { ticket } = opts;
  const fresh = ticket?.settings ?? (await brainSettings(env.DB));
  if (!externalReady(env, fresh, kind)) throw new ProviderUnavailable(kind, 'blocked');
  const reservation = ticket ? null : await takeCall(env.DB, fresh, opts.reserveTokens ?? 0);
  if (reservation && !reservation.ok) throw new ProviderUnavailable(kind, 'budget');
  try {
    const out = await withTimeout(work(), effectiveMs);
    const actual = opts.actualTokens ? opts.actualTokens(out) : (reservation?.reserved ?? 0);
    const cost = estimateMicroUsd(opts.priced, actual);
    if (ticket) [ticket.tokens, ticket.microUsd] = [ticket.tokens + actual, ticket.microUsd + cost];
    else await settleTokens(env.DB, reservation!.day, reservation!.reserved, actual, cost);
    return out;
  } catch (err) {
    if (reservation) await settleTokens(env.DB, reservation.day, reservation.reserved, 0).catch(() => {});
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
    { priced: GENERATION_MODEL, reserveTokens, actualTokens: (r) => tokensOf(r?.usage), budgetMs }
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
 * EmbeddingGemma 2 vectors of 768 dimensions. Queries and documents take the task prefixes its model page asks for,
 * a document with its title in the title slot.
 */
export async function embed(
  env: BrainEnv,
  _s: BrainSettings,
  texts: string[],
  as: 'query' | 'document',
  budgetMs?: number,
  { titles = [], ticket }: { titles?: string[]; ticket?: SearchTicket } = {}
): Promise<number[][]> {
  const prefix = (i: number) =>
    as === 'query' ? 'task: search result | query: ' : `title: ${titles[i]?.replace(/\s+/g, ' ').trim() || 'none'} | text: `;
  const input = texts.slice(0, LIMITS.embedBatch).map((t, i) => `${prefix(i)}${t}`.slice(0, LIMITS.embedChars));
  const reserveTokens = input.reduce((sum, t) => sum + estimateTokens(t), 0);
  const result = await call(
    env,
    'vector',
    TIMEOUT_MS.embed,
    async () => (await runModel(env, EMBEDDING_MODEL, { input, dimensions: EMBEDDING_DIMENSIONS })) as EmbeddingResponse | null,
    {
      priced: EMBEDDING_MODEL,
      reserveTokens,
      actualTokens: (r) => Number(r?.usage?.total_tokens ?? r?.usage?.prompt_tokens) || 0,
      budgetMs,
      ticket,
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
    { priced: 'vectorize', budgetMs }
  );
}

/** The nearest vectors in one audience's namespace with their cosine similarity. The caller reads each one again from D1. */
export async function queryVectors(
  env: BrainEnv,
  _s: BrainSettings,
  values: number[],
  namespace: string,
  ticket?: SearchTicket
): Promise<{ id: string; score: number }[]> {
  const result = (await call(
    env,
    'vector',
    TIMEOUT_MS.vector,
    () => env.VECTORIZE!.query(values, { topK: LIMITS.vectorTopK, namespace, returnMetadata: 'none' }),
    { priced: 'vectorize', ticket }
  )) as { matches?: { id?: unknown; score?: unknown }[] } | null;
  return (result?.matches ?? []).flatMap((m) =>
    typeof m.id === 'string' && m.id && typeof m.score === 'number' && Number.isFinite(m.score) ? [{ id: m.id, score: m.score }] : []
  );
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
    { priced: 'agent_memory', budgetMs }
  );
}

/** Session ids of the candidates Agent Memory found. Its synthesized answer is never used. */
export async function recallFromAgentMemory(
  env: BrainEnv,
  _s: BrainSettings,
  scope: string,
  query: string,
  ticket?: SearchTicket
): Promise<string[]> {
  if (utf8.encode(query).length > LIMITS.recallBytes) return [];
  const result = (await call(env, 'agent_memory', TIMEOUT_MS.agentMemory, async () => (await profileOf(env, scope)).recall(query), {
    priced: 'agent_memory',
    ticket,
  })) as {
    candidates?: unknown;
  } | null;
  const candidates = Array.isArray(result?.candidates) ? (result.candidates as { sessionId?: unknown }[]) : [];
  return candidates.flatMap((c) => (typeof c.sessionId === 'string' && c.sessionId ? [c.sessionId] : []));
}

/**
 * Scores by submitted index; throws on anything but a complete, finite, duplicate-free answer. The model may answer
 * logits or probabilities, and only their order is read.
 */
export function validateRerankerResponse(raw: unknown, count: number): number[] {
  const rows = (raw as { response?: unknown } | null)?.response;
  if (!Array.isArray(rows) || rows.length !== count) throw new Error('Invalid reranker response');
  const scores: number[] = Array.from({ length: count }, () => Number.NaN);
  for (const row of rows as ({ id?: unknown; score?: unknown } | null)[]) {
    const { id, score } = row ?? {};
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id >= count || typeof score !== 'number' || !Number.isFinite(score))
      throw new Error('Invalid reranker score');
    if (!Number.isNaN(scores[id])) throw new Error('Invalid reranker score');
    scores[id] = score;
  }
  return scores;
}

/** bge-reranker-base relevance of each text to the question, cut off at 800 ms. */
export async function rerankTexts(env: BrainEnv, ticket: SearchTicket, query: string, texts: string[]): Promise<number[]> {
  const tokens = estimateTokens(query) * texts.length + texts.reduce((sum, t) => sum + estimateTokens(t), 0);
  const raw = await call(
    env,
    'ai',
    TIMEOUT_MS.rerank,
    () => runModel(env, RERANK_MODEL, { query, contexts: texts.map((text) => ({ text })), top_k: texts.length }),
    { priced: RERANK_MODEL, actualTokens: () => tokens, ticket }
  );
  return validateRerankerResponse(raw, texts.length);
}

export async function forgetAgentMemorySession(env: BrainEnv, scope: string, sessionId: string, budgetMs?: number) {
  if (!env.AGENT_MEMORY) return;
  await withTimeout(
    (async () => (await profileOf(env, scope, budgetMs)).deleteSession(sessionId))(),
    boundTimeout(TIMEOUT_MS.agentMemory, budgetMs)
  );
}
