import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import { EMBEDDING_MODEL, GENERATION_MODEL, RERANK_MODEL } from '../../server/brain/providers.ts';
import { digest } from '../../server/connector/oauth.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, seededApiKey } from './memory-db.ts';
import { createRouteApp, loadApiRoutes } from './route-app.ts';

export const origin = 'https://tasklog.example';

export interface SearchChunk {
  key: string;
  scope?: string;
  text?: string;
}

/** A deterministic stand-in for a 768-dimension embedding: texts sharing characters point the same way. */
export function fakeEmbedding(text: string): number[] {
  const values = Array.from({ length: 768 }, () => 0);
  for (const ch of text
    .replace(/^task: search result \| query: /, '')
    .replace(/^title: (.*?) \| text: /, (_, title: string) => (title === 'none' ? '' : `${title}\n`)))
    values[(ch.codePointAt(0) ?? 0) % 768] += 1;
  const norm = Math.hypot(...values) || 1;
  return values.map((v) => v / norm);
}

const cosine = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * b[i], 0);

/**
 * A seeded space (admin, sato and tanaka in TASK and WEB, suzuki in TASK only) with every API route, an in-memory R2
 * bucket, and AI Search and Agent Memory stand-ins whose answers each test sets. The stand-ins answer what they are
 * told, including keys of other audiences, so the server has to filter them.
 */
export async function memorySpace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const bucket = createMemoryBucket();
  const metadata = new Map<string, Record<string, string> | undefined>();
  const put = bucket.put.bind(bucket);
  Object.assign(bucket, {
    async put(key: string, value: string, options?: { customMetadata?: Record<string, string> }) {
      metadata.set(key, options?.customMetadata);
      return put(key, value);
    },
  });
  const searches: Record<string, any>[] = [];
  const recalls: { scope: string; query: string }[] = [];
  const remembered: { scope: string; sessionId?: string; content: string }[] = [];
  const forgotten: { scope: string; sessionId: string }[] = [];
  const vectors = new Map<string, { id: string; values: number[]; namespace?: string; metadata?: unknown }>();
  const vectorDeletes: string[] = [];
  const ai = {
    hits: (_request: Record<string, any>): SearchChunk[] => [],
    candidates: (_scope: string): unknown => ({ count: 0, answer: '', candidates: [] }),
    /** The JSON Gemma answers with, in the chat completion shape Workers AI returns for it. */
    generate: (_input: Record<string, any>): unknown => ({ items: [] }),
    /** bge-reranker scores, by submitted index. */
    rerank: (input: Record<string, any>): unknown => ({
      response: (input.contexts as unknown[]).map((_, id) => ({ id, score: 0 })),
    }),
    /** An error a model throws instead of answering, such as `new Error('3036: daily free allocation')`. */
    fail: (_model: string): unknown => null,
    prompts: [] as string[],
    calls: [] as { model: string; input: Record<string, any> }[],
  };
  const env = {
    DB,
    STORAGE: bucket,
    APP_URL: origin,
    MCP_CONNECTOR_SECRET: randomBytes(32).toString('hex'),
    AI: {
      async run(model: string, input: Record<string, any>) {
        ai.calls.push({ model, input });
        const failure = ai.fail(model);
        if (failure) throw failure;
        if (model === EMBEDDING_MODEL) {
          const texts: string[] = Array.isArray(input.input) ? input.input : [input.input];
          return {
            id: 'emb-1',
            object: 'list',
            created: 0,
            model,
            data: texts.map((text, index) => ({ object: 'embedding', index, embedding: fakeEmbedding(text) })),
            usage: { prompt_tokens: texts.length * 8, total_tokens: texts.length * 8 },
          };
        }
        if (model === RERANK_MODEL) return ai.rerank(input);
        ai.prompts.push((input.messages as { content: string }[]).map((m) => m.content).join('\n'));
        if (model !== GENERATION_MODEL) return { response: 'ok' };
        return {
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 0,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(ai.generate(input)) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
        };
      },
    },
    VECTORIZE: {
      async upsert(items: { id: string; values: number[]; namespace?: string; metadata?: unknown }[]) {
        for (const item of items) vectors.set(item.id, item);
        return { mutationId: 'upsert' };
      },
      async query(values: number[], options: { topK: number; namespace?: string }) {
        const matches = [...vectors.values()]
          .filter((v) => v.namespace === options.namespace)
          .map((v) => ({ id: v.id, score: cosine(values, v.values) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, options.topK);
        return { count: matches.length, matches };
      },
      async deleteByIds(ids: string[]) {
        for (const id of ids) {
          vectorDeletes.push(id);
          vectors.delete(id);
        }
        return { mutationId: 'delete' };
      },
    },
    AI_SEARCH: {
      async search(request: Record<string, any>) {
        searches.push(request);
        const chunks = ai.hits(request).map(({ key, scope, text }) => ({
          text: text ?? '検索側の古い抜粋',
          item: { key, metadata: { scope: scope ?? request.ai_search_options.retrieval.filters?.scope } },
        }));
        return { chunks };
      },
    },
    AGENT_MEMORY: {
      async getProfile(scope: string) {
        return {
          async recall(query: string) {
            recalls.push({ scope, query });
            return ai.candidates(scope);
          },
          async remember(input: { content: string; sessionId?: string }) {
            remembered.push({ scope, ...input });
            return { id: `am-${remembered.length}`, type: 'fact', content: input.content, sessionId: input.sessionId };
          },
          async deleteSession(sessionId: string) {
            forgotten.push({ scope, sessionId });
            return { deleted: 1 };
          },
        };
      },
    },
  } as unknown as Env & { STORAGE: typeof bucket };
  const app = createRouteApp(env, await loadApiRoutes(), { origin });
  const userId = (handle: string) => Number((sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id);
  const call = async (handle: string, method: string, path: string, body?: unknown) =>
    app.request(path, { method, body, headers: { 'X-API-Key': seededApiKey(sqlite, handle) } });
  const ok = async (
    handle: string,
    method: string,
    path: string,
    body?: unknown,
    status = method === 'POST' && path === '/api/memories' ? 201 : 200
  ) => {
    const res = await call(handle, method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.data));
    return res.data;
  };
  const remember = async (handle: string, body: Record<string, unknown>) => (await ok(handle, 'POST', '/api/memories', body)).memory;
  const recall = async (handle: string, params: Record<string, string>) =>
    ok(handle, 'GET', `/api/memories/recall?${new URLSearchParams(params).toString()}`);
  const titles = (result: { memories: { title: string }[] }) => result.memories.map((m) => m.title);
  /** Turns Knowledge external services on with the given flags, consented by the administrator. */
  const brainOn = (services: { ai?: boolean; vector?: boolean; agentMemory?: boolean; aiSearch?: boolean } = {}) =>
    sqlite
      .prepare(
        `UPDATE org_settings SET brain_enabled = 1, brain_ai_enabled = ?, brain_vector_enabled = ?, brain_agent_memory_enabled = ?,
         memory_ai_search_enabled = ?, brain_consent_at = datetime('now'), brain_consent_by = 1 WHERE id = 1`
      )
      .run(services.ai ? 1 : 0, services.vector ? 1 : 0, services.agentMemory ? 1 : 0, services.aiSearch ? 1 : 0);
  const row = (id: number) => sqlite.prepare('SELECT * FROM shared_memories WHERE id = ?').get(id) as Record<string, any>;
  const rows = (query: string, ...params: (string | number)[]) =>
    sqlite
      .prepare(query)
      .all(...params)
      .map((r) => ({ ...(r as Record<string, any>) }));
  const wiki = (project: number, name: string, content: string, internal = 0) =>
    Number(
      (
        sqlite
          .prepare('INSERT INTO wikis (project_id, name, content, is_internal) VALUES (?, ?, ?, ?) RETURNING id')
          .get(project, name, content, internal) as { id: number }
      ).id
    );

  /** An MCP client holding `token`; `tool` reports a refusal as `error` instead of throwing. */
  function client(token: string) {
    const rpc = async (method: string, params: object = {}) =>
      (
        await app.request('/api/connector/mcp', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token },
          body: { jsonrpc: '2.0', id: 1, method, params },
        })
      ).data;
    const tool = async (name: string, args: object = {}) => {
      const { result } = await rpc('tools/call', { name, arguments: args });
      return { error: result.isError === true, data: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
    };
    const tools = async () => ((await rpc('tools/list')).result.tools as { name: string }[]).map((t) => t.name);
    return { rpc, tool, tools };
  }

  /** A connection of `handle` with exactly these scopes and projects, as the consent screen would have stored it. */
  async function connector(handle: string, scope: string, projects: number[]) {
    const token = 'tlm_' + randomBytes(32).toString('hex');
    const later = Date.now() + 3_600_000;
    const { id } = sqlite
      .prepare(
        `INSERT INTO mcp_grants (user_id, client_id, client_name, redirect_uri, resource, project_ids, scope, auth_method, access_hash, access_until, expires_at)
         VALUES (?, 'client', 'Claude', 'https://claude.ai/api/mcp/auth_callback', ?, ?, ?, 'password', ?, ?, ?) RETURNING id`
      )
      .get(
        userId(handle),
        origin + '/api/connector/mcp',
        JSON.stringify(projects),
        scope,
        await digest(env, 'access:' + token),
        later,
        later
      ) as {
      id: number;
    };
    return { id: Number(id), ...client(token) };
  }

  return {
    env,
    sqlite,
    app,
    bucket,
    metadata,
    searches,
    recalls,
    remembered,
    forgotten,
    vectors,
    vectorDeletes,
    brainOn,
    ai,
    userId,
    call,
    ok,
    remember,
    recall,
    titles,
    row,
    rows,
    wiki,
    client,
    connector,
  };
}

export type MemorySpace = Awaited<ReturnType<typeof memorySpace>>;
