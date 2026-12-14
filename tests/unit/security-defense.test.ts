import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import securityMiddleware from '../../middleware/00.security.ts';
import apiMiddleware from '../../middleware/01.api.ts';
import * as attachmentDownloadRoute from '../../routes/api/attachments/[id]/download.ts';
import * as loginRoute from '../../routes/api/auth/login.ts';
import * as resetConfirmRoute from '../../routes/api/auth/password-reset/confirm.ts';
import * as resetRoute from '../../routes/api/auth/password-reset/index.ts';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as healthRoute from '../../routes/api/health.ts';
import * as shareApproveRoute from '../../routes/api/share/[token]/approve.ts';
import * as shareCommentRoute from '../../routes/api/share/[token]/comments.ts';
import * as shareGetRoute from '../../routes/api/share/[token]/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import { consumeRateLimit, isRateLimited, pruneExpiredRateLimits, refundRateLimits } from '../../server/rate-limit.ts';
import { isBlockedEdgeProbe } from '../../server/security.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const PASSWORD = ['tasklog', '123'].join('');

async function createSecurityHarness(origin = 'http://localhost:8787') {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const STORAGE = createMemoryBucket();
  const env = { DB, STORAGE } as unknown as Env;
  const app = createRouteApp(
    env,
    {
      '/api/health': healthRoute,
      '/api/auth/login': loginRoute,
      '/api/auth/register': registerRoute,
      '/api/auth/password-reset': resetRoute,
      '/api/auth/password-reset/confirm': resetConfirmRoute,
      '/api/projects/:key/issues': issuesRoute,
      '/api/issues/:key': issueRoute,
      '/api/attachments/:id/download': attachmentDownloadRoute,
      '/api/share/:token': shareGetRoute,
      '/api/share/:token/comments': shareCommentRoute,
      '/api/share/:token/approve': shareApproveRoute,
    },
    { origin }
  );
  return { app, DB, sqlite, STORAGE, env };
}

describe('Layer 1 security headers and edge defense', () => {
  it('attaches strict CSP and security headers while omitting HSTS over plain HTTP', async () => {
    const { app } = await createSecurityHarness('http://localhost:8787');
    const res = await app.request('/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(res.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
    assert.equal(res.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
    assert.equal(res.headers.get('Strict-Transport-Security'), null);
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    const permissions = res.headers.get('Permissions-Policy') ?? '';
    assert.match(permissions, /camera=\(\)/);
    assert.match(permissions, /microphone=\(\)/);
  });

  it('adds HSTS over HTTPS and preserves attachment sandbox CSP without overwriting it', async () => {
    const { app, sqlite, STORAGE } = await createSecurityHarness('https://tasklog.example.com');
    const health = await app.request('/api/health');
    assert.equal(health.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');

    await STORAGE.put('DEMO/evil.html', '<script>alert(1)</script>');
    const inserted = sqlite
      .prepare(
        `INSERT INTO attachments (project_id, is_shared_file, is_folder, filename, content_type, size_bytes, r2_key, uploaded_by)
         VALUES (1, 1, 0, 'evil.html', 'text/html', 25, 'DEMO/evil.html', 1)`
      )
      .run();
    const apiKey = seededApiKey(sqlite, 'admin');
    const dl = await app.request(`/api/attachments/${Number(inserted.lastInsertRowid)}/download`, {
      headers: { 'X-API-Key': apiKey },
    });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('Content-Security-Policy'), "sandbox; default-src 'none'");
    assert.equal(dl.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(dl.headers.get('X-Frame-Options'), 'DENY');
  });

  it('runs cleanly when 00.security and 01.api are stacked together on both SPA and API paths', async () => {
    const { DB } = createMemoryDb();
    const app = new Hono();
    app.use(securityMiddleware as unknown as MiddlewareHandler);
    app.use(apiMiddleware as unknown as MiddlewareHandler);
    app.get('/', () => new Response('<html><body>Tasklog</body></html>', { headers: { 'Content-Type': 'text/html' } }));
    app.get('/api/health', () => new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } }));
    app.get('/projects/:key/board', (c) => c.text(c.req.param('key')));
    app.get('/api/projects/:key', (c) => c.json({ key: c.req.param('key') }));

    const pageRes = await app.request('https://tasklog.example.com/', {}, { DB });
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(pageRes.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');

    const page = await app.request('https://tasklog.example.com/projects/T%41SK/board', {}, { DB });
    assert.deepEqual([page.status, await page.text()], [200, 'TASK'], 'an encoded letter in a page path reaches the page');
    const api = await app.request('https://tasklog.example.com/api/projects/T%41SK', {}, { DB });
    assert.deepEqual([api.status, await api.json()], [200, { key: 'TASK' }], 'an encoded letter in an API path reaches the route');

    const probeRes = await app.request('https://tasklog.example.com/.env', {}, { DB });
    assert.equal(probeRes.status, 404);
    assert.equal(probeRes.headers.get('X-Content-Type-Options'), 'nosniff');
  });

  it('blocks scanner probes and path traversal patterns before touching routes', async () => {
    const blockedUrls = [
      'https://tasklog.example.com/.env',
      'https://tasklog.example.com/.env.local',
      'https://tasklog.example.com/.git/config',
      'https://tasklog.example.com/wp-login.php',
      'https://tasklog.example.com/wp-admin/install.php',
      'https://tasklog.example.com/xmlrpc.php',
      'https://tasklog.example.com/api/projects/%2e%2e/etc/passwd',
      'https://tasklog.example.com/api/health?x=%00',
    ];
    for (const url of blockedUrls) {
      assert.equal(isBlockedEdgeProbe(url), true, `expected blocked: ${url}`);
    }

    const allowedUrls = [
      'https://tasklog.example.com/',
      'https://tasklog.example.com/api/health',
      'https://tasklog.example.com/api/projects/TASK/issues',
      'https://tasklog.example.com/api/share/abcdef123456',
    ];
    for (const url of allowedUrls) {
      assert.equal(isBlockedEdgeProbe(url), false, `expected allowed: ${url}`);
    }

    const { app } = await createSecurityHarness('https://tasklog.example.com');
    const traversal = await app.request('/api/projects/%252e%252e/etc/passwd');
    assert.equal(traversal.status, 404);
    assert.equal(traversal.data.error.code, 'NOT_FOUND');

    const nullByte = await app.request('/api/health?x=%00');
    assert.equal(nullByte.status, 404);
    assert.equal(nullByte.data.error.code, 'NOT_FOUND');
  });

  it('rejects cross-site CSRF mutations while allowing same-origin and API key callers', async () => {
    const { app, sqlite } = await createSecurityHarness('https://tasklog.example.com');
    const loginRes = await app.request('/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@tasklog.example', password: PASSWORD },
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers
      .getSetCookie()
      .find((v) => v.startsWith('tasklog_session='))!
      .split(';')[0];

    const crossOriginJson = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      body: { summary: 'csrf attempt' },
    });
    assert.equal(crossOriginJson.status, 403);
    assert.equal(crossOriginJson.data.error.code, 'CSRF_REJECTED');

    const crossSiteSecFetchOnly = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
      body: { summary: 'csrf attempt without origin' },
    });
    assert.equal(crossSiteSecFetchOnly.status, 403);
    assert.equal(crossSiteSecFetchOnly.data.error.code, 'CSRF_REJECTED');

    const crossSiteForm = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://evil.example',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: { summary: 'csrf form' },
    });
    assert.equal(crossSiteForm.status, 403);
    assert.equal(crossSiteForm.data.error.code, 'CSRF_REJECTED');

    const sameOrigin = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://tasklog.example.com', 'Sec-Fetch-Site': 'same-origin' },
      body: { summary: 'same origin issue' },
    });
    assert.equal(sameOrigin.status, 201);

    const extRes = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'chrome-extension://abcdefghijklmnop', 'Sec-Fetch-Site': 'cross-site' },
      body: { summary: 'extension issue' },
    });
    assert.equal(extRes.status, 403);
    assert.equal(extRes.data.error.code, 'CSRF_REJECTED');

    const apiKey = seededApiKey(sqlite, 'admin');
    const keyRes = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, Origin: 'https://external-client.example' },
      body: { summary: 'api key issue' },
    });
    assert.equal(keyRes.status, 201);

    const scriptRes = await app.request(`/api/projects/TASK/issues?apiKey=${apiKey}`, {
      method: 'POST',
      body: { summary: 'script issue' },
    });
    assert.equal(scriptRes.status, 201);

    const bearerRes = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cookie.split('=')[1]}`, Origin: 'https://external-client.example' },
      body: { summary: 'bearer session issue' },
    });
    assert.equal(bearerRes.status, 201);
  });

  for (const [credential, path, headers, name] of [
    ['an apiKey parameter', '/api/issues/TASK-2?apiKey=pk_nothing', {}, 'tasklog_session='],
    ['an X-API-Key header', '/api/issues/TASK-2', { 'X-API-Key': 'pk_nothing' }, 'tasklog_session='],
    ['an Authorization header', '/api/issues/TASK-2', { Authorization: 'Bearer nothing' }, 'tasklog_session='],
    ['an X-API-Key header', '/api/issues/TASK-2', { 'X-API-Key': 'pk_nothing' }, 'tasklog_session ='],
    ['an Authorization header', '/api/issues/TASK-2', { Authorization: 'Bearer nothing' }, 'tasklog_session ='],
    ['an X-API-Key header', '/api/issues/TASK-2', { 'X-API-Key': 'pk_nothing' }, 'tasklog_session\t='],
    ['an Authorization header', '/api/issues/TASK-2', { Authorization: 'Bearer nothing' }, 'tasklog_session\t='],
    ['an X-API-Key header', '/api/issues/TASK-2', { 'X-API-Key': 'pk_nothing' }, 'other=1; tasklog_session='],
    ['an Authorization header', '/api/issues/TASK-2', { Authorization: 'Bearer nothing' }, 'other=1;tasklog_session='],
  ] as const) {
    it(`rejects a cross-site request with the cookie ${JSON.stringify(name)} and an unusable key in ${credential}`, async () => {
      const { app, sqlite } = await createSecurityHarness('https://tasklog.example.com');
      const cookie = sessionCookieFor(sqlite, userIdOf(sqlite, 'sato')).replace('tasklog_session=', name);
      const res = await app.request(path, {
        method: 'DELETE',
        headers: { ...headers, Cookie: cookie, Origin: 'https://other.example.com', 'Sec-Fetch-Site': 'same-site' },
      });
      assert.equal(res.status, 403);
      assert.equal(res.data.error.code, 'CSRF_REJECTED');
      assert.ok(sqlite.prepare("SELECT 1 FROM issues WHERE issue_key = 'TASK-2'").get());
    });
  }

  it('refuses a sign-in form from another site that adds an apiKey parameter', async () => {
    const { app } = await createSecurityHarness('https://tasklog.example.com');
    const res = await app.request('/api/auth/login?apiKey=pk_nothing', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      body: new URLSearchParams({ email: 'admin@tasklog.example', password: PASSWORD }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.data.error.code, 'CSRF_REJECTED');
    assert.deepEqual(res.headers.getSetCookie(), []);
  });

  it('accepts an API key sent with a cookie that does not decode', async () => {
    const { app, sqlite } = await createSecurityHarness('https://tasklog.example.com');
    const res = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin'), Cookie: 'x=%', Origin: 'https://external-client.example' },
      body: { summary: 'api key issue' },
    });
    assert.equal(res.status, 201);
  });

  it('gates an API path however its characters are percent-encoded', async () => {
    const { app, sqlite } = await createSecurityHarness('https://tasklog.example.com');
    const oversized = await app.request('/%61pi/projects/TASK/issues', {
      method: 'POST',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin'), 'Content-Length': String(3 * 1024 * 1024) },
      body: { summary: 'small body with oversized content-length' },
    });
    assert.deepEqual([oversized.status, oversized.data.error?.code], [413, 'PAYLOAD_TOO_LARGE']);

    sqlite.prepare('UPDATE org_settings SET ip_restriction_enabled = 1, allowed_ips_json = ? WHERE id = 1').run('["203.0.113.0/24"]');
    const encoded = await app.request('/%61pi/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.1' },
      body: { email: 'admin@tasklog.example', password: PASSWORD },
    });
    assert.deepEqual([encoded.status, encoded.data.error?.code], [403, 'IP_NOT_ALLOWED']);
    const crossSite = await app.request('/%61pi/auth/register', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.5', Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      body: { email: 'x@example.com', name: 'x', password: PASSWORD },
    });
    assert.deepEqual([crossSite.status, crossSite.data.error?.code], [403, 'CSRF_REJECTED']);
  });

  it('enforces the 2MB body limit on standard API routes', async () => {
    const { app, sqlite } = await createSecurityHarness('https://tasklog.example.com');
    const apiKey = seededApiKey(sqlite, 'admin');
    const oversized = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'Content-Length': String(3 * 1024 * 1024) },
      body: { summary: 'small body with oversized content-length' },
    });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.data.error.code, 'PAYLOAD_TOO_LARGE');
  });
});

describe('Layer 1 built-in D1 rate limiting', () => {
  it('tracks fixed-window limits, expires cleanly, and prunes old buckets', async () => {
    const { DB } = createMemoryDb();
    const baseMs = Date.parse('2026-06-01T00:00:00Z');
    const r1 = await consumeRateLimit(DB, { key: 'test:ip:1.2.3.4', limit: 2, windowSec: 60 }, baseMs);
    const r2 = await consumeRateLimit(DB, { key: 'test:ip:1.2.3.4', limit: 2, windowSec: 60 }, baseMs + 1000);
    const r3 = await consumeRateLimit(DB, { key: 'test:ip:1.2.3.4', limit: 2, windowSec: 60 }, baseMs + 2000);

    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, false);
    assert.ok(r3.retryAfterSec >= 50);

    const locked = await isRateLimited(DB, 'test:ip:1.2.3.4', 2, baseMs + 3000);
    assert.equal(locked.allowed, false);

    const reset = await consumeRateLimit(DB, { key: 'test:ip:1.2.3.4', limit: 2, windowSec: 60 }, baseMs + 61_000);
    assert.equal(reset.allowed, true);
    assert.equal(reset.count, 1);

    const pruned = await pruneExpiredRateLimits(DB, baseMs + 130_000);
    assert.equal(pruned, 1);
  });

  it('gives a slot back only to the window it was taken in', async () => {
    const { DB } = createMemoryDb();
    const rule = { key: 'test:refund', limit: 5, windowSec: 60 };
    const baseMs = Date.parse('2026-06-01T00:00:00Z');
    const first = await consumeRateLimit(DB, rule, baseMs);
    await consumeRateLimit(DB, rule, baseMs + 61_000);
    await refundRateLimits(DB, [{ key: rule.key, resetAt: first.resetAt }]);
    assert.equal((await isRateLimited(DB, rule.key, rule.limit, baseMs + 62_000)).count, 1);
  });

  it('locks password login after 10 failures for the same IP and account, and resets on success', async () => {
    const { app } = await createSecurityHarness('https://tasklog.example.com');
    const ipHeader = { 'CF-Connecting-IP': '198.51.100.10' };

    for (let i = 0; i < 10; i++) {
      const fail = await app.request('/api/auth/login', {
        method: 'POST',
        headers: ipHeader,
        body: { email: 'admin@tasklog.example', password: 'wrong-password' },
      });
      assert.equal(fail.status, 401);
    }

    const blocked = await app.request('/api/auth/login', {
      method: 'POST',
      headers: ipHeader,
      body: { email: 'admin@tasklog.example', password: PASSWORD },
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.data.error.code, 'RATE_LIMITED');
    assert.ok(Number(blocked.headers.get('Retry-After')) >= 1);

    // Another client IP can still sign in and resets its own account failure counter after fewer failures.
    const otherIp = { 'CF-Connecting-IP': '198.51.100.11' };
    for (let i = 0; i < 5; i++) {
      const fail = await app.request('/api/auth/login', {
        method: 'POST',
        headers: otherIp,
        body: { email: 'admin@tasklog.example', password: 'wrong-password' },
      });
      assert.equal(fail.status, 401);
    }
    const ok = await app.request('/api/auth/login', {
      method: 'POST',
      headers: otherIp,
      body: { email: 'admin@tasklog.example', password: PASSWORD },
    });
    assert.equal(ok.status, 200);
  });

  it('rate-limits public share token brute-forcing after repeated 404 misses', async () => {
    const { app } = await createSecurityHarness('https://tasklog.example.com');
    const ipHeader = { 'CF-Connecting-IP': '203.0.113.50' };

    for (let i = 0; i < 30; i++) {
      const miss = await app.request(`/api/share/nonexistent-token-${i}`, { headers: ipHeader });
      assert.equal(miss.status, 404);
    }

    const blocked = await app.request('/api/share/nonexistent-token-31', { headers: ipHeader });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.data.error.code, 'RATE_LIMITED');
  });

  it('rate-limits password reset requests per IP', async () => {
    const { app } = await createSecurityHarness('https://tasklog.example.com');
    const ipHeader = { 'CF-Connecting-IP': '203.0.113.77' };

    for (let i = 0; i < 15; i++) {
      const res = await app.request('/api/auth/password-reset', {
        method: 'POST',
        headers: ipHeader,
        body: { email: 'admin@tasklog.example' },
      });
      assert.notEqual(res.status, 429);
    }

    const blocked = await app.request('/api/auth/password-reset', {
      method: 'POST',
      headers: ipHeader,
      body: { email: 'admin@tasklog.example' },
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.data.error.code, 'RATE_LIMITED');
  });
});
