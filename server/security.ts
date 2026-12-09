import type { Context, Next } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { sessionCookieOf } from './auth.ts';
import { error } from './http.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LARGE_BODY_PATH_RE = /^\/api\/(migration\/json\/import|projects\/[^/]+\/(files\/upload|import\/csv))$/;
/** Responses that carry a stored file rather than an app page, so they get no app CSP. */
const ATTACHMENT_DOWNLOAD_RE = /^\/api\/(attachments\/[^/]+\/download|share\/files\/[^/]+\/items\/[^/]+)$/;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const LARGE_MAX_BODY_BYTES = 50 * 1024 * 1024;

/** Paths probed by automated vulnerability scanners that never exist in Tasklog. */
const BLOCKED_PROBE_PATH_RE =
  /^\/(?:\.env(?:\.|$)|\.git(?:\/|$)|\.hg(?:\/|$)|\.svn(?:\/|$)|\.htaccess$|\.htpasswd$|\.ds_store$|\.aws(?:\/|$)|wp-admin(?:\/|$)|wp-login\.php$|wp-content(?:\/|$)|wp-includes(?:\/|$)|xmlrpc\.php$|phpinfo\.php$|phpmyadmin(?:\/|$)|cgi-bin(?:\/|$)|actuator(?:\/|$)|vendor\/phpunit(?:\/|$))/i;

const HSTS_HEADER = 'max-age=31536000; includeSubDomains';

const PUBLIC_FILE_SHARE_PATH = '/api/share/files/';
/**
 * Headers of every answer under the public file share routes, those the middleware gives before a handler runs
 * included. Their URLs hold the token, so no Referer may carry it to another site.
 */
const PUBLIC_FILE_SHARE_HEADERS: Readonly<Record<string, string>> = {
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
};

const BASE_SECURE_HEADER_OPTIONS: NonNullable<Parameters<typeof secureHeaders>[0]> = {
  overwrite: false,
  removePoweredBy: true,
  strictTransportSecurity: false,
  xFrameOptions: 'DENY',
  xContentTypeOptions: 'nosniff',
  referrerPolicy: 'strict-origin-when-cross-origin',
  crossOriginOpenerPolicy: 'same-origin',
  crossOriginResourcePolicy: 'same-origin',
  permissionsPolicy: {
    camera: [],
    microphone: [],
    geolocation: [],
    payment: [],
    usb: [],
  },
};

const honoSecureHeaders = secureHeaders({
  ...BASE_SECURE_HEADER_OPTIONS,
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    fontSrc: ["'self'"],
    connectSrc: ["'self'"],
    mediaSrc: ["'self'", 'blob:'],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
  },
});

const honoAttachmentHeaders = secureHeaders({
  ...BASE_SECURE_HEADER_OPTIONS,
});

const defaultBodyLimit = bodyLimit({
  maxSize: DEFAULT_MAX_BODY_BYTES,
  onError: () => error('リクエストサイズが大きすぎます（上限 2MB）', 413, 'PAYLOAD_TOO_LARGE'),
});

const largeBodyLimit = bodyLimit({
  maxSize: LARGE_MAX_BODY_BYTES,
  onError: () => error('アップロードサイズが大きすぎます（上限 50MB）', 413, 'PAYLOAD_TOO_LARGE'),
});

function isCsrfExemptPath(pathname: string): boolean {
  return (
    pathname === '/api/webhooks/github' ||
    pathname.startsWith('/api/scim/') ||
    pathname.startsWith('/api/share/') ||
    pathname === '/api/mcp'
  );
}

/**
 * The request authenticates with something a browser does not attach on its own, so a forged cross-site request
 * cannot carry it. A session cookie rules this out: the cookie signs the request in whenever the other value is
 * not a working API key, and this check runs before that is known.
 */
function hasNonCookieAuth(request: Request): boolean {
  if (sessionCookieOf(request)) return false;
  const url = new URL(request.url);
  return Boolean(request.headers.get('X-API-Key') || request.headers.get('Authorization') || url.searchParams.get('apiKey'));
}

function isTrustedOrigin(origin: string, requestUrl: string): boolean {
  return origin === new URL(requestUrl).origin;
}

const honoCsrf = csrf({
  origin: (origin, c) => isTrustedOrigin(origin, c.req.url),
  secFetchSite: (site) => site === 'same-origin' || site === 'none',
});

/** Detects automated vulnerability scanner probes and raw path traversal / null-byte payloads before touching D1. */
export function isBlockedEdgeProbe(rawUrl: string): boolean {
  if (/(?:%00|\0)/i.test(rawUrl)) return true;
  const rawPath = rawUrl.split('?', 1)[0];
  if (/(?:%2e%2e|%252e%252e|\.\.(?:\/|\\|%2f|%5c))/i.test(rawPath)) return true;
  let pathname: string;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    return true;
  }
  return BLOCKED_PROBE_PATH_RE.test(pathname);
}

/**
 * Checks CSRF headers for state-changing browser requests across both form and JSON content types.
 * Uses Hono's built-in `csrf()` for simple form/multipart/text requests and adds strict Origin / Sec-Fetch-Site
 * verification for JSON and other non-simple content types when browser fetch headers are present.
 */
async function invokeNext(next: () => Promise<unknown>): Promise<Response | undefined> {
  const res = await next();
  return res instanceof Response ? res : undefined;
}

async function enforceCsrf(c: Context, next: () => Promise<unknown>): Promise<Response | undefined> {
  const request = c.req.raw;
  if (SAFE_METHODS.has(request.method)) return invokeNext(next);

  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/') || isCsrfExemptPath(url.pathname) || hasNonCookieAuth(request)) {
    return invokeNext(next);
  }

  const origin = request.headers.get('Origin');
  const secFetchSite = request.headers.get('Sec-Fetch-Site');

  // Direct non-browser clients (CLI, tests) omit both Origin and Sec-Fetch-Site; browsers always attach at least one on mutations.
  if (origin !== null && !isTrustedOrigin(origin, request.url)) {
    return error('クロスサイトからの不正なリクエストは拒否されました', 403, 'CSRF_REJECTED');
  }
  if (secFetchSite !== null && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return error('クロスサイトからの不正なリクエストは拒否されました', 403, 'CSRF_REJECTED');
  }

  if (origin !== null || secFetchSite !== null) {
    try {
      await honoCsrf(c, async () => {});
    } catch (err) {
      if (err instanceof HTTPException && err.status === 403) {
        return error('クロスサイトからの不正なリクエストは拒否されました', 403, 'CSRF_REJECTED');
      }
      throw err;
    }
  }

  return invokeNext(next);
}

async function enforceBodyLimit(c: Context, pathname: string, next: () => Promise<unknown>): Promise<Response | undefined> {
  const isLarge = LARGE_BODY_PATH_RE.test(pathname);
  const limiter = isLarge ? largeBodyLimit : defaultBodyLimit;
  const maxBytes = isLarge ? LARGE_MAX_BODY_BYTES : DEFAULT_MAX_BODY_BYTES;
  const raw = c.req.raw;
  if (!raw.body) return invokeNext(next);

  // When Content-Length is known and non-chunked, Hono's bodyLimit checks the header without touching the stream.
  if (raw.headers.has('content-length') && !raw.headers.has('transfer-encoding')) {
    const res = await limiter(c, next as Next);
    return res instanceof Response ? res : undefined;
  }

  // On chunked streams in workerd, measure a clone so `c.req.raw` stays unconsumed and preserves `request.cf`.
  const reader = raw.clone().body?.getReader();
  if (!reader) return invokeNext(next);
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return error(
        isLarge ? 'アップロードサイズが大きすぎます（上限 50MB）' : 'リクエストサイズが大きすぎます（上限 2MB）',
        413,
        'PAYLOAD_TOO_LARGE'
      );
    }
  }
  return invokeNext(next);
}

function ensureMutableHeaders(c: Context): void {
  if (c.res.status === 101) return;
  try {
    c.res.headers.set('X-Content-Type-Options', c.res.headers.get('X-Content-Type-Options') ?? 'nosniff');
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers: new Headers(c.res.headers),
    });
  }
}

/**
 * Shared edge security middleware powered by Hono's built-in `secureHeaders`, `csrf`, and `bodyLimit`.
 * Guarded against double execution so both full Void apps (`middleware/00.security.ts`) and in-process
 * API route tests (`middleware/01.api.ts`) get identical protection.
 */
export async function applyEdgeSecurity(c: Context, next: () => Promise<unknown>): Promise<Response | void> {
  if ((c.get as (k: string) => unknown)('__tasklogSecurityApplied')) {
    return invokeNext(next);
  }
  (c.set as (k: string, v: unknown) => void)('__tasklogSecurityApplied', true);

  const request = c.req.raw;
  const url = new URL(request.url);
  const headersMiddleware = ATTACHMENT_DOWNLOAD_RE.test(url.pathname) ? honoAttachmentHeaders : honoSecureHeaders;
  const outcome = { shortCircuited: false };

  const runProtected = async () => {
    if (isBlockedEdgeProbe(request.url)) {
      c.res = error('Not Found', 404, 'NOT_FOUND');
      outcome.shortCircuited = true;
      return;
    }
    const res = await enforceCsrf(c, async () => {
      if (!SAFE_METHODS.has(request.method) && url.pathname.startsWith('/api/')) {
        return enforceBodyLimit(c, url.pathname, next);
      }
      return invokeNext(next);
    });
    if (res instanceof Response) {
      c.res = res;
      outcome.shortCircuited = true;
    }
    ensureMutableHeaders(c);
  };

  await headersMiddleware(c, runProtected);

  if (url.protocol === 'https:' && !c.res.headers.has('Strict-Transport-Security')) {
    c.res.headers.set('Strict-Transport-Security', HSTS_HEADER);
  }
  if (url.pathname.startsWith(PUBLIC_FILE_SHARE_PATH)) {
    for (const [name, value] of Object.entries(PUBLIC_FILE_SHARE_HEADERS)) c.res.headers.set(name, value);
  }
  if (outcome.shortCircuited) return c.res;
}
