import { asText } from '../http.ts';
import type { AgentMemoryProfile } from '../types.ts';
import { addTokens, externalReady, pauseForQuota, takeCall, type BrainEnv, type BrainSettings, type External } from './settings.ts';

/** Workers AI models of Tasklog Brain (checked against the Cloudflare model pages, 2026-12-19). */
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Workers AI error 3036 is the end of the daily free allocation and 5035 a model that needs the paid plan. */
const quotaError = (err: unknown) => /\b(3036|5035)\b|daily free allocation|requires a Workers Paid plan/i.test(String(err));

async function call<T>(env: BrainEnv, s: BrainSettings, kind: External, ms: number, work: () => Promise<T>): Promise<T> {
  if (!externalReady(env, s, kind)) throw new ProviderUnavailable(kind, 'blocked');
  if (!(await takeCall(env.DB, s))) throw new ProviderUnavailable(kind, 'budget');
  try {
    return await withTimeout(work(), ms);
  } catch (err) {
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

/** One JSON answer from Gemma 4 on Workers AI. Only text that passed the privacy check is ever given. */
export async function generateJson(env: BrainEnv, s: BrainSettings, system: string, user: string, maxTokens = 1200): Promise<unknown> {
  const result = await call(env, s, 'ai', TIMEOUT_MS.generate, async () => {
    return (await runModel(env, GENERATION_MODEL, {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user.slice(0, LIMITS.generateChars) },
      ],
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: 'json_object' },
      temperature: 0.1,
      max_tokens: maxTokens,
    })) as ChatCompletion | null;
  });
  await addTokens(env.DB, tokensOf(result?.usage));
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
export async function embed(env: BrainEnv, s: BrainSettings, texts: string[], as: 'query' | 'document'): Promise<number[][]> {
  const input = texts
    .slice(0, LIMITS.embedBatch)
    .map((t) => (as === 'query' ? `task: search result | query: ${t}` : `title: none | text: ${t}`).slice(0, LIMITS.embedChars));
  const result = await call(env, s, 'vector', TIMEOUT_MS.embed, async () => {
    return (await runModel(env, EMBEDDING_MODEL, { input, dimensions: EMBEDDING_DIMENSIONS })) as EmbeddingResponse | null;
  });
  await addTokens(env.DB, Number(result?.usage?.total_tokens ?? result?.usage?.prompt_tokens) || 0);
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

export async function upsertVector(env: BrainEnv, s: BrainSettings, id: string, namespace: string, values: number[], memoryId: number) {
  if (!fits(id) || !fits(namespace)) throw new ProviderUnavailable('vector', 'failed');
  await call(env, s, 'vector', TIMEOUT_MS.vector, () =>
    env.VECTORIZE!.upsert([{ id, values, namespace, metadata: { memory_id: memoryId } }])
  );
}

/** Ids of the nearest vectors in one audience's namespace. The caller reads each one again from D1. */
export async function queryVectors(env: BrainEnv, s: BrainSettings, values: number[], namespace: string): Promise<string[]> {
  const result = (await call(env, s, 'vector', TIMEOUT_MS.vector, () =>
    env.VECTORIZE!.query(values, { topK: 10, namespace, returnMetadata: 'none' })
  )) as { matches?: { id?: unknown }[] } | null;
  return (result?.matches ?? []).flatMap((m) => (typeof m.id === 'string' && m.id ? [m.id] : []));
}

/** Deletion does not need consent or budget: once a copy exists it is removed even after the service is switched off. */
export async function deleteVectors(env: BrainEnv, ids: string[]) {
  if (!env.VECTORIZE || !ids.length) return;
  await withTimeout(env.VECTORIZE.deleteByIds(ids), TIMEOUT_MS.vector);
}

async function profileOf(env: BrainEnv, scope: string): Promise<AgentMemoryProfile> {
  return withTimeout(Promise.resolve(env.AGENT_MEMORY!.getProfile(scope)), TIMEOUT_MS.agentMemory);
}

/** Stores one approved version under a session id of its own, so it can be found and deleted by that id. */
export async function rememberInAgentMemory(env: BrainEnv, s: BrainSettings, scope: string, sessionId: string, content: string) {
  await call(env, s, 'agent_memory', TIMEOUT_MS.agentMemory, async () => {
    const profile = await profileOf(env, scope);
    return profile.remember({ content: content.slice(0, 8000), sessionId });
  });
}

/** Session ids of the candidates Agent Memory found. Its synthesized answer is never used. */
export async function recallFromAgentMemory(env: BrainEnv, s: BrainSettings, scope: string, query: string): Promise<string[]> {
  if (utf8.encode(query).length > LIMITS.recallBytes) return [];
  const result = (await call(env, s, 'agent_memory', TIMEOUT_MS.agentMemory, async () => (await profileOf(env, scope)).recall(query))) as {
    candidates?: unknown;
  } | null;
  const candidates = Array.isArray(result?.candidates) ? (result.candidates as { sessionId?: unknown }[]) : [];
  return candidates.flatMap((c) => (typeof c.sessionId === 'string' && c.sessionId ? [c.sessionId] : []));
}

export async function forgetAgentMemorySession(env: BrainEnv, scope: string, sessionId: string) {
  if (!env.AGENT_MEMORY) return;
  await withTimeout((async () => (await profileOf(env, scope)).deleteSession(sessionId))(), TIMEOUT_MS.agentMemory);
}
