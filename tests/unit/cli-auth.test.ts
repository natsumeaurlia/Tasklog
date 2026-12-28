import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as cliAuthRequestRoute from '../../routes/api/cli-auth/requests/[code].ts';
import * as cliAuthRequestsRoute from '../../routes/api/cli-auth/requests/index.ts';
import * as cliAuthTokenRoute from '../../routes/api/cli-auth/token.ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as apiKeysRoute from '../../routes/api/users/me/api-keys/index.ts';
import { createSession, sha256Hex, sqlTime } from '../../server/auth.ts';
import { decideCliAuthRequest, pruneCliAuthRequests } from '../../server/cli-auth.ts';
import { findUser, updateUser } from '../../server/scim.ts';
import type { AuthUser, Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function harness() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/cli-auth/requests': cliAuthRequestsRoute,
    '/api/cli-auth/requests/:code': cliAuthRequestRoute,
    '/api/cli-auth/token': cliAuthTokenRoute,
    '/api/projects': projectsRoute,
    '/api/users/me/api-keys': apiKeysRoute,
  });
  const idOf = (h: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(h) as { id: number }).id;
  const sessionOf = async (h: string) => ({ Cookie: `tasklog_session=${(await createSession(DB, idOf(h))).token}` });
  const start = () =>
    app.request('/api/cli-auth/requests', { method: 'POST', body: { client_name: 'dev-laptop', client_version: '2.2.0' } });
  const poll = (device_code: string) => app.request('/api/cli-auth/token', { method: 'POST', body: { device_code } });
  const view = (code: string, headers: Record<string, string>) => app.request(`/api/cli-auth/requests/${code}`, { headers });
  const decide = (code: string, headers: Record<string, string>, body: Record<string, unknown>) =>
    app.request(`/api/cli-auth/requests/${code}`, { method: 'POST', headers, body });
  const countKeys = () => (sqlite.prepare('SELECT COUNT(*) AS c FROM api_keys').get() as { c: number }).c;
  return { DB, sqlite, app, idOf, sessionOf, start, poll, view, decide, countKeys };
}

describe('CLI sign-in through the browser', () => {
  it('stores hashed codes, issues a working key once on collection, and logs audit events', async () => {
    const h = await harness();
    const admin = await h.sessionOf('admin');
    const started = await h.start();
    assert.equal(started.status, 201);
    const { device_code: deviceCode, user_code: userCode, verification_path: path } = started.data;
    assert.match(deviceCode, /^[0-9a-f]{64}$/);
    assert.match(userCode, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    assert.equal(path, `/cli-auth?code=${userCode}`);

    const stored = h.sqlite.prepare('SELECT * FROM cli_auth_requests').get() as Record<string, unknown>;
    assert.equal(stored.device_code_hash, await sha256Hex(deviceCode));
    assert.equal(stored.user_code_hash, await sha256Hex(userCode.replace('-', '')));
    assert.ok(!Object.values(stored).some((v) => String(v).includes(deviceCode) || String(v).includes(userCode.replace('-', ''))));

    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'pending' });
    assert.equal((await h.view(userCode.replace('-', '').toLowerCase(), admin)).data.request.client_name, 'dev-laptop');

    const keysBefore = h.countKeys();
    assert.deepEqual((await h.decide(userCode, admin, { action: 'approve', user_id: 'admin', expires_in_days: 30 })).data, {
      ok: true,
      status: 'approved',
    });
    assert.equal(h.countKeys(), keysBefore, 'approving alone creates no key');

    const taken = await h.poll(deviceCode);
    assert.equal(taken.data.status, 'approved');
    assert.match(taken.data.api_key, /^pk_[0-9a-f]{40}$/);
    assert.deepEqual(taken.data.user, { user_id: 'admin', name: '山田 太郎' });

    const asKey = { 'X-API-Key': taken.data.api_key };
    assert.equal((await h.app.request('/api/projects', { headers: asKey })).status, 200);
    assert.equal((await h.app.request('/api/users/me/api-keys', { headers: asKey })).data.error.code, 'SESSION_REQUIRED');
    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'expired' });
    assert.equal(h.countKeys(), keysBefore + 1);
    const audit = h.sqlite
      .prepare("SELECT action, target FROM audit_logs WHERE action IN ('CLIのログインを許可', 'APIキーを発行') ORDER BY id")
      .all() as {
      action: string;
      target: string;
    }[];
    assert.deepEqual(
      audit.map((r) => [r.action, r.target]),
      [
        ['CLIのログインを許可', 'dev-laptop'],
        ['APIキーを発行', 'tasklog CLI（dev-laptop）'],
      ]
    );
  });

  it('requires a browser session without pending MFA and blocks cross-site approvals', async () => {
    const h = await harness();
    const { user_code: userCode } = (await h.start()).data;
    const asKey = { 'X-API-Key': seededApiKey(h.sqlite, 'admin') };
    assert.equal((await h.view(userCode, asKey)).data.error.code, 'SESSION_REQUIRED');
    assert.equal((await h.decide(userCode, asKey, { action: 'approve', user_id: 'admin' })).data.error.code, 'SESSION_REQUIRED');
    assert.equal((await h.view(userCode, {})).status, 401);

    const admin = await h.sessionOf('admin');
    const csrf = await h.app.request(`/api/cli-auth/requests/${userCode}?apiKey=junk`, {
      method: 'POST',
      headers: { ...admin, Origin: 'http://intranet.localhost:8787', 'Sec-Fetch-Site': 'same-site', 'X-API-Key': 'junk' },
      body: { action: 'approve', user_id: 'admin' },
    });
    assert.deepEqual([csrf.status, csrf.data.error?.code], [403, 'CSRF_REJECTED']);
    h.sqlite.prepare('UPDATE org_settings SET require_mfa = 1 WHERE id = 1').run();
    assert.equal((await h.decide(userCode, admin, { action: 'approve', user_id: 'admin' })).data.error.code, 'MFA_SETUP_REQUIRED');
  });

  it('binds approval to displayed user_id, validates options, and handles denial/expiry/suspension/retry', async () => {
    const h = await harness();
    const admin = await h.sessionOf('admin');
    const sato = await h.sessionOf('sato');
    const first = (await h.start()).data;
    assert.equal(
      (await h.decide(first.user_code, sato, { action: 'approve', user_id: 'admin' })).data.error.code,
      'CLI_AUTH_ACCOUNT_CHANGED'
    );
    assert.equal((await h.decide(first.user_code, sato, { action: 'approve', user_id: 'sato', expires_in_days: 7 })).status, 400);
    assert.equal((await h.decide(first.user_code, sato, { action: 'maybe', user_id: 'sato' })).status, 400);
    assert.deepEqual((await h.decide(first.user_code, sato, { action: 'deny', user_id: 'sato' })).data, { ok: true, status: 'denied' });
    assert.deepEqual((await h.poll(first.device_code)).data, { status: 'denied' });
    assert.equal((await h.decide(first.user_code, sato, { action: 'approve', user_id: 'sato' })).data.error.code, 'CLI_AUTH_NOT_PENDING');

    const second = (await h.start()).data;
    assert.equal((await h.decide(second.user_code, sato, { action: 'approve', user_id: 'sato', expires_in_days: null })).status, 200);
    const satoId = String(h.idOf('sato'));
    const req = new Request('https://tasklog.test/api/scim/v2/Users');
    await updateUser({ DB: h.DB }, (await findUser(h.DB, satoId))!, { active: false }, req);
    await updateUser({ DB: h.DB }, (await findUser(h.DB, satoId))!, { active: true }, req);
    assert.deepEqual((await h.poll(second.device_code)).data, { status: 'denied' });

    // In-flight approval using a session invalidated by SCIM suspension fails even if reactivated before write.
    const inflight = (await h.start()).data;
    const satoUser = h.sqlite
      .prepare("SELECT id, user_id, email, name, role, avatar_color, avatar_url, created_at FROM users WHERE user_id = 'sato'")
      .get() as unknown as AuthUser;
    const approveReq = new Request(`https://tasklog.test/api/cli-auth/requests/${inflight.user_code}`, { method: 'POST', headers: sato });
    await updateUser({ DB: h.DB }, (await findUser(h.DB, satoId))!, { active: false }, req);
    await updateUser({ DB: h.DB }, (await findUser(h.DB, satoId))!, { active: true }, req);
    assert.equal(
      (await decideCliAuthRequest(h.DB, satoUser, approveReq, inflight.user_code, { action: 'approve', user_id: 'sato' })).status,
      409
    );
    assert.deepEqual((await h.poll(inflight.device_code)).data, { status: 'pending' });

    const third = (await h.start()).data;
    await h.decide(third.user_code, admin, { action: 'approve', user_id: 'admin' });
    h.sqlite.exec("CREATE TRIGGER refuse_key BEFORE INSERT ON api_keys BEGIN SELECT RAISE(ABORT, 'disk error'); END");
    assert.equal((await h.poll(third.device_code)).status, 500);
    h.sqlite.exec('DROP TRIGGER refuse_key');
    assert.equal((await h.poll(third.device_code)).data.status, 'approved');

    const fourth = (await h.start()).data;
    h.sqlite.prepare('UPDATE cli_auth_requests SET expires_at = ?').run(sqlTime(Date.now() - 1000));
    assert.equal((await h.view(fourth.user_code, admin)).data.error.code, 'CLI_AUTH_NOT_FOUND');
    assert.equal((await h.decide(fourth.user_code, admin, { action: 'approve', user_id: 'admin' })).status, 409);
    assert.deepEqual((await h.poll(fourth.device_code)).data, { status: 'expired' });
  });

  it('records the address a request came from in full, while counting an IPv6 /64 as one sender', async () => {
    const h = await harness();
    const startFrom = (ip: string) =>
      h.app.request('/api/cli-auth/requests', { method: 'POST', headers: { 'CF-Connecting-IP': ip }, body: {} });
    assert.equal((await startFrom('2001:db8:85a3:42:1000:8a2e:370:7334')).status, 201);
    assert.equal((await startFrom('2001:db8:85a3:42::1')).status, 201);
    const stored = h.sqlite.prepare('SELECT requester_ip FROM cli_auth_requests ORDER BY id').all() as { requester_ip: string }[];
    assert.deepEqual(
      stored.map((row) => row.requester_ip),
      ['2001:db8:85a3:42:1000:8a2e:370:7334', '2001:db8:85a3:42::1']
    );
    const buckets = h.sqlite.prepare("SELECT bucket_key, count FROM rate_limits WHERE bucket_key LIKE 'cliauth:start:%'").all() as {
      bucket_key: string;
      count: number;
    }[];
    assert.deepEqual(
      buckets.map((row) => [row.bucket_key, row.count]),
      [['cliauth:start:2001:db8:85a3:42::/64', 2]]
    );
  });

  it('rate-limits starts and misses while answering valid device codes, and prunes old requests', async () => {
    const h = await harness();
    const { device_code: deviceCode, user_code: userCode } = (await h.start()).data;
    const live = (await h.start()).data;
    await h.decide(userCode, await h.sessionOf('admin'), { action: 'approve', user_id: 'admin' });

    for (let i = 0; i < 8; i++) assert.equal((await h.start()).status, 201);
    const eleventh = await h.start();
    assert.equal(eleventh.status, 429);
    assert.ok(Number(eleventh.headers.get('Retry-After')) > 0);
    const counted = () =>
      (h.sqlite.prepare("SELECT count FROM rate_limits WHERE bucket_key LIKE 'cliauth:start:%'").get() as { count: number }).count;
    assert.equal((await h.start()).status, 429);
    assert.equal(counted(), 10);
    h.sqlite.prepare("UPDATE rate_limits SET reset_at = ? WHERE bucket_key LIKE 'cliauth:start:%'").run(sqlTime(Date.now() - 1000));
    assert.equal((await h.start()).status, 201);
    assert.equal(counted(), 1);

    assert.equal((await h.poll('')).status, 400);
    assert.equal((await h.poll('bad')).status, 404);
    for (let i = 0; i < 30; i++) assert.equal((await h.poll(i.toString(16).padStart(64, '0'))).status, 404);
    assert.equal((await h.poll('f'.repeat(64))).status, 429);
    const taken = await h.poll(deviceCode);
    assert.equal(taken.data.status, 'approved');

    // Valid polls also hit the per-IP poll bucket (60/min) and return 429 with Retry-After.
    for (let i = 0; i < 59; i++) assert.equal((await h.poll(live.device_code)).status, 200);
    const overPolled = await h.poll(live.device_code);
    assert.equal(overPolled.status, 429);
    assert.ok(Number(overPolled.headers.get('Retry-After')) > 0);

    const admin = await h.sessionOf('admin');
    for (let i = 0; i < 30; i++) assert.equal((await h.view('BBBB-BBBB', admin)).status, 404);
    assert.equal((await h.view(userCode, admin)).status, 429);

    const now = Date.now();
    const ins = h.sqlite.prepare('INSERT INTO cli_auth_requests (device_code_hash, user_code_hash, expires_at) VALUES (?, ?, ?)');
    ins.run('d-old', 'u-old', sqlTime(now - 2 * 60 * 60 * 1000));
    ins.run('d-live', 'u-live', sqlTime(now + 5 * 60 * 1000));
    assert.equal(await pruneCliAuthRequests(h.DB, now), 1);
    assert.equal(h.sqlite.prepare("SELECT device_code_hash FROM cli_auth_requests WHERE device_code_hash = 'd-old'").get(), undefined);
    assert.ok(h.sqlite.prepare("SELECT device_code_hash FROM cli_auth_requests WHERE device_code_hash = 'd-live'").get());
  });
});
