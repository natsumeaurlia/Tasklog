import type { Transport } from '../../spec/client.ts';
import { VERSION } from '../../spec/version.ts';
import type { Connection } from './io.ts';

/** The server could not be reached, or sent the request on to somewhere else. */
export class ConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionError';
  }
}

function unreachable(url: string, cause: unknown): ConnectionError {
  const reason = cause instanceof Error ? ((cause.cause as Error | undefined)?.message ?? cause.message) : String(cause);
  return new ConnectionError(`サーバーに接続できません: ${url}（${reason}）`);
}

/**
 * Where a redirect points, or null when the response is no redirect. Only a 3xx is one: a 201 names in Location what
 * it created, and is the answer itself.
 */
function redirectTarget(response: Response, from: URL): string | null {
  const location = response.headers.get('Location');
  if (location === null || response.status < 300 || response.status > 399) return null;
  try {
    // Only where it leads: credentials, a query or a fragment in it may be secrets, and the message ends up in logs.
    const target = new URL(location, from);
    return target.protocol === 'http:' || target.protocol === 'https:' ? `${target.origin}${target.pathname}` : target.protocol;
  } catch {
    return '（URL として読めない転送先）';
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

/**
 * Sends a request to the server as it is and returns the response as it is. A redirect is not followed: fetch would
 * send the API key header and a device code in the body on to wherever it points, which may be another server.
 */
export async function fetchFrom(connection: Connection, path: string, init: RequestInit = {}): Promise<Response> {
  const target = new URL(path, connection.url);
  let response: Response;
  try {
    response = await fetch(target, {
      ...init,
      redirect: 'manual',
      headers: { ...headersFor(connection), ...(init.headers as Record<string, string> | undefined) },
    });
  } catch (err) {
    throw unreachable(target.origin, err);
  }
  const redirect = redirectTarget(response, target);
  if (redirect === null) return response;
  await response.body?.cancel();
  throw new ConnectionError(
    `${target.origin} から ${redirect} へ転送されました。API キーや認証コードを別の場所へ送らないよう、転送には従いません。転送先が正しい Tasklog なら、その URL で tasklog auth login をやり直してください`
  );
}

/** Calls the API of a Tasklog server over HTTP with an API key. */
export function httpTransport(connection: Connection): Transport {
  return async (request) => {
    const query = new URLSearchParams(request.query).toString();
    const init: RequestInit = { method: request.method, headers: { Accept: 'application/json' }, signal: request.signal };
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
