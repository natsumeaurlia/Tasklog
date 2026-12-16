import type { Context, Next } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { isDiagramBundle, MAX_BUNDLE_REQUEST_BYTES } from '../spec/diagrams/bundle.ts';
import { DRAWIO_ORIGIN } from '../spec/diagrams/drawio.ts';
import { error } from './http.ts';

/** Only the authenticated external-editor document sets this header. The default SPA/API policy stays unchanged. */
export const DRAWIO_DOCUMENT_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "worker-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' blob: data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  'frame-src ' + DRAWIO_ORIGIN,
].join('; ');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LARGE_BODY_PATH_RE = /^\/api\/(migration\/json\/import|diagrams\/[^/]+\/blobs|projects\/[^/]+\/(files\/upload|import\/csv))$/;
/** Responses that carry a stored file rather than an app page, so they get no app CSP. */
const ATTACHMENT_DOWNLOAD_RE = /^\/api\/(attachments\/[^/]+\/download|share\/files\/[^/]+\/items\/[^/]+)$/;

/** Paths probed by automated vulnerability scanners that never exist in Tasklog. */
const BLOCKED_PROBE_PATH_RE =
  /^\/(?:\.env(?:\.|$)|\.git(?:\/|$)|\.hg(?:\/|$)|\.svn(?:\/|$)|\.htaccess$|\.htpasswd$|\.ds_store$|\.aws(?:\/|$)|wp-admin(?:\/|$)|wp-login\.php$|wp-content(?:\/|$)|wp-includes(?:\/|$)|xmlrpc\.php$|phpinfo\.php$|phpmyadmin(?:\/|$)|cgi-bin(?:\/|$)|actuator(?:\/|$)|vendor\/phpunit(?:\/|$))/i;

const HSTS_HEADER = 'max-age=31536000; includeSubDomains';

// These URLs hold a file share token. Every answer, the middleware's own included, stays out of caches,
// search results and the Referer of a page they lead to.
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

function requestLimit(maxBytes: number, message: string) {
  const reject = () => error(message, 413, 'PAYLOAD_TOO_LARGE');
  return { maxBytes, reject, limiter: bodyLimit({ maxSize: maxBytes, onError: reject }) };
}

const defaultBodyLimit = requestLimit(2 * 1024 * 1024, 'リクエストサイズが大きすぎます（上限 2MB）');
const largeBodyLimit = requestLimit(50 * 1024 * 1024, 'アップロードサイズが大きすぎます（上限 50MB）');
const diagramBodyLimit = requestLimit(MAX_BUNDLE_REQUEST_BYTES, '図の一括保存サイズが大きすぎます（ファイル合計の上限 4MB）');

function isCsrfExemptPath(pathname: string): boolean {
  return (
    pathname === '/api/webhooks/github' ||
    pathname.startsWith('/api/scim/') ||
    pathname.startsWith('/api/share/') ||
    pathname === '/api/mcp'
  );
}

/**
 * Only headers count: a form on another site can put `?apiKey=` in its URL but cannot set a header.
 * The session cookie cancels them, since resolveRequestGate signs in with it when the key or token does not work.
 * It is matched on the raw header because parseCookies throws on a value it cannot decode.
 */
export function hasAuthHeaderWithoutSession(request: Request): boolean {
  const header = request.headers.get('X-API-Key') || request.headers.get('Authorization');
  return Boolean(header) && !/(?:^|;)\s*tasklog_session\s*=/.test(request.headers.get('Cookie') ?? '');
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

  const path = c.req.path;
  if (!path.startsWith('/api/') || isCsrfExemptPath(path) || hasAuthHeaderWithoutSession(request)) {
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
  const raw = c.req.raw;
  if (!raw.body) return invokeNext(next);
  const bundle =
    raw.method === 'POST' &&
    /^\/api\/diagrams\/[^/]+\/(revisions|preview)$/.test(pathname) &&
    isDiagramBundle(raw.headers.get('Content-Type'));
  const { limiter, maxBytes, reject } = bundle ? diagramBodyLimit : LARGE_BODY_PATH_RE.test(pathname) ? largeBodyLimit : defaultBodyLimit;

  // When Content-Length is known and non-chunked, Hono's bodyLimit checks the header without touching the stream.
  if (raw.headers.has('content-length') && !raw.headers.has('transfer-encoding')) {
    const res = await limiter(c, next as Next);
    return res instanceof Response ? res : undefined;
  }

  // Both diagram handlers cap the stream in revisionInput after checking access.
  // Avoid reading a second copy of the bundle before that check.
  if (bundle) return invokeNext(next);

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
      return reject();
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
  const path = c.req.path;
  const headersMiddleware = ATTACHMENT_DOWNLOAD_RE.test(path) ? honoAttachmentHeaders : honoSecureHeaders;
  // These two are the issue share routes with the token `files`.
  const shareFiles = /^\/api\/share\/files\/(?!(?:comments|approve)$)/.test(c.req.path);
  const outcome = { shortCircuited: false };

  const runProtected = async () => {
    if (isBlockedEdgeProbe(request.url) || (shareFiles && c.req.path !== url.pathname)) {
      c.res = error('Not Found', 404, 'NOT_FOUND');
      outcome.shortCircuited = true;
      return;
    }
    const res = await enforceCsrf(c, async () => {
      if (!SAFE_METHODS.has(request.method) && path.startsWith('/api/')) {
        return enforceBodyLimit(c, path, next);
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
  if (shareFiles) {
    for (const [name, value] of Object.entries(PUBLIC_FILE_SHARE_HEADERS)) c.res.headers.set(name, value);
  }
  if (outcome.shortCircuited) return c.res;
}
