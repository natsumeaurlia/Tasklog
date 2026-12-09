import type { Transport } from '../../spec/client.ts';
import { VERSION } from '../../spec/version.ts';
import type { Connection } from './io.ts';

/** The server could not be reached, or sent the request on to another origin. */
export class ConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionError';
  }
}

/** The server at `url` could not be reached, for `cause`. */
export function unreachable(url: string, cause: unknown): ConnectionError {
  const reason = cause instanceof Error ? ((cause.cause as Error | undefined)?.message ?? cause.message) : String(cause);
  return new ConnectionError(`サーバーに接続できません: ${url}（${reason}）`);
}

/**
 * The statuses fetch follows. Any other 3xx, as one without a Location, is the answer itself, as it was to tasklog 2.2,
 * except a 300 to an import's GET or HEAD (see `FetchOptions`).
 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** As many redirects as fetch follows before it gives up. */
const MAX_REDIRECTS = 20;
/** The headers that describe a body, dropped with the body when a redirect turns the request into a GET. */
const BODY_HEADERS = new Set(['content-encoding', 'content-language', 'content-location', 'content-type']);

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

/** The request to send on after a redirect with `status`: as fetch does, a POST after 301 or 302, and anything but GET or HEAD after 303, become a GET without a body. */
function redirectedRequest(status: number, init: RequestInit): RequestInit {
  const method = (init.method ?? 'GET').toUpperCase();
  if (!(((status === 301 || status === 302) && method === 'POST') || (status === 303 && method !== 'GET' && method !== 'HEAD')))
    return init;
  const headers = Object.fromEntries(
    Object.entries(init.headers as Record<string, string>).filter(([name]) => !BODY_HEADERS.has(name.toLowerCase()))
  );
  return { ...init, method: 'GET', body: undefined, headers };
}

/**
 * The Location a server sent, as fetch reads it before resolving it. Headers hold each byte of a value as one character,
 * and some servers send a path in UTF-8 without encoding it: as Node's fetch does, a value with any character outside
 * printable ASCII is read back as UTF-8, or `new URL` would encode every byte of it on its own. A BOM at the start
 * stays a character of the URL, as it does to fetch.
 */
function locationText(raw: string): string {
  const codes = Array.from(raw, (char) => char.charCodeAt(0));
  if (codes.every((code) => code >= 0x20 && code <= 0x7e) || codes.some((code) => code > 0xff)) return raw;
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(Uint8Array.from(codes));
}

/** Refuses a redirect to another origin, naming only the origin it leads to: the rest of it may hold secrets, and the message ends up in logs. */
function toAnotherOrigin(from: URL, to: URL): ConnectionError {
  const where = to.protocol === 'http:' || to.protocol === 'https:' ? to.origin : to.protocol;
  return new ConnectionError(
    `${from.origin} から別の origin（${where}）へ転送されました。API キーや認証コードを別の場所へ送らないよう、別の origin への転送には従いません。転送先が正しい Tasklog なら、TASKLOG_URL / --url を転送先の URL（例: http から https）に直してください`
  );
}

/** What a request asks of the redirects it meets. Every request refuses a redirect to another origin. */
export interface FetchOptions {
  /**
   * Also refuses a redirect on the same origin that would not send the request again as it is, such as a POST that a
   * 301, 302 or 303 turns into a GET without its body. The imports ask for this, as what they send must arrive whole.
   * As the imports did before, an empty Location is then no redirect but the answer, as it would send the request
   * again to where it went, and a 300 with a Location is followed by a GET or HEAD.
   */
  sameOriginOnly?: boolean;
}

/** Refuses a redirect that would send on a request other than the one asked for, which an import cannot lose. */
function notRepeated(from: URL, status: number): ConnectionError {
  return new ConnectionError(
    `${from.origin} から ${status} で転送されました。この転送では同じ要求を送り直せないため、従いません。TASKLOG_URL / --url が Tasklog の URL そのものか確かめてください`
  );
}

/**
 * Sends a request to the server and returns its response. A redirect on the same origin is followed as fetch follows it,
 * headers and all, as tasklog 2.2 did, unless `sameOriginOnly` asks for the request to be sent on unchanged. A redirect
 * to another origin is not: fetch would send the API key header and a device code in the body on to it.
 */
export async function fetchFrom(connection: Connection, path: string, init: RequestInit = {}, options?: FetchOptions): Promise<Response> {
  const start = new URL(path, connection.url);
  let target = start;
  let request: RequestInit = {
    ...init,
    redirect: 'manual',
    headers: { ...headersFor(connection), ...(init.headers as Record<string, string> | undefined) },
  };
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    try {
      response = await fetch(target, request);
    } catch (err) {
      throw unreachable(start.origin, err);
    }
    const method = (request.method ?? 'GET').toUpperCase();
    const followed =
      REDIRECT_STATUSES.has(response.status) ||
      (options?.sameOriginOnly === true && response.status === 300 && (method === 'GET' || method === 'HEAD'));
    const raw = followed ? response.headers.get('Location') : null;
    const location = raw === null ? null : locationText(raw);
    // Judged on the text as it is read, so that no bytes the reading drops can make it lead back to where it went.
    if (location === null || (options?.sameOriginOnly && location === '')) return response;
    await response.body?.cancel();
    let next: URL;
    try {
      next = new URL(location, target);
    } catch (err) {
      throw unreachable(start.origin, err);
    }
    if (next.origin !== start.origin) throw toAnotherOrigin(start, next);
    if (redirects === MAX_REDIRECTS) throw unreachable(start.origin, new Error('redirect count exceeded'));
    const redirected = redirectedRequest(response.status, request);
    if (options?.sameOriginOnly && redirected !== request) throw notRepeated(start, response.status);
    request = redirected;
    target = next;
  }
}

/** Calls the API of a Tasklog server over HTTP with an API key. */
export function httpTransport(connection: Connection, options?: FetchOptions): Transport {
  return async (request) => {
    const query = new URLSearchParams(request.query).toString();
    const init: RequestInit = { method: request.method, headers: { Accept: 'application/json' }, signal: request.signal };
    if (request.body) {
      init.headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
      init.body = JSON.stringify(request.body);
    }
    const response = await fetchFrom(connection, query ? `${request.path}?${query}` : request.path, init, options);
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
