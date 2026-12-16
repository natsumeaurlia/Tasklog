import { Hono } from 'hono';
import type { Handler } from 'hono';
import { defineHandler, defineMiddleware } from 'void';
import type { CloudContext, CloudEnv } from 'void';
import { captureAuditBody, recordApiAudit } from '#server/audit-registry.ts';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { error, json } from '#server/http.ts';
import type { AuthUser } from '#server/types.ts';
import type { Transport } from '../../spec/client.ts';
import { PARSE_ERROR, createMcpServer } from '../../spec/mcp.ts';
import type { JsonRpcResponse } from '../../spec/mcp.ts';
import { findRouteFile, routePattern } from '../../spec/routes.ts';
import { VERSION } from '../../spec/version.ts';

type RouteModule = Partial<Record<string, Handler<CloudEnv>>>;
type RouteModules = Record<string, () => Promise<RouteModule>>;

// Every other route file of the API, loaded on first use and keyed by its path under `routes/`.
let globModules: RouteModules = {};
try {
  globModules = import.meta.glob<RouteModule>(['./**/*.ts', '!./mcp.ts']);
} catch (err) {
  if (!(err instanceof TypeError)) throw err;
}
const routeModules = Object.fromEntries(Object.entries(globModules).map(([file, load]) => [`api/${file.slice(2)}`, load]));

/**
 * Runs an API request of a tool in this worker, as the user who called the MCP endpoint: the handler of
 * the route file that serves the path is mounted on a router of its own and called there. The request skips
 * `middleware/01.api.ts`, so the audit log and the error text of the REST API are applied here.
 */
export function inProcessTransport(c: CloudContext, user: AuthUser, routes: RouteModules): Transport {
  return async (request) => {
    const file = findRouteFile(request.path, Object.keys(routes));
    const handler = file ? (await routes[file]())[request.method] : undefined;
    if (!file || !handler) {
      return {
        status: 404,
        data: { error: { code: 'NOT_FOUND', message: `APIエンドポイントが見つかりません: ${request.method} ${request.path}` } },
      };
    }

    const app = new Hono<CloudEnv>();
    app.use(
      defineMiddleware(async (inner, next) => {
        inner.set('currentUser', user);
        const auditBody = captureAuditBody(inner);
        await next();
        await recordApiAudit(inner, auditBody);
      })
    );
    app.on(request.method, routePattern(file), handler);
    app.onError((err) => {
      console.error('Tasklog API error in an MCP tool call:', err);
      return error('サーバー内部でエラーが発生しました', 500, 'INTERNAL_ERROR');
    });

    const url = new URL(request.path, c.req.url);
    url.search = new URLSearchParams(request.query).toString();
    // The audit log takes the caller's address, client and location from these.
    const headers = new Headers();
    for (const name of ['CF-Connecting-IP', 'User-Agent']) {
      const value = c.req.header(name);
      if (value) headers.set(name, value);
    }
    if (request.idempotencyKey) headers.set('Idempotency-Key', request.idempotencyKey);
    const init: RequestInit = { method: request.method, headers, cf: c.req.raw.cf };
    if (request.body) {
      headers.set('Content-Type', 'application/json');
      init.body = JSON.stringify(request.body);
    }
    const response = await app.request(url.toString(), init, c.env, c.executionCtx);
    const isJson = (response.headers.get('Content-Type') ?? '').includes('application/json');
    return { status: response.status, data: isJson ? await response.json() : await response.text() };
  };
}

// Tests hand in the route files their tools reach, as bun has no `import.meta.glob`.
export async function answerMcp(c: CloudContext, user: AuthUser, routes: RouteModules): Promise<Response> {
  const { request, url } = apiContext(c);
  const text = await request.text();
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return json(PARSE_ERROR, 400);
  }

  const answer = createMcpServer({
    transport: inProcessTransport(c, user, routes),
    version: VERSION,
    toolsets: (url.searchParams.get('toolsets') ?? '').split(',').filter(Boolean),
    readOnly: ['1', 'true'].includes(url.searchParams.get('readOnly') ?? ''),
  });
  if (Array.isArray(message)) {
    const answers = (await Promise.all(message.map(answer))).filter((one): one is JsonRpcResponse => one !== undefined);
    return answers.length > 0 ? json(answers) : new Response(null, { status: 202 });
  }
  const one = await answer(message);
  return one ? json(one) : new Response(null, { status: 202 });
}

// Model Context Protocol over Streamable HTTP, without sessions: each POST carries JSON-RPC and is answered with JSON.
export const POST = defineHandler((c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return answerMcp(c, user, routeModules);
});

// This endpoint opens no stream for messages from the server, and keeps no session to end.
const methodNotAllowed = defineHandler((c) => {
  const { denied } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  return new Response(null, { status: 405, headers: { Allow: 'POST' } });
});

export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
