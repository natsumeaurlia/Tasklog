import { defaultWorkersAiModel, workersAiModels } from '../spec/workers-ai.ts';
import { asText, error } from './http.ts';
import { consumeRateLimit, isRateLimited, rateLimitError } from './rate-limit.ts';
import type { Env, OrgSettingsRow } from './types.ts';

type ChunkMetadata = Record<string, unknown> & { project_key?: unknown; projectKey?: unknown; scope?: unknown };

/** The Workers binding nests the source under `item`; the REST shape puts it on the chunk itself. Both are read. */
export interface AiSearchChunk {
  item?: { key?: unknown; filename?: unknown; metadata?: ChunkMetadata | null } | null;
  metadata?: ChunkMetadata | null;
  filename?: unknown;
  file?: unknown;
  key?: unknown;
  source?: unknown;
  text?: unknown;
  content?: unknown;
}

interface AiSearchResponse {
  chunks?: (AiSearchChunk | null | undefined)[];
  data?: (AiSearchChunk | null | undefined)[];
}

export function aiSearchChunks(response: unknown): AiSearchChunk[] {
  const res = response as AiSearchResponse | null | undefined;
  return (res?.chunks || res?.data || []).filter((chunk): chunk is AiSearchChunk => !!chunk && typeof chunk === 'object');
}

export const chunkKey = (chunk: AiSearchChunk): string => (asText(chunk.item?.key) || asText(chunk.key)).trim();

export const chunkMetadata = (chunk: AiSearchChunk): ChunkMetadata => ({ ...chunk.metadata, ...chunk.item?.metadata });

/**
 * One retrieval: hybrid search with reranking off, which ranked Japanese sources best, and no fallback answer when retrieval
 * fails. `filters` narrows the search to one audience before any result is chosen.
 */
export function aiSearchRequest(query: string, threshold: number, filters?: Record<string, string>) {
  return {
    messages: [{ role: 'user', content: query.slice(0, 500) }],
    ai_search_options: {
      retrieval: {
        retrieval_type: 'hybrid',
        max_num_results: 10,
        match_threshold: threshold,
        return_on_failure: false,
        ...(filters ? { filters } : {}),
      },
      reranking: { enabled: false },
    },
  };
}

interface AiTextResponse {
  response?: unknown;
  choices?: { message?: { content?: unknown } }[];
}

/** What one LLM call produced: a reply, an upstream error, or AI switched off for the organization. */
export interface LlmOutcome {
  disabled?: boolean;
  text?: string;
  provider?: string;
  error?: string;
}

const AI_UNCONFIGURED_MESSAGE =
  'AIバックエンドが未設定です。Cloudflare Workers にデプロイして Workers AI ([ai] binding = "AI") を有効化するか、「組織設定 > AIアシスタント」で OpenAI 互換 API の API キーを設定してください。';

const OPENAI_CHAT_COMPLETIONS_URL = 'https://api.openai.com/v1/chat/completions';

/** What the AI features read. Workers AI is bound only where Void can reach Cloudflare, so local runs and tests have none. */
type AiEnv = Pick<Env, 'WORKERS_AI_MODEL' | 'AI_SEARCH'> & { AI?: Env['AI'] };

type AiSettings = Pick<OrgSettingsRow, 'ai_enabled' | 'ai_provider' | 'ai_api_key'>;
type SearchSettings = Partial<Pick<OrgSettingsRow, 'memory_ai_search_enabled' | 'memory_match_threshold'>>;

/** The backend that answers AI requests: off for the organization, the chosen provider, or null when that provider is not set up. */
function aiBackend(env: AiEnv, org: AiSettings | null): 'disabled' | 'cloudflare' | 'openai' | null {
  if (org?.ai_enabled === 0) return 'disabled';
  if (org?.ai_provider === 'openai') return org.ai_api_key ? 'openai' : null;
  return env.AI ? 'cloudflare' : null;
}

/** Whether AI requests get an answer, so the UI shows the AI features only then. */
export function aiAvailable(env: AiEnv, org: AiSettings | null): boolean {
  const backend = aiBackend(env, org);
  return backend === 'cloudflare' || backend === 'openai';
}

export interface AiRagContext {
  query: string;
  allowedProjectKeys: string[];
  hiddenStorageKeys: string[];
}

interface AiOptions {
  rag?: AiRagContext;
  json?: boolean;
  maxTokens?: number;
}

function chunkPath(chunk: AiSearchChunk): string {
  const { item } = chunk;
  return (
    asText(item?.key) ||
    asText(item?.filename) ||
    asText(chunk.filename) ||
    asText(chunk.file) ||
    asText(chunk.key) ||
    asText(chunk.source)
  ).trim();
}

function chunkProjectKey(chunk: AiSearchChunk): string {
  const metadata = chunkMetadata(chunk);
  const metaKey = metadata.project_key ?? metadata.projectKey;
  if (typeof metaKey === 'string' && metaKey.trim()) return metaKey.trim().toUpperCase();
  const path = chunkPath(chunk);
  const slash = path.indexOf('/');
  if (slash > 0) return path.slice(0, slash).toUpperCase();
  return '';
}

// Shared memories have their own audiences and are recalled through server/memory.ts, never as project files.
const isMemoryChunk = (chunk: AiSearchChunk) => chunkPath(chunk).startsWith('memories/') || chunkMetadata(chunk).scope !== undefined;

async function callWorkersAi(
  ai: Env['AI'],
  env: AiEnv,
  org: SearchSettings | null,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  { rag, json, maxTokens }: AiOptions
): Promise<LlmOutcome> {
  const preset = workersAiModels.find((m) => m.id === model);
  let ragSnippets = '';
  const query = rag ? rag.query.trim() : '';
  const allowed = new Set((rag?.allowedProjectKeys || []).map((k) => k.toUpperCase()));
  const hidden = new Set(rag?.hiddenStorageKeys);
  if (env.AI_SEARCH && org?.memory_ai_search_enabled !== 0 && query && allowed.size > 0) {
    try {
      const searchRes = await env.AI_SEARCH.search(aiSearchRequest(query, org?.memory_match_threshold ?? 0.4));
      const chunks = aiSearchChunks(searchRes).filter(
        (chunk) => !isMemoryChunk(chunk) && allowed.has(chunkProjectKey(chunk)) && !hidden.has(chunkPath(chunk))
      );
      if (chunks.length > 0) {
        ragSnippets =
          '\n\n[Cloudflare AI Search 関連ナレッジ]\n' +
          chunks
            .slice(0, 3)
            .map((c) => asText(c.text) || asText(c.content))
            .join('\n---\n');
      }
    } catch (err) {
      console.error('AI Search query failed:', err);
    }
  }

  const aiRes = (await (ai.run as (m: string, input: Record<string, unknown>) => Promise<unknown>)(model, {
    // Additional reasoning can consume the entire response budget before any text or JSON is returned.
    ...(preset?.reasoning === 'off' ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    ...(preset?.reasoning === 'low' ? { reasoning_effort: 'low' } : {}),
    ...(maxTokens || preset ? { max_tokens: maxTokens ?? 2048 } : {}),
    ...(json ? { response_format: { type: 'json_object' }, temperature: 0.2 } : {}),
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt + ragSnippets },
    ],
  })) as AiTextResponse | null | undefined;
  const text =
    json && aiRes?.response && typeof aiRes.response === 'object'
      ? JSON.stringify(aiRes.response)
      : asText(aiRes?.response) || asText(aiRes?.choices?.[0]?.message?.content);
  if (text) return { text: text.trim(), provider: 'cloudflare-workers-ai' };
  return { error: 'Cloudflare Workers AI から有効な応答を取得できませんでした。' };
}

/** One request in the OpenAI Chat Completions format, which OpenAI and the compatible endpoints of other services accept. */
async function callChatCompletions(
  org: OrgSettingsRow,
  systemPrompt: string,
  userPrompt: string,
  { maxTokens }: AiOptions
): Promise<LlmOutcome> {
  const res = await fetch((org.ai_api_url || OPENAI_CHAT_COMPLETIONS_URL).trim(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${org.ai_api_key}`,
    },
    body: JSON.stringify({
      model: org.ai_model || 'gpt-4o-mini',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.3,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { error: `外部AI APIエラー (${res.status}): ${errText.slice(0, 200)}` };
  }

  const data = await res.json<AiTextResponse | null | undefined>();
  const content = asText(data?.choices?.[0]?.message?.content);
  if (!content) return { error: '外部AI APIから空の応答が返されました。' };
  return { text: content.trim(), provider: 'openai' };
}

/** Asks the organization's AI backend. Returns null when that backend is not set up. */
export async function callCloudflareOrExternalLLM(
  env: AiEnv,
  org: OrgSettingsRow | null,
  systemPrompt: string,
  userPrompt: string,
  options: AiOptions = {}
): Promise<LlmOutcome | null> {
  const backend = aiBackend(env, org);
  if (backend === 'disabled') return { disabled: true };
  if (backend === 'cloudflare' && env.AI)
    return callWorkersAi(
      env.AI,
      env,
      org,
      org?.workers_ai_model || env.WORKERS_AI_MODEL || defaultWorkersAiModel,
      systemPrompt,
      userPrompt,
      options
    );
  if (backend === 'openai' && org) return callChatCompletions(org, systemPrompt, userPrompt, options);
  return null;
}

export function handleLlmFailure(llm: LlmOutcome | null): Response | null {
  if (!llm) return error(AI_UNCONFIGURED_MESSAGE, 503, 'AI_NOT_CONFIGURED');
  if (llm.disabled) return error('組織設定でAI機能が無効化されています。', 403, 'AI_DISABLED');
  if (llm.error) return error(llm.error, 502, 'AI_UPSTREAM_ERROR');
  return null;
}

const AI_HOURLY_LIMIT = 60;

// Each request spends the organization's AI quota or bill, so one user cannot use it up for everyone.
// A refused request is not counted, so a user past the limit cannot keep writing to D1.
export async function spendAiRequest(db: D1Database, userId: number): Promise<Response | null> {
  const key = `ai:user:${userId}`;
  const used = await isRateLimited(db, key, AI_HOURLY_LIMIT);
  const { allowed, retryAfterSec } = used.allowed ? await consumeRateLimit(db, { key, limit: AI_HOURLY_LIMIT, windowSec: 3600 }) : used;
  if (allowed) return null;
  return rateLimitError(
    retryAfterSec,
    `AIの利用は1時間に${AI_HOURLY_LIMIT}回までです。${Math.ceil(retryAfterSec / 60)}分ほど待ってから再試行してください。`
  );
}
