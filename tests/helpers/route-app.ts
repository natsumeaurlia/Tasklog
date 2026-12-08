import { Hono } from 'hono';
import type { Handler, MiddlewareHandler } from 'hono';
import apiMiddleware from '../../middleware/01.api.ts';
import type { Env } from '../../server/types.ts';
import { createBackgroundContext } from './memory-db.ts';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
type RouteModule = Partial<Record<(typeof METHODS)[number], unknown>>;

export interface RouteResponse {
  status: number;
  headers: Headers;
  data: any;
}

export interface RouteApp {
  /** Sends a request and waits for the background work it scheduled before returning. */
  /** `body` goes as JSON; `raw` goes as it is, for a file or a body that is not JSON. */
  request(
    path: string,
    options?: { method?: string; body?: unknown; raw?: string | Uint8Array; headers?: Record<string, string> }
  ): Promise<RouteResponse>;
  /** Answers a request as it came, for serving the routes over HTTP. Waits for the background work like `request`. */
  fetch(request: Request): Promise<Response>;
}

/**
 * Serves route modules in-process behind the real API middleware, with bindings the test
 * supplies. The dev server cannot stand in for a binding such as EMAIL or guarantee that AI
 * is absent, so tests that depend on those mount the handlers they need here, keyed by the
 * URL pattern their file path maps to (`routes/api/issues/[key]/comments/index.ts` is
 * `/api/issues/:key/comments`).
 */
export function createRouteApp(env: Env, routes: Record<string, RouteModule>, { origin = 'http://localhost:8787' } = {}): RouteApp {
  const app = new Hono();
  app.use(apiMiddleware as unknown as MiddlewareHandler);
  for (const [pattern, module] of Object.entries(routes)) {
    for (const method of METHODS) {
      const handler = module[method];
      if (handler) app.on(method, pattern, handler as Handler);
    }
  }
  const background = createBackgroundContext();
  const executionCtx = { waitUntil: (promise: Promise<unknown>) => background.waitUntil(promise), passThroughOnException() {}, props: {} };

  return {
    async request(path, options = {}) {
      const headers = { ...options.headers };
      let body: string | Uint8Array | undefined;
      if (options.raw !== undefined) {
        body = options.raw;
        headers['Content-Length'] ??= String(typeof body === 'string' ? new TextEncoder().encode(body).byteLength : body.byteLength);
      } else if (options.body !== undefined) {
        headers['Content-Type'] ??= 'application/json';
        body = JSON.stringify(options.body);
      }
      const res = await app.request(`${origin}${path}`, { method: options.method ?? 'GET', headers, body }, env, executionCtx);
      await background.flush();
      const isJson = (res.headers.get('Content-Type') ?? '').includes('application/json');
      return { status: res.status, headers: res.headers, data: isJson ? await res.json() : await res.text() };
    },
    async fetch(request) {
      const res = await app.fetch(request, env, executionCtx);
      await background.flush();
      return res;
    },
  };
}
