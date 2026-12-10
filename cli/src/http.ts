import type { Transport } from '../../spec/client.ts';
import { VERSION } from '../../spec/version.ts';
import type { Connection } from './io.ts';

/** The server could not be reached at all. */
export class ConnectionError extends Error {
  constructor(url: string, cause: unknown) {
    const reason = cause instanceof Error ? ((cause.cause as Error | undefined)?.message ?? cause.message) : String(cause);
    super(`サーバーに接続できません: ${url}（${reason}）`);
    this.name = 'ConnectionError';
  }
}

function headersFor(connection: Connection): Record<string, string> {
  return { 'X-API-Key': connection.apiKey, 'User-Agent': `tasklog-cli/${VERSION}` };
}

/** Sends a request to the server as it is, or rejects cross-origin redirects when `sameOriginOnly` is enabled. */
export async function fetchFrom(
  connection: Connection,
  path: string,
  init: RequestInit = {},
  options?: { sameOriginOnly?: boolean }
): Promise<Response> {
  let target = new URL(path, connection.url);
  const origin = target.origin;
  const sameOriginOnly = Boolean(options?.sameOriginOnly);
  for (let hops = 0; ; hops++) {
    let res: Response;
    try {
      res = await fetch(target, {
        ...init,
        ...(sameOriginOnly ? { redirect: 'manual' as const } : undefined),
        headers: { ...headersFor(connection), ...(init.headers as Record<string, string> | undefined) },
      });
    } catch (err) {
      throw new ConnectionError(origin, err);
    }
    if (!sameOriginOnly) return res;
    const location = res.headers.get('Location');
    if (res.status < 300 || res.status >= 400 || !location) return res;
    // An unread body keeps the connection from being reused.
    await res.body?.cancel();
    let next: URL;
    try {
      next = new URL(location, target);
    } catch {
      throw new ConnectionError(origin, new Error(`リダイレクト先 URL が不正です (${res.status})`));
    }
    const method = (init.method ?? 'GET').toUpperCase();
    const canRepeat = res.status === 307 || res.status === 308 || method === 'GET' || method === 'HEAD';
    if (next.origin !== origin || !canRepeat || hops >= 3) {
      throw new ConnectionError(origin, new Error(`リダイレクト先へ認証情報を転送できません (${res.status} -> ${next.origin})`));
    }
    target = next;
  }
}

/** Calls the API of a Tasklog server over HTTP with an API key. */
export function httpTransport(connection: Connection, options?: { sameOriginOnly?: boolean }): Transport {
  return async (request) => {
    const query = new URLSearchParams(request.query).toString();
    const init: RequestInit = { method: request.method, headers: { Accept: 'application/json' } };
    if (request.body) {
      init.headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
      init.body = JSON.stringify(request.body);
    }
    const response = await fetchFrom(connection, query ? `${request.path}?${query}` : request.path, init, options);
    const text = await response.text();
    if (!(response.headers.get('Content-Type') ?? '').includes('application/json')) return { status: response.status, data: text };
    try {
      return { status: response.status, data: JSON.parse(text) };
    } catch {
      return { status: response.status, data: text };
    }
  };
}
