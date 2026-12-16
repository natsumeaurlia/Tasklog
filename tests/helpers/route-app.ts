import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import type { Handler, MiddlewareHandler } from 'hono';
import apiMiddleware from '../../middleware/01.api.ts';
import type { Env } from '../../server/types.ts';
import { routePattern } from '../../spec/routes.ts';
import { createBackgroundContext } from './memory-db.ts';

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type RouteModule = Partial<Record<(typeof METHODS)[number], unknown>>;

// Of two routes that match a URL, a fixed segment answers before `:param`, which answers before `*` or `:rest{.+}`.
const routeRank = (pattern: string) =>
  pattern
    .split('/')
    .map((s) => (s === '*' || s.endsWith('{.+}') ? 2 : s.startsWith(':') ? 1 : 0))
    .join('');

/** The router pattern of a file under `routes/`, or null for one the router leaves out. */
export function routeFilePattern(file: string): string | null {
  if (!/\.(ts|tsx|js|jsx|mts|mjs)$/.test(file) || file.split('/').some((s) => /^[_.]/.test(s))) return null;
  return routePattern(file.replace(/(\.(dev|prod))?\.\w+$/, '.ts'));
}

/** Every route module under `routes/api`, keyed by its router pattern and ordered from most to least specific. */
export async function loadApiRoutes(): Promise<Record<string, RouteModule>> {
  const apiDir = path.join(import.meta.dirname, '../../routes/api');
  const entries = await Promise.all(
    fs.readdirSync(apiDir, { recursive: true, encoding: 'utf8' }).flatMap((file) => {
      const pattern = routeFilePattern(`api/${file.split(path.sep).join('/')}`);
      return pattern ? [import(path.join(apiDir, file)).then((module: RouteModule) => [pattern, module] as const)] : [];
    })
  );
  return Object.fromEntries(entries.sort(([a], [b]) => routeRank(a).localeCompare(routeRank(b))));
}

export interface RouteResponse {
  status: number;
  headers: Headers;
  data: any;
}

export interface RouteApp {
  /** Sends a request, with a URLSearchParams or FormData body as a form and any other body as JSON, and waits for the background work it scheduled. */
  request(path: string, options?: { method?: string; body?: unknown; headers?: Record<string, string> }): Promise<RouteResponse>;
}

/**
 * Serves route modules in-process behind the real API middleware, with bindings the test
 * supplies. The dev server cannot stand in for a binding such as EMAIL or guarantee that AI
 * is absent, so tests that depend on those mount the handlers they need here, keyed by the
 * URL pattern their file path maps to (`routes/api/issues/[key]/comments/index.ts` is
 * `/api/issues/:key/comments`).
 */
export function createRouteApp(
  env: Env,
  routes: Record<string, RouteModule>,
  { origin = 'http://localhost:8787' } = {}
): RouteApp & { fetch(request: Request): Promise<Response> } {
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
    async fetch(request) {
      const response = await app.fetch(request, env, executionCtx);
      await background.flush();
      return response;
    },
    async request(path, options = {}) {
      const headers = { ...options.headers };
      let body: URLSearchParams | FormData | string | undefined;
      if (options.body instanceof URLSearchParams || options.body instanceof FormData) {
        body = options.body;
      } else if (options.body !== undefined) {
        headers['Content-Type'] ??= 'application/json';
        body = JSON.stringify(options.body);
      }
      const res = await app.request(`${origin}${path}`, { method: options.method ?? 'GET', headers, body }, env, executionCtx);
      await background.flush();
      const isJson = (res.headers.get('Content-Type') ?? '').includes('application/json');
      return { status: res.status, headers: res.headers, data: isJson && res.body ? await res.json() : await res.text() };
    },
  };
}
