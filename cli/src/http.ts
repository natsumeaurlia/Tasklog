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
  const headers: Record<string, string> = { 'User-Agent': `tasklog-cli/${VERSION}` };
  if (connection.apiKey) headers['X-API-Key'] = connection.apiKey;
  return headers;
}

/** The whole seconds a `Retry-After` header asks for, or undefined when it gives none. */
function retryAfterOf(response: Response): number | undefined {
  const raw = response.headers.get('Retry-After');
  if (!raw) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

/** Sends a request to the server as it is and returns the response as it is. */
export async function fetchFrom(connection: Connection, path: string, init: RequestInit = {}): Promise<Response> {
  const target = new URL(path, connection.url);
  try {
    return await fetch(target, {
      ...init,
      headers: { ...headersFor(connection), ...(init.headers as Record<string, string> | undefined) },
    });
  } catch (err) {
    throw new ConnectionError(target.origin, err);
  }
}

/** Calls the API of a Tasklog server over HTTP with an API key. */
export function httpTransport(connection: Connection): Transport {
  return async (request) => {
    const query = new URLSearchParams(request.query).toString();
    const init: RequestInit = { method: request.method, headers: { Accept: 'application/json' } };
    if (request.body) {
      init.headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
      init.body = JSON.stringify(request.body);
    }
    const response = await fetchFrom(connection, query ? `${request.path}?${query}` : request.path, init);
    const text = await response.text();
    const meta = { status: response.status, retryAfter: retryAfterOf(response) };
    if (!(response.headers.get('Content-Type') ?? '').includes('application/json')) return { ...meta, data: text };
    try {
      return { ...meta, data: JSON.parse(text) };
    } catch {
      return { ...meta, data: text };
    }
  };
}
