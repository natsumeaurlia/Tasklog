import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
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
  const ai = {
    hits: (_request: Record<string, any>): SearchChunk[] => [],
    candidates: (_scope: string): unknown => ({ candidates: [] }),
    prompts: [] as string[],
  };
  const env = {
    DB,
    STORAGE: bucket,
    APP_URL: origin,
    MCP_CONNECTOR_SECRET: randomBytes(32).toString('hex'),
    AI: {
      async run(_model: string, input: { messages: { content: string }[] }) {
        ai.prompts.push(input.messages.map((m) => m.content).join('\n'));
        return { response: 'ok' };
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
      getProfile(scope: string) {
        return {
          async recall(query: string) {
            recalls.push({ scope, query });
            return ai.candidates(scope);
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
  const row = (id: number) => sqlite.prepare('SELECT * FROM shared_memories WHERE id = ?').get(id) as Record<string, any>;
  const rows = (query: string, ...params: (string | number)[]) =>
    sqlite
      .prepare(query)
      .all(...params)
      .map((r) => ({ ...r }));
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
