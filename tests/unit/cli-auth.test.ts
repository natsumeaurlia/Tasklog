import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as cliAuthRequestRoute from '../../routes/api/cli-auth/requests/[code].ts';
import * as cliAuthRequestsRoute from '../../routes/api/cli-auth/requests/index.ts';
import * as cliAuthTokenRoute from '../../routes/api/cli-auth/token.ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as apiKeysRoute from '../../routes/api/users/me/api-keys/index.ts';
import { createSession, sha256Hex, sqlTime } from '../../server/auth.ts';
import { decideCliAuthRequest, pollCliAuth, pruneCliAuthRequests, showCliAuthRequest, startCliAuth } from '../../server/cli-auth.ts';
import type { AuthUser, Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A database that answers every round trip `ms` late, as D1 across the network does, so that requests overlap. */
function withLatency(db: D1Database, ms: number): D1Database {
  const later = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
  const raw = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...args: unknown[]) => wrap(statement.bind(...args)),
      first: async (column?: string) => later(await (column === undefined ? statement.first() : statement.first(column))),
      all: async () => later(await statement.all()),
      run: async () => later(await statement.run()),
    } as unknown as D1PreparedStatement;
    raw.set(wrapped, statement);
    return wrapped;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: async (statements: D1PreparedStatement[]) => later(await db.batch(statements.map((s) => raw.get(s) ?? s))),
  } as unknown as D1Database;
}

/** A database whose first batch answers `delayMs` late, as a slow round trip to D1 would. */
function slowFirstBatch(db: D1Database, delayMs: number): D1Database {
  let first = true;
  return {
    prepare: (sql: string) => db.prepare(sql),
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      const results = await db.batch<T>(statements);
      if (first) {
        first = false;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      return results;
    },
  } as unknown as D1Database;
}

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
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  async function sessionOf(handle: string): Promise<Record<string, string>> {
    const { token } = await createSession(DB, idOf(handle));
    return { Cookie: `tasklog_session=${token}` };
  }
  const start = (clientName = 'dev-laptop') =>
    app.request('/api/cli-auth/requests', { method: 'POST', body: { client_name: clientName, client_version: '2.2.0' } });
  const poll = (deviceCode: string) => app.request('/api/cli-auth/token', { method: 'POST', body: { device_code: deviceCode } });
  const view = (code: string, headers: Record<string, string>) => app.request(`/api/cli-auth/requests/${code}`, { headers });
  const decide = (code: string, headers: Record<string, string>, body: Record<string, unknown>) =>
    app.request(`/api/cli-auth/requests/${code}`, { method: 'POST', headers, body });
  const countKeys = () => (sqlite.prepare('SELECT COUNT(*) AS c FROM api_keys').get() as { c: number }).c;
  return { DB, sqlite, app, idOf, sessionOf, start, poll, view, decide, countKeys };
}

describe('CLI sign-in through the browser', () => {
  it('issues a working key once, after the browser approves', async () => {
    const h = await harness();
    const admin = await h.sessionOf('admin');
    const started = await h.start();
    assert.equal(started.status, 201);
    const { device_code: deviceCode, user_code: userCode, verification_path: path, expires_in: ttl, interval } = started.data;
    assert.match(deviceCode, /^[0-9a-f]{64}$/);
    assert.match(userCode, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    assert.deepEqual([path, ttl, interval], [`/cli-auth?code=${userCode}`, 600, 3]);

    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'pending' });
    const shown = await h.view(userCode, admin);
    assert.equal(shown.status, 200);
    assert.equal(shown.data.request.client_name, 'dev-laptop');
    assert.equal(shown.data.request.client_version, '2.2.0');
    assert.equal(shown.data.request.requester_ip, '127.0.0.1');
    assert.equal(shown.data.request.status, 'pending');

    const keysBefore = h.countKeys();
    const approved = await h.decide(userCode, admin, { action: 'approve', user_id: 'admin', expires_in_days: 30 });
    assert.deepEqual([approved.status, approved.data], [200, { ok: true, status: 'approved' }]);
    assert.equal(h.countKeys(), keysBefore, 'approving alone creates no key');

    const taken = await h.poll(deviceCode);
    assert.equal(taken.data.status, 'approved');
    assert.match(taken.data.api_key, /^pk_[0-9a-f]{40}$/);
    assert.deepEqual(taken.data.user, { user_id: 'admin', name: '山田 太郎' });
    const row = h.sqlite.prepare('SELECT user_id, memo, expires_at FROM api_keys WHERE api_key = ?').get(taken.data.api_key) as {
      user_id: number;
      memo: string;
      expires_at: string;
    };
    assert.equal(row.user_id, h.idOf('admin'));
    assert.equal(row.memo, 'tasklog CLI（dev-laptop）');
    assert.equal(row.expires_at, taken.data.expires_at);
    assert.ok(Math.abs(Date.parse(`${row.expires_at.replace(' ', 'T')}Z`) - (Date.now() + 30 * DAY_MS)) < 60_000, row.expires_at);

    const asKey = { 'X-API-Key': taken.data.api_key };
    assert.equal((await h.app.request('/api/projects', { headers: asKey })).status, 200);
    assert.equal((await h.app.request('/api/users/me/api-keys', { headers: asKey })).data.error.code, 'SESSION_REQUIRED');

    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'expired' }, 'the key is handed out once');
    assert.equal(h.countKeys(), keysBefore + 1);

    const audit = h.sqlite
      .prepare("SELECT action, target, details_json FROM audit_logs WHERE action IN ('CLIのログインを許可', 'APIキーを発行') ORDER BY id")
      .all() as { action: string; target: string; details_json: string }[];
    assert.deepEqual(
      audit.map(({ action, target, details_json: details }) => [action, target, JSON.parse(details)]),
      [
        ['CLIのログインを許可', 'dev-laptop', { requester_ip: '127.0.0.1' }],
        ['APIキーを発行', 'tasklog CLI（dev-laptop）', { via: 'cli' }],
      ]
    );
  });

  it('stores only hashes of the codes, and finds a code typed in any case with or without the hyphen', async () => {
    const h = await harness();
    const { device_code: deviceCode, user_code: userCode } = (await h.start()).data;
    const stored = h.sqlite.prepare('SELECT * FROM cli_auth_requests').all() as Record<string, unknown>[];
    assert.equal(stored.length, 1);
    assert.equal(stored[0].device_code_hash, await sha256Hex(deviceCode));
    assert.equal(stored[0].user_code_hash, await sha256Hex(userCode.replace('-', '')));
    for (const value of Object.values(stored[0])) {
      assert.ok(!String(value).includes(deviceCode) && !String(value).includes(userCode.replace('-', '')), String(value));
    }

    const admin = await h.sessionOf('admin');
    const typed = await h.view(userCode.replace('-', '').toLowerCase(), admin);
    assert.equal(typed.status, 200);
    assert.equal(typed.data.request.client_name, 'dev-laptop');
  });

  it('does not let an API key, a signed-out browser or a session held at MFA enrolment approve', async () => {
    const h = await harness();
    const { user_code: userCode } = (await h.start()).data;
    const asKey = { 'X-API-Key': seededApiKey(h.sqlite, 'admin') };
    for (const res of [await h.view(userCode, asKey), await h.decide(userCode, asKey, { action: 'approve', user_id: 'admin' })]) {
      assert.deepEqual([res.status, res.data.error.code], [403, 'SESSION_REQUIRED']);
    }
    for (const res of [await h.view(userCode, {}), await h.decide(userCode, {}, { action: 'approve', user_id: 'admin' })]) {
      assert.deepEqual([res.status, res.data.error.code], [401, 'UNAUTHORIZED']);
    }

    h.sqlite.prepare('UPDATE org_settings SET require_mfa = 1 WHERE id = 1').run();
    const held = await h.decide(userCode, await h.sessionOf('admin'), { action: 'approve', user_id: 'admin' });
    assert.deepEqual([held.status, held.data.error.code], [403, 'MFA_SETUP_REQUIRED']);
    assert.equal((h.sqlite.prepare('SELECT status FROM cli_auth_requests').get() as { status: string }).status, 'pending');
  });

  it('refuses an approval sent from another origin with the session cookie, whatever other credential it carries', async () => {
    const h = await harness();
    const admin = await h.sessionOf('admin');
    const { user_code: userCode } = (await h.start()).data;
    const fromSibling = { ...admin, Origin: 'http://intranet.localhost:8787', 'Sec-Fetch-Site': 'same-site' };
    const attempts: [string, Record<string, string>][] = [
      [`/api/cli-auth/requests/${userCode}?apiKey=junk`, fromSibling],
      [`/api/cli-auth/requests/${userCode}`, { ...fromSibling, Authorization: 'Bearer junk' }],
      [`/api/cli-auth/requests/${userCode}`, { ...fromSibling, 'X-API-Key': 'junk' }],
      [`/api/cli-auth/requests/${userCode}?apiKey=junk`, { ...admin, 'Sec-Fetch-Site': 'same-site' }],
    ];
    for (const [path, headers] of attempts) {
      const res = await h.app.request(path, { method: 'POST', headers, body: { action: 'approve' } });
      assert.deepEqual([res.status, res.data.error?.code], [403, 'CSRF_REJECTED'], `${path} ${JSON.stringify(headers)}`);
    }
    assert.equal((h.sqlite.prepare('SELECT status FROM cli_auth_requests').get() as { status: string }).status, 'pending');
  });

  it('makes no decision for an account other than the one the screen showed', async () => {
    const h = await harness();
    const { device_code: deviceCode, user_code: userCode } = (await h.start()).data;
    // The screen was drawn for admin; the browser has since signed in again as sato in another tab.
    const sato = await h.sessionOf('sato');
    for (const action of ['approve', 'deny']) {
      const changed = await h.decide(userCode, sato, { action, user_id: 'admin' });
      assert.deepEqual([changed.status, changed.data.error?.code], [409, 'CLI_AUTH_ACCOUNT_CHANGED'], action);
      assert.equal((await h.decide(userCode, sato, { action })).status, 400, `${action} without user_id`);
    }
    assert.equal((h.sqlite.prepare('SELECT status FROM cli_auth_requests').get() as { status: string }).status, 'pending');
    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'pending' });

    assert.deepEqual((await h.decide(userCode, sato, { action: 'approve', user_id: 'sato' })).data, { ok: true, status: 'approved' });
    assert.deepEqual((await h.poll(deviceCode)).data.user, { user_id: 'sato', name: '佐藤 美咲' });
  });

  it('ends a denied request, and refuses a second decision', async () => {
    const h = await harness();
    const admin = await h.sessionOf('admin');
    const { device_code: deviceCode, user_code: userCode } = (await h.start()).data;
    assert.deepEqual((await h.decide(userCode, admin, { action: 'deny', user_id: 'admin' })).data, { ok: true, status: 'denied' });
    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'denied' });
    const again = await h.decide(userCode, admin, { action: 'approve', user_id: 'admin' });
    assert.deepEqual([again.status, again.data.error.code], [409, 'CLI_AUTH_NOT_PENDING']);
    const denials = h.sqlite.prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'CLIのログインを拒否'").get() as { c: number };
    assert.equal(denials.c, 1);
  });

  it('refuses a lifetime the screen does not offer, and an action it does not know', async () => {
    const h = await harness();
    const admin = await h.sessionOf('admin');
    const { user_code: userCode } = (await h.start()).data;
    assert.equal((await h.decide(userCode, admin, { action: 'approve', user_id: 'admin', expires_in_days: 7 })).status, 400);
    assert.equal((await h.decide(userCode, admin, { action: 'maybe', user_id: 'admin' })).status, 400);
    assert.deepEqual((await h.decide(userCode, admin, { action: 'approve', user_id: 'admin', expires_in_days: null })).data, {
      ok: true,
      status: 'approved',
    });
  });

  it('neither shows, approves nor hands out a request that has lapsed', async () => {
    const h = await harness();
    const admin = await h.sessionOf('admin');
    const { device_code: deviceCode, user_code: userCode } = (await h.start()).data;
    h.sqlite.prepare('UPDATE cli_auth_requests SET expires_at = ?').run(sqlTime(Date.now() - 1000));
    assert.equal((await h.view(userCode, admin)).data.error.code, 'CLI_AUTH_NOT_FOUND');
    assert.equal((await h.decide(userCode, admin, { action: 'approve', user_id: 'admin' })).status, 409);
    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'expired' });

    const second = (await h.start()).data;
    await h.decide(second.user_code, admin, { action: 'approve', user_id: 'admin' });
    h.sqlite.prepare('UPDATE cli_auth_requests SET expires_at = ?').run(sqlTime(Date.now() - 1000));
    const keys = h.countKeys();
    assert.deepEqual((await h.poll(second.device_code)).data, { status: 'expired' });
    assert.equal(h.countKeys(), keys);
  });

  it('issues no key for a user suspended after approving', async () => {
    const h = await harness();
    const { device_code: deviceCode, user_code: userCode } = (await h.start()).data;
    await h.decide(userCode, await h.sessionOf('sato'), { action: 'approve', user_id: 'sato' });
    h.sqlite.prepare("UPDATE users SET status = 'suspended' WHERE user_id = 'sato'").run();
    const keys = h.countKeys();
    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'denied' });
    assert.equal(h.countKeys(), keys);

    // The denial ends the request: bringing the account back does not turn the old approval into a key.
    h.sqlite.prepare("UPDATE users SET status = 'active' WHERE user_id = 'sato'").run();
    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'denied' });
    assert.equal(h.countKeys(), keys);
    assert.equal(
      (h.sqlite.prepare("SELECT status FROM cli_auth_requests WHERE client_name = 'dev-laptop'").get() as { status: string }).status,
      'denied'
    );
  });

  it('limits how often one address starts or guesses', async () => {
    const h = await harness();
    for (let i = 0; i < 10; i++) assert.equal((await h.start()).status, 201);
    const eleventh = await h.start();
    assert.equal(eleventh.status, 429);
    assert.ok(Number(eleventh.headers.get('Retry-After')) > 0);

    for (let i = 0; i < 30; i++) assert.equal((await h.poll('0'.repeat(64))).data.error.code, 'CLI_AUTH_NOT_FOUND');
    const guessed = await h.poll('0'.repeat(64));
    assert.equal(guessed.status, 429);
    assert.ok(Number(guessed.headers.get('Retry-After')) > 0);

    const admin = await h.sessionOf('admin');
    for (let i = 0; i < 30; i++) assert.equal((await h.view('BBBB-BBBB', admin)).status, 404);
    assert.equal((await h.view('BBBB-BBBB', admin)).status, 429);
  });

  it('leaves an approved request to collect again when creating its key fails', async () => {
    const h = await harness();
    const { device_code: deviceCode, user_code: userCode } = (await h.start()).data;
    await h.decide(userCode, await h.sessionOf('admin'), { action: 'approve', user_id: 'admin' });
    h.sqlite.exec("CREATE TRIGGER refuse_key BEFORE INSERT ON api_keys BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
    assert.equal((await h.poll(deviceCode)).status, 500);
    h.sqlite.exec('DROP TRIGGER refuse_key');

    const keys = h.countKeys();
    const taken = await h.poll(deviceCode);
    assert.equal(taken.data.status, 'approved');
    assert.equal(h.countKeys(), keys + 1);
    assert.deepEqual((await h.poll(deviceCode)).data, { status: 'expired' });
  });

  it('decides by the time of the database, not the time the lookup started', async () => {
    const h = await harness();
    const admin = h.sqlite
      .prepare("SELECT id, user_id, email, name, role, avatar_color, avatar_url, created_at FROM users WHERE user_id = 'admin'")
      .get() as unknown as AuthUser;
    const req = new Request('https://tasklog.test/api/cli-auth/token', { method: 'POST' });
    // Expires in under a second, while the lookup takes two.
    const lapseSoon = () => h.sqlite.prepare('UPDATE cli_auth_requests SET expires_at = ?').run(sqlTime(Date.now() + 1000));

    const asked = (await h.start()).data;
    lapseSoon();
    const decided = await decideCliAuthRequest(slowFirstBatch(h.DB, 2200), admin, req, asked.user_code, {
      action: 'approve',
      user_id: 'admin',
    });
    assert.equal(decided.status, 409);
    h.sqlite.prepare('DELETE FROM cli_auth_requests').run();

    const approved = (await h.start()).data;
    assert.equal((await h.decide(approved.user_code, await h.sessionOf('admin'), { action: 'approve', user_id: 'admin' })).status, 200);
    lapseSoon();
    const keys = h.countKeys();
    const collected = await pollCliAuth(slowFirstBatch(h.DB, 2200), req, { device_code: approved.device_code });
    assert.deepEqual(await collected.json(), { status: 'expired' });
    assert.equal(h.countKeys(), keys);
  }, 15_000);

  it('counts misses that arrive together against the limit', async () => {
    const h = await harness();
    const db = withLatency(h.DB, 20);
    const req = new Request('https://tasklog.test/api/cli-auth/token', { method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.30' } });
    for (let i = 0; i < 29; i++) assert.equal((await pollCliAuth(db, req, { device_code: '0'.repeat(64) })).status, 404);
    const polls = await Promise.all([1, 2, 3, 4, 5].map((digit) => pollCliAuth(db, req, { device_code: String(digit).repeat(64) })));
    assert.deepEqual(
      polls.map((res) => res.status).sort((a, b) => a - b),
      [404, 429, 429, 429, 429]
    );
    const countOf = (key: string) =>
      (h.sqlite.prepare('SELECT count FROM rate_limits WHERE bucket_key = ?').get(key) as { count: number }).count;
    assert.equal(countOf('cliauth:miss:203.0.113.30'), 30, 'a miss refused once the limit is spent is not counted');

    const admin = h.sqlite
      .prepare("SELECT id, user_id, email, name, role, avatar_color, avatar_url, created_at FROM users WHERE user_id = 'admin'")
      .get() as unknown as AuthUser;
    for (let i = 0; i < 29; i++) assert.equal((await showCliAuthRequest(db, admin, 'BBBB-BBBB')).status, 404);
    const guesses = await Promise.all(
      ['CCCC-CCCC', 'DDDD-DDDD', 'FFFF-FFFF', 'GGGG-GGGG'].map((code) => showCliAuthRequest(db, admin, code))
    );
    assert.deepEqual(
      guesses.map((res) => res.status).sort((a, b) => a - b),
      [404, 429, 429, 429]
    );
    assert.equal(countOf(`cliauth:code:${admin.id}`), 30, 'a guess refused once the limit is spent is not counted');
  });

  it('answers 400 to a body that is not a JSON object', async () => {
    const h = await harness();
    const admin = await h.sessionOf('admin');
    const { user_code: userCode } = (await h.start()).data;
    for (const body of [null, [], 'approve', 1]) {
      for (const [path, headers] of [
        ['/api/cli-auth/requests', {}],
        ['/api/cli-auth/token', {}],
        [`/api/cli-auth/requests/${userCode}`, admin],
      ] as const) {
        const res = await h.app.request(path, { method: 'POST', headers, body });
        assert.equal(res.status, 400, `${path} ${JSON.stringify(body)}`);
      }
    }
    assert.equal((await h.app.request('/api/cli-auth/requests', { method: 'POST', body: {} })).status, 201);
    assert.equal((await h.app.request('/api/cli-auth/requests', { method: 'POST' })).status, 201);
  });

  it('prunes requests an hour after they lapse', async () => {
    const h = await harness();
    const now = Date.now();
    const insert = h.sqlite.prepare('INSERT INTO cli_auth_requests (device_code_hash, user_code_hash, expires_at) VALUES (?, ?, ?)');
    insert.run('d-old', 'u-old', sqlTime(now - 2 * 60 * 60 * 1000));
    insert.run('d-recent', 'u-recent', sqlTime(now - 30 * 60 * 1000));
    insert.run('d-live', 'u-live', sqlTime(now + 5 * 60 * 1000));
    assert.equal(await pruneCliAuthRequests(h.DB, now), 1);
    const left = h.sqlite.prepare('SELECT device_code_hash FROM cli_auth_requests ORDER BY id').all() as { device_code_hash: string }[];
    assert.deepEqual(
      left.map((row) => row.device_code_hash),
      ['d-recent', 'd-live']
    );
  });

  it('batches D1 round-trips on polling and approval, and skips poll writes while miss-blocked', async () => {
    const { DB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB });
    let trips = 0;
    const rawMap = new WeakMap<object, D1PreparedStatement>();
    const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const wrapped = {
        bind(...args: unknown[]) {
          return wrapStmt(stmt.bind(...args));
        },
        async first<T = unknown>(col?: string) {
          trips++;
          return col === undefined ? stmt.first<T>() : stmt.first<T>(col);
        },
        async all<T = unknown>() {
          trips++;
          return stmt.all<T>();
        },
        async run<T = unknown>() {
          trips++;
          return stmt.run<T>();
        },
      } as unknown as D1PreparedStatement;
      rawMap.set(wrapped, stmt);
      return wrapped;
    };
    const countedDb = {
      prepare: (sql: string) => wrapStmt(DB.prepare(sql)),
      async batch<T = unknown>(stmts: D1PreparedStatement[]) {
        trips++;
        return DB.batch<T>(stmts.map((s) => rawMap.get(s) ?? s));
      },
    } as unknown as D1Database;

    const req = new Request('https://tasklog.test/api/cli-auth/requests', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.20' },
    });
    const admin = sqlite
      .prepare("SELECT id, user_id, email, name, role, avatar_color, avatar_url, created_at FROM users WHERE user_id = 'admin'")
      .get() as unknown as AuthUser;

    const started = await (
      await startCliAuth(countedDb, req, { client_name: 'laptop', client_version: '2.2.0' })
    ).json<{ device_code: string; user_code: string }>();

    trips = 0;
    const pending = await pollCliAuth(countedDb, req, { device_code: started.device_code });
    assert.deepEqual(await pending.json(), { status: 'pending' });
    assert.equal(trips, 1, 'pending poll takes 1 D1 round-trip');

    trips = 0;
    const shown = await showCliAuthRequest(countedDb, admin, started.user_code);
    assert.equal(shown.status, 200);
    assert.equal(trips, 1, 'viewing a valid user code takes 1 D1 round-trip');

    trips = 0;
    const decided = await decideCliAuthRequest(countedDb, admin, req, started.user_code, {
      action: 'approve',
      user_id: 'admin',
      expires_in_days: 30,
    });
    assert.equal(decided.status, 200);
    assert.equal(trips, 3, 'approving takes 3 D1 round-trips');

    trips = 0;
    const approved = await pollCliAuth(countedDb, req, { device_code: started.device_code });
    assert.equal((await approved.json<{ status: string }>()).status, 'approved');
    assert.equal(trips, 3, 'collecting an approved key takes 3 D1 round-trips');

    const empty = await pollCliAuth(countedDb, req, { device_code: '' });
    assert.equal(empty.status, 400);

    // A code the server could not have issued is turned away without hashing it or asking D1.
    for (const malformed of ['not-a-device-code', 'D'.repeat(64), 'd'.repeat(65)]) {
      trips = 0;
      const bad = await pollCliAuth(countedDb, req, { device_code: malformed });
      assert.deepEqual([bad.status, trips], [404, 0], malformed);
    }
    for (const malformed of ['NOPE', 'AAAA-AAAA', 'BBBB-BBBBB']) {
      trips = 0;
      const bad = await showCliAuthRequest(countedDb, admin, malformed);
      assert.deepEqual([bad.status, trips], [404, 0], malformed);
    }
    for (let i = 0; i < 30; i++) {
      const unknown = await pollCliAuth(countedDb, req, { device_code: i.toString(16).padStart(64, '0') });
      assert.equal(unknown.status, 404);
    }
    const pollBefore = (
      sqlite.prepare("SELECT count FROM rate_limits WHERE bucket_key = 'cliauth:poll:203.0.113.20'").get() as { count: number }
    ).count;
    trips = 0;
    const blocked = await pollCliAuth(countedDb, req, { device_code: started.device_code });
    assert.equal(blocked.status, 429);
    assert.equal(trips, 1);
    const pollAfter = (
      sqlite.prepare("SELECT count FROM rate_limits WHERE bucket_key = 'cliauth:poll:203.0.113.20'").get() as { count: number }
    ).count;
    assert.equal(pollAfter, pollBefore, 'blocked poll does not write to the poll bucket');
  });
});
