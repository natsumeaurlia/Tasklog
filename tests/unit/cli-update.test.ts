import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Io } from '../../cli/src/io.ts';
import { register } from '../../cli/src/update-queries.ts';
import { requireAdmin, withMaintenance } from '../../cli/src/update.ts';
import { issueUpdateToken } from '../../cli/src/update-token.ts';
import { main } from '../../cli/src/main.ts';
import { terminalIo } from '../../cli/src/terminal.ts';
import * as apply from '../../routes/api/org/updates/apply.ts';
import * as status from '../../routes/api/org/updates/index.ts';
import { BUILD } from '../../spec/build.ts';
import { VERSION } from '../../spec/version.ts';
import { deploymentHash, DEPLOYMENT_HEADER, digest } from '../../spec/deployment.ts';
import { manifest } from '../../updater/releases.ts';
import { MAX_RELEASE_BYTES, type UpdaterEnv, type Installer, type Target } from '../../updater/types.ts';
import { tick } from '../../updater/worker.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

function parseJsonText(value: unknown) {
  assert.ok(typeof value === 'string');
  return JSON.parse(value);
}

const originalFetch = globalThis.fetch;
const originalBuild = { ...BUILD };
afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.assign(BUILD, originalBuild);
});
const before = { version: '3.1.1', buildId: crypto.randomUUID(), distribution: 'official' };
const after = { version: '3.1.10', buildId: crypto.randomUUID(), distribution: 'official' };
const html = (build: typeof before) =>
  `<meta name="tasklog-build" content="${build.buildId}"><script type="module" src="/assets/index.js"></script>`;
const origin = 'https://tasklog.example';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const installer: Installer = {
  version: before.version,
  buildId: before.buildId,
  names: ['one.sql'],
  model: 'model',
  migrations: 'sql',
  publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
};
const target: Target = {
  account: 'account',
  name: 'tasklog',
  origin,
  runnerId: 'updater',
  database: 'database',
  bucket: 'bucket',
  installer,
};
const bindings = [
  { name: 'DB', type: 'd1', database_id: 'database' },
  { name: 'STORAGE', type: 'r2_bucket', bucket_name: 'bucket' },
  { name: 'AI', type: 'ai' },
  { name: 'TASKLOG_VERSION_METADATA', type: 'version_metadata' },
  { name: 'ASSETS', type: 'assets' },
  { name: 'WORKERS_AI_MODEL', type: 'plain_text', text: 'model' },
  { name: 'CUSTOM', type: 'secret_text' },
];
const file = html(after);
const bundle = {
  modules: { 'index.js': after.buildId },
  assets: { '/index.html': { type: 'text/html', data: btoa(file), hash: 'hash', size: file.length } },
  compatibility_date: '2026-03-27',
  compatibility_flags: ['nodejs_compat'],
  routing: { run_worker_first: ['/**'], not_found_handling: 'single-page-application' },
};
const answer = (result: unknown) => Response.json({ success: true, result });
const noop = async () => {};
type Failure =
  | 'rooms'
  | 'missingRoom'
  | 'patches'
  | 'unsigned'
  | 'withdrawn'
  | 'outage'
  | 'single'
  | 'lateLogout'
  | 'lateChange'
  | 'postTimeout'
  | 'revoked'
  | 'db'
  | 'download'
  | 'drift'
  | 'proof'
  | 'cutover'
  | 'wrongOrigin'
  | 'wrongPage'
  | 'wrongScript'
  | 'health'
  | 'timeout'
  | 'manual'
  | 'renamed'
  | 'minor'
  | 'minorBadSql'
  | 'minorHealth'
  | 'changed'
  | 'missingAssets'
  | 'restore'
  | 'split';
async function fixture(failure?: Failure) {
  const { env, sqlite } = await seededEnv();
  const actor = userIdOf(sqlite, 'admin');
  const headers = { Cookie: sessionCookieFor(sqlite, actor), Origin: origin };
  const app = createRouteApp(env, { '/api/org/updates': status, '/api/org/updates/apply': apply }, { origin });
  Object.assign(BUILD, before);
  sqlite.prepare('INSERT INTO update_operators VALUES(?)').run(actor);
  sqlite.prepare("INSERT INTO update_install(id,runner_id,worker_version,build_id) VALUES(1,'updater','original',?)").run(before.buildId);
  sqlite.exec(`CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
    INSERT INTO d1_migrations(name) VALUES('one.sql')`);
  if (failure === 'db') sqlite.exec("INSERT INTO d1_migrations(name) VALUES ('two.sql')");
  const migrating = !!failure?.startsWith('minor');
  const next = migrating ? { ...after, version: '3.10.0' } : after;
  const archive = JSON.stringify({
    ...bundle,
    migrations: {
      'one.sql': ['SELECT * FROM an_applied_migration_never_runs_again'],
      'two.sql': ['CREATE TABLE two(id INTEGER)', 'INSERT INTO two VALUES (1)'],
      'three.sql': [failure === 'minorBadSql' ? 'INSERT INTO missing VALUES (1)' : 'CREATE TABLE three(id INTEGER)'],
    },
  });
  const payload = JSON.stringify({
    format: 1,
    ...next,
    commit: 'a'.repeat(40),
    migrations: 'sql',
    names: failure === 'renamed' ? ['two.sql'] : migrating ? ['one.sql', 'two.sql', 'three.sql'] : ['one.sql'],
    model: 'model',
    from: failure === 'manual' ? null : before.version,
    integrity: await digest(new TextEncoder().encode(archive)),
  });
  const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
  const room = { name: 'DIAGRAM_ROOMS', type: 'durable_object_namespace', class_name: 'DiagramRoom', script_name: 'private-rooms' };
  let current = 'original';
  let checkedUpload = false;
  let approved = false;
  const single = 'header.' + btoa(JSON.stringify({ wrangler_single_asset_uploads: true })) + '.signature';
  const switches: string[] = [];
  let uploads = 0;
  let requests = 0;
  const runner: UpdaterEnv = { DB: env.DB, TARGET: target, UPDATE_TOKEN: 'dedicated' };
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    requests++;
    assert.notEqual(options?.redirect, 'error', 'workerd only supports manual and follow');
    const auth = new Headers(options?.headers).get('Authorization');
    if (url.startsWith('https://api.cloudflare.com/')) {
      if (url.endsWith('/assets/upload/hash')) {
        assert.equal(auth, 'Bearer ' + single);
        assert.equal(new Headers(options?.headers).get('Content-Type'), 'text/html');
        assert.deepEqual(options?.body, new TextEncoder().encode(file));
        return answer({ jwt: 'complete' });
      }
      if (url.endsWith('/assets/upload?base64=true')) {
        assert.equal(auth, 'Bearer session');
        const form = options?.body as FormData;
        assert.equal(await (form.get('hash') as Blob).text(), btoa(file));
        return answer(failure === 'missingAssets' ? {} : { jwt: 'complete' });
      }
      assert.equal(auth, 'Bearer dedicated');
      assert.ok(url.startsWith('https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/tasklog/'));
      if (url.endsWith('/deployments')) {
        if (options?.method === 'POST') {
          const { versions } = parseJsonText(options.body);
          assert.equal(versions[0].percentage, 100);
          current = versions[0].version_id;
          if (migrating && current === 'uploaded') assert.equal(sqlite.prepare('SELECT count(*) AS n FROM two').get()!.n, 1);
          switches.push(current);
          if (failure === 'postTimeout') throw new Error('timeout');
          return answer({ id: 'deployment' });
        }
        if (checkedUpload && failure === 'lateLogout') sqlite.exec('DELETE FROM sessions');
        if (checkedUpload && failure === 'lateChange') current = 'other';
        return answer({ deployments: [{ versions: [{ version_id: current, percentage: failure === 'split' ? 90 : 100 }] }] });
      }
      if (uploads && url.endsWith('/versions/original')) checkedUpload = true;
      if (url.includes('/versions/'))
        return answer({
          resources: {
            bindings:
              failure === 'drift'
                ? [...bindings, { name: 'OTHER', type: 'kv_namespace' }]
                : failure === 'rooms' || (failure === 'missingRoom' && url.endsWith('/versions/original'))
                  ? [...bindings, room]
                  : bindings,
          },
        });
      if (url.endsWith('/assets-upload-session')) return answer({ jwt: failure === 'single' ? single : 'session', buckets: [['hash']] });
      if (url.endsWith('/versions?bindings_inherit=strict')) {
        uploads++;
        const form = options?.body as FormData;
        const metadata = parseJsonText(form.get('metadata'));
        assert.equal(metadata.assets.jwt, 'complete');
        assert.ok(metadata.keep_bindings.includes('secret_text'));
        if (failure === 'rooms' || failure === 'missingRoom')
          assert.deepEqual(
            metadata.bindings.find((b: { name: string }) => b.name === room.name),
            room
          );
        assert.equal(await (form.get('index.js') as Blob).text(), after.buildId);
        if (failure === 'cutover') sqlite.exec('DELETE FROM sessions');
        if (failure === 'changed') current = 'other';
        return answer({ id: 'uploaded' });
      }
      throw new Error('Unexpected API route ' + url);
    }
    assert.equal(auth, null);
    if (url.startsWith('https://registry.npmjs.org/'))
      return Response.json({
        versions: {
          '4.0.0': {},
          [next.version]: {},
          '3.1.11-rc.1': {},
          ...(migrating && { '3.9.12': {} }),
          ...(failure === 'patches' && { '3.1.11': {}, '3.1.12': {}, '3.1.2': {} }),
        },
      });
    if (url.endsWith('/v3.1.12/update.json')) return new Response(null, { status: 404 });
    const [, version] = /\/v(3\.1\.11|3\.1\.2|3\.9\.12)\/update\.json$/.exec(url) ?? [];
    if (version) {
      const other = JSON.stringify({
        ...JSON.parse(payload),
        version,
        from: approved || version !== '3.1.11' ? before.version : after.version,
      });
      return Response.json({ payload: other, signature: sign(null, Buffer.from(other), privateKey).toString('base64') });
    }
    if (url.endsWith(`/v${next.version}/update.json`)) {
      if (failure === 'unsigned' || (approved && failure === 'withdrawn')) return new Response(null, { status: 404 });
      if (failure === 'outage') return new Response(null, { status: 503 });
      return Response.json({ payload: failure === 'proof' ? payload + ' ' : payload, signature });
    }
    if (url.endsWith(`/v${next.version}/tasklog-worker.json`)) return new Response(failure === 'download' ? 'bad' : archive);
    assert.ok(url.startsWith(origin + '/'));
    const build = current === 'uploaded' ? next : before;
    if (build === next && failure === 'timeout') throw new Error('timeout');
    const proof = { [DEPLOYMENT_HEADER]: await deploymentHash(failure === 'wrongOrigin' && build === next ? 'different' : current) };
    if ((build === next && (failure === 'health' || failure === 'minorHealth')) || (switches.length > 0 && failure === 'restore'))
      return new Response(null, { status: 500, headers: proof });
    if (url.endsWith('/api/bootstrap')) return new Response('IP_NOT_ALLOWED', { status: 403 });
    if (url.endsWith('/api/health')) return Response.json({ service: 'tasklog', status: 'ok', build }, { headers: proof });
    assert.equal(new Headers(options?.headers).get(DEPLOYMENT_HEADER), '1');
    const script = url.endsWith('index.js');
    if (build === next && failure === (script ? 'wrongScript' : 'wrongPage')) proof[DEPLOYMENT_HEADER] = await deploymentHash('other');
    if (script) return new Response(build.buildId, { headers: { ...proof, 'Content-Type': 'application/javascript' } });
    return new Response(html(build), { headers: proof });
  }) as typeof fetch;
  async function approve() {
    const {
      data: { candidate },
    } = await app.request('/api/org/updates', { headers });
    assert.equal(candidate.version, next.version);
    const result = await app.request('/api/org/updates/apply', { method: 'POST', headers, body: { candidateId: candidate.id } });
    assert.equal(result.status, 202);
    approved = true;
    if (failure === 'revoked') sqlite.exec('DELETE FROM update_operators');
  }
  return {
    sqlite,
    runner,
    login: () => {
      headers.Cookie = sessionCookieFor(sqlite, actor);
    },
    approve,
    switches,
    requests: () => requests,
    uploads: () => uploads,
    run: () => tick(runner, noop),
    installed: () => sqlite.prepare('SELECT * FROM update_install').get()!,
    migrations: () =>
      sqlite
        .prepare('SELECT name FROM d1_migrations ORDER BY id')
        .all()
        .map((row) => row.name),
    job: () => sqlite.prepare('SELECT * FROM update_jobs').get()!,
  };
}
describe('Cloudflare update Worker', () => {
  it('detects a signed patch daily, consumes an app approval exactly once and verifies the result', async () => {
    const f = await fixture();
    await f.run();
    const count = f.requests();
    await f.run();
    assert.equal(f.requests(), count);
    assert.equal(f.uploads(), 0);
    await f.approve();
    await Promise.all([f.run(), f.run()]);
    assert.equal(f.uploads(), 1);
    assert.equal(f.job().status, 'done');
    assert.equal(f.installed().worker_version, 'uploaded');
    assert.equal(f.installed().candidate_id, null);
    assert.deepEqual(f.switches, ['uploaded']);
  });
  it('keeps the verified external DiagramRoom on a one-click update', async () => {
    const f = await fixture('rooms');
    await f.run();
    await f.approve();
    await f.run();
    assert.equal(f.uploads(), 1);
    assert.deepEqual(f.switches, ['uploaded']);
  });
  it('skips unsigned and incompatible newer patches, then keeps the approved release pinned', async () => {
    const f = await fixture('patches');
    await f.run();
    await f.approve();
    await f.run();
    assert.equal(f.job().status, 'done');
    assert.deepEqual(f.switches, ['uploaded']);
  });
  it('offers the newest release of the same major, migrates before taking traffic and keeps the migrations on a restore', async () => {
    for (const failure of ['minor', 'minorHealth'] as const) {
      const f = await fixture(failure);
      await f.run();
      await f.approve();
      await f.run();
      assert.equal(f.job().status, failure === 'minor' ? 'done' : 'restored');
      assert.deepEqual(f.switches, failure === 'minor' ? ['uploaded'] : ['uploaded', 'original']);
      assert.deepEqual(f.migrations(), ['one.sql', 'two.sql', 'three.sql']);
    }
  });
  it('holds without taking traffic when a migration fails, and a later check accepts the files already applied', async () => {
    const f = await fixture('minorBadSql');
    await f.run();
    await f.approve();
    await assert.rejects(f.run(), /missing/);
    assert.deepEqual([f.job().status, f.job().reason], ['unknown', 'migrate']);
    assert.deepEqual(f.switches, []);
    assert.deepEqual(f.migrations(), ['one.sql', 'two.sql']);
    f.sqlite.exec("UPDATE update_jobs SET status='failed'; UPDATE update_install SET checked_at=NULL");
    await f.run();
    assert.equal(f.installed().reason, null);
  });
  it('uploads raw bytes for single-file sessions and passes the completion token to the version', async () => {
    const f = await fixture('single');
    await f.run();
    await f.approve();
    await f.run();
    assert.equal(f.job().status, 'done');
  });
  it('rejects a bad signature, changed content, incompatible resources, split traffic or migrations', async () => {
    for (const failure of ['proof', 'download', 'db', 'drift', 'split', 'outage', 'manual', 'unsigned', 'renamed'] as const) {
      const f = await fixture(failure);
      const manual = failure === 'manual' || failure === 'unsigned' || failure === 'renamed';
      if (manual) await f.run();
      else await assert.rejects(f.run());
      assert.equal(f.installed().candidate_id, null);
      assert.equal(f.installed().reason, manual ? 'manual' : 'check');
      assert.equal(f.uploads(), 0);
    }
  });
  it('rechecks approvals and current Worker before taking traffic', async () => {
    for (const failure of [
      'revoked',
      'withdrawn',
      'cutover',
      'changed',
      'missingAssets',
      'missingRoom',
      'lateLogout',
      'lateChange',
    ] as const) {
      const f = await fixture(failure);
      await f.run();
      await f.approve();
      if (failure === 'revoked') await f.run();
      else if (failure === 'withdrawn') await assert.rejects(f.run(), /Release unavailable/);
      else if (failure === 'missingRoom') await assert.rejects(f.run(), /Diagram room binding changed/);
      else await assert.rejects(f.run());
      assert.equal(f.job().status, 'failed');
      assert.deepEqual(f.switches, []);
      assert.equal(f.uploads(), ['revoked', 'withdrawn', 'missingAssets'].includes(failure) ? 0 : 1);
    }
  });
  it('only restores after confirmed failure and holds on timeout or failed recovery', async () => {
    for (const failure of ['health', 'timeout', 'restore', 'wrongOrigin', 'wrongPage', 'wrongScript', 'postTimeout'] as const) {
      const f = await fixture(failure);
      await f.run();
      await f.approve();
      if (failure === 'health') await f.run();
      else await assert.rejects(f.run());
      assert.equal(f.job().status, failure === 'health' ? 'restored' : 'unknown');
      await f.run();
      assert.deepEqual(f.switches, failure === 'health' || failure === 'restore' ? ['uploaded', 'original'] : ['uploaded']);
      assert.equal(f.installed().worker_version, 'original');
    }
  });
  it('does not let a slow failed check clear a newer successful candidate', async () => {
    for (const checked of ['NULL', '1']) {
      const f = await fixture();
      f.sqlite.exec(`UPDATE update_install SET checked_at=${checked}`);
      const fetch = globalThis.fetch;
      let first = true;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (first) {
          first = false;
          await f.run();
          assert.ok(f.installed().candidate_id);
          throw new Error('late failure');
        }
        return fetch(url, init);
      }) as typeof fetch;
      await assert.rejects(f.run(), /late failure/);
      assert.equal(f.installed().reason, null);
      await f.approve();
    }
  });
  it('requires a new approval after losing the session, including after another check of the same patch', async () => {
    const f = await fixture();
    await f.run();
    const first = f.installed().candidate_id;
    await f.approve();
    f.sqlite.exec('DELETE FROM sessions');
    await f.run();
    assert.equal(f.job().reason, 'permission');
    const retry = f.installed().candidate_id;
    assert.ok(retry);
    assert.notEqual(retry, first);
    f.sqlite.exec('UPDATE update_install SET checked_at=NULL');
    await f.run();
    assert.equal(f.installed().candidate_id, retry);
    assert.deepEqual(f.switches, []);
    f.login();
    await f.approve();
    await f.run();
    assert.deepEqual(f.switches, ['uploaded']);
    assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM update_jobs').get()!.n, 2);
  });

  it('keeps the previous registration usable on a partial install but rejects stale results after reconfiguration', async () => {
    const f = await fixture();
    const next = { ...f.runner, TARGET: { ...target, runnerId: 'new', previousRunnerId: target.runnerId } };
    await tick(next, noop);
    assert.ok(f.installed().candidate_id);
    f.sqlite.exec('UPDATE update_install SET checked_at=NULL');
    const fetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/tasklog-worker.json'))
        f.sqlite.exec("UPDATE update_install SET runner_id='new', candidate_id=NULL, checked_at=NULL");
      return fetch(url, init);
    }) as typeof fetch;
    await f.run();
    assert.equal(f.installed().runner_id, 'new');
    assert.equal(f.installed().candidate_id, null);
  });
  it('does not let a replaced runner claim a job and marks interrupted work unknown', async () => {
    const f = await fixture();
    await f.run();
    await f.approve();
    await tick({ ...f.runner, TARGET: { ...target, runnerId: 'stale' } }, noop);
    assert.equal(f.job().status, 'queued');
    f.sqlite.exec("UPDATE update_jobs SET status='switching', updated_at=unixepoch()-1300");
    await f.run();
    assert.equal(f.job().status, 'unknown');
    assert.deepEqual(f.switches, []);
  });
});

it('stops oversized release streams before parsing, even without a usable Content-Length', async () => {
  for (const length of [null, '1', String(MAX_RELEASE_BYTES + 1)]) {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: length ? { 'Content-Length': length } : {} }
      )) as unknown as typeof fetch;
    await assert.rejects(manifest(installer, after.version), /Release (unavailable|too large)/);
    assert.equal(cancelled, true);
  }
});

describe('updater installation', () => {
  it.skipIf(process.platform === 'win32')('lets Wrangler read a private pipe by path, keeping all arguments literal', () => {
    // Under bun test, process.execPath is Bun. Use Node as in the published CLI.
    const check =
      "const data = require('node:fs').readFileSync('/dev/stdin','utf8'); if (data!=='stdin only') process.exit(1); process.stdout.write(JSON.stringify(process.argv.slice(1)))";
    const args = ['two words $HOME', 'a path/with spaces', "single'quote", 'double"quote', 'a;b', ''];
    const result = terminalIo().run('node', ['-e', check, ...args], true, {}, 'stdin only');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args);
  });

  it('serializes manual deploys and setup with accepted requests and releases failed operations', async () => {
    const f = await fixture();
    const sql = (statement: string) => f.sqlite.prepare(statement).all();
    assert.throws(
      () =>
        withMaintenance(sql, () => {
          assert.throws(() => withMaintenance(sql, () => assert.fail()), /配備が進行中/);
          throw new Error('deployment failed');
        }),
      /deployment failed/
    );
    assert.deepEqual(sql('SELECT * FROM update_maintenance'), []);
    await f.run();
    await f.approve();
    assert.throws(() => withMaintenance(sql, () => assert.fail()), /配備が進行中/);
  });

  it('cleans up a committed lock on response loss without removing a different owner', async () => {
    const { sqlite } = await seededEnv();
    function loseReply(statement: string) {
      const rows = sqlite.prepare(statement).all();
      if (statement.startsWith('INSERT')) throw new Error('lost reply');
      return rows;
    }
    assert.throws(() => withMaintenance(loseReply, () => assert.fail()), /lost reply/);
    assert.equal(sqlite.prepare('SELECT owner FROM update_maintenance').get(), undefined);
    sqlite.exec("INSERT INTO update_maintenance(id,owner) VALUES(1,'other')");
    assert.throws(() => withMaintenance(loseReply, () => assert.fail()), /lost reply/);
    assert.equal(sqlite.prepare('SELECT owner FROM update_maintenance').get()!.owner, 'other');
    sqlite.exec('DELETE FROM update_maintenance');
    assert.throws(
      () =>
        withMaintenance(
          (statement) => {
            if (statement.startsWith('DELETE')) throw new Error('unreachable');
            return loseReply(statement);
          },
          () => assert.fail()
        ),
      (error: Error) => {
        const { owner } = sqlite.prepare('SELECT owner FROM update_maintenance').get()!;
        return error.message.includes(String(owner)) && error.message.includes('update_maintenance') && error.message.includes('削除');
      }
    );
  });
  it('finds an active admin by exact email even with an empty user ID', async () => {
    const { sqlite } = await seededEnv();
    const actor = userIdOf(sqlite, 'admin');
    const sql = (statement: string) => sqlite.prepare(statement).all();
    sqlite.prepare("UPDATE users SET user_id='',email=? WHERE id=?").run("管理者'例@example.com", actor);
    assert.equal(requireAdmin(sql, "管理者'例@EXAMPLE.COM"), actor);
    for (const login of ['', "a'OR'1'='1@example.com", '管理者@example.com', "admin' OR 1=1"]) {
      assert.throws(() => requireAdmin(sql, login), /管理者/);
    }
    sqlite.prepare("UPDATE users SET role='member' WHERE id=?").run(actor);
    assert.throws(() => requireAdmin(sql, "管理者'例@example.com"), /管理者/);
  });
  it('rolls the installation back when registering the operator fails', async () => {
    const { sqlite } = await seededEnv();
    const actor = userIdOf(sqlite, 'admin');
    sqlite.exec("CREATE TRIGGER refuse_operator BEFORE INSERT ON update_operators BEGIN SELECT RAISE(ABORT, 'refused'); END;");
    assert.throws(() => sqlite.prepare(register('new', 'v', 'build', actor)).all(), /refused/);
    assert.equal(sqlite.prepare('SELECT * FROM update_install').get(), undefined);
    sqlite.exec("INSERT INTO update_install(id,runner_id,worker_version,build_id) VALUES (1,'previous','old','old')");
    assert.throws(() => sqlite.prepare(register('new', 'v', 'build', actor)).all(), /refused/);
    assert.equal(sqlite.prepare('SELECT runner_id FROM update_install').get()!.runner_id, 'previous');
  });

  it('never issues an account-wide credential and revokes a token if its returned scope is wrong', async () => {
    const io = { ...terminalIo(), env: { CLOUDFLARE_API_TOKEN: 'issuer' } };
    const account = 'a'.repeat(32);
    const worker = 'b'.repeat(32);
    const scopes = ['com.cloudflare.edge.worker'];
    let group = { id: 'editor', name: 'Workers Editor', scopes, is_selectable: true };
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push(init.method!);
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer issuer');
      if (url.includes('permission_groups?')) return answer([group]);
      if (url.endsWith('/workers/workers/tasklog')) return answer({ id: worker, name: 'tasklog' });
      if (init.method === 'DELETE' && url.endsWith('/tokens/created')) return answer({ id: 'created' });
      assert.equal(url, 'https://api.cloudflare.com/client/v4/accounts/' + account + '/tokens');
      const { policies } = parseJsonText(init.body);
      assert.deepEqual(policies, [
        {
          effect: 'allow',
          permission_groups: [{ id: 'editor' }],
          resources: { ['com.cloudflare.api.account.' + account]: { ['com.cloudflare.edge.worker.' + worker]: '*' } },
        },
      ]);
      return answer({ id: 'created', value: 'dedicated', policies: [{ ...policies[0], resources: { '*': '*' } }] });
    }) as typeof fetch;
    assert.equal(await issueUpdateToken(io, account, 'tasklog'), null);
    group = { ...group, name: 'Individual Workers Editor', is_selectable: false };
    assert.equal(await issueUpdateToken(io, account, 'tasklog'), null);
    group.is_selectable = true;
    await assert.rejects(issueUpdateToken(io, account, 'tasklog'), /発行されたトークン/);
    assert.deepEqual(calls, ['GET', 'GET', 'GET', 'GET', 'POST', 'DELETE']);
  });
  it('sets up a private scheduled Worker in deploy or standalone mode without copying the deploy token', async () => {
    for (const setupOnly of [false, true]) {
      const { sqlite } = await seededEnv();
      const dir = mkdtempSync(path.join(tmpdir(), 'tasklog-install-test-'));
      const server = path.join(dir, 'server');
      const write = (file: string, value: unknown) => writeFileSync(path.join(dir, file), JSON.stringify(value));
      mkdirSync(path.join(server, 'ssr'), { recursive: true });
      write('server/ssr/wrangler.json', {
        main: 'index.js',
        vars: { WORKERS_AI_MODEL: 'model' },
        assets: { binding: 'ASSETS' },
        ai: { binding: 'AI' },
        d1_databases: [{ binding: 'DB' }],
        r2_buckets: [{ binding: 'STORAGE' }],
      });
      write('updater.json', { ...installer, version: VERSION });
      write('updater.mjs', 'dummy');
      if (setupOnly)
        sqlite.exec("INSERT INTO update_install(id,runner_id,worker_version,build_id) VALUES (1,'previous','previous','previous')");
      let exists = setupOnly;
      let failAt = '';
      let revoked = 0;
      let config: Target | undefined;
      const outputs: string[] = [];
      const answerJson = (data: unknown) => ({ status: 0, stdout: JSON.stringify(data), stderr: '' });
      const io: Io = {
        ...terminalIo(),
        env: {
          TASKLOG_SERVER_DIR: server,
          XDG_CONFIG_HOME: dir,
          CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
          CLOUDFLARE_API_TOKEN: 'deploy-only',
          TASKLOG_UPDATE_TOKEN: setupOnly ? 'worker-only' : undefined,
          TASKLOG_UPDATE_OPERATOR: 'admin',
          TASKLOG_ORIGIN: origin,
        },
        interactive: false,
        out: (text) => outputs.push(text),
        err: (text) => outputs.push(text),
        run(program, args, _capture, env, input) {
          assert.equal(program, 'npx');
          const isUpdater = env?.WRANGLER_CI_OVERRIDE_NAME === 'tasklog-updates';
          const command = args.slice(2, args.indexOf('--config'));
          const configText = readFileSync(args[args.indexOf('--config') + 1], 'utf8');
          assert.doesNotMatch(configText + JSON.stringify(args), /worker-only|deploy-only/);
          if (command[0] === 'deploy') {
            if (isUpdater) {
              assert.ok(sqlite.prepare('SELECT * FROM update_maintenance').get());
              const parsed = JSON.parse(configText);
              assert.equal(parsed.workers_dev, false);
              assert.equal(parsed.preview_urls, false);
              assert.deepEqual(parsed.triggers.crons, ['* * * * *']);
              assert.equal(parsed.d1_databases[0].database_id, 'database');
              config = parsed.vars.TARGET;
              assert.equal(command[command.indexOf('--secrets-file') + 1], '/dev/stdin');
              assert.deepEqual(JSON.parse(input!), { UPDATE_TOKEN: 'worker-only' });
              if (failAt === 'demote') sqlite.exec("UPDATE users SET role='member' WHERE user_id='admin'");
              if (failAt === 'cron') return { status: 1, stdout: '', stderr: 'Cron failed' };
            } else {
              assert.equal(exists, false);
              exists = true;
            }
            return answerJson({});
          }
          if (command[0] === 'deployments') {
            if (isUpdater && failAt === 'preflight') return { status: 1, stdout: '', stderr: 'status failed' };
            if ((isUpdater && !config) || !exists) return { status: 1, stdout: '', stderr: '[code: 10007]' };
            return answerJson({ versions: [{ version_id: 'original', percentage: 100 }] });
          }
          if (command[0] === 'versions' && command[1] === 'view') {
            if (!isUpdater) return answerJson({ resources: { bindings } });
            return answerJson({
              annotations: { 'workers/tag': failAt === 'tag' ? 'other' : 'tasklog-updater' },
              resources: { bindings: [{ name: 'DB', type: 'd1', database_id: failAt === 'db' ? 'other' : 'database' }] },
            });
          }
          if (command[0] === 'versions' && command[1] === 'upload') {
            writeFileSync(env!.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: 'version-upload', version_id: 'original' }));
            return answerJson({});
          }
          if (command[0] === 'versions' && command[1] === 'deploy') return answerJson({});
          if (command[0] === 'd1' && command[1] === 'migrations' && !setupOnly) return answerJson({});
          if (command[0] === 'd1' && command[1] === 'execute') {
            const sql = command.at(-1)!;
            const results = sql.includes('sqlite_master')
              ? ['issues', 'space_settings', 'wiki_revisions', 'd1_migrations', 'update_maintenance'].map((name) => ({ name }))
              : sqlite.prepare(sql).all();
            return answerJson([{ success: true, results }]);
          }
          throw new Error('Unexpected command ' + command.join(' '));
        },
      };
      globalThis.fetch = (async (url: string, opts?: RequestInit) => {
        if (url === origin + '/api/health')
          return Response.json(
            { build: { ...before, version: VERSION } },
            { headers: { [DEPLOYMENT_HEADER]: await deploymentHash('original') } }
          );
        if (url.includes('/tokens') || url.endsWith('/workers/workers/tasklog')) {
          assert.ok(!setupOnly);
          if (opts?.method === 'DELETE') return answer({ id: ++revoked });
          assert.equal(new Headers(opts?.headers).get('Authorization'), 'Bearer deploy-only');
          if (url.includes('/permission_groups?'))
            return answer([
              { id: 'editor', name: 'Individual Workers Editor', scopes: ['com.cloudflare.edge.worker'], is_selectable: true },
            ]);
          if (url.endsWith('/workers/workers/tasklog')) return answer({ id: 'b'.repeat(32), name: 'tasklog' });
          return answer({ id: 'issued', value: 'worker-only', policies: parseJsonText(opts?.body).policies });
        }
        assert.equal(new Headers(opts?.headers).get('Authorization'), 'Bearer worker-only');
        if (url.endsWith('/deployments')) return answer({ deployments: [{ versions: [{ version_id: 'original', percentage: 100 }] }] });
        return answer({ resources: { bindings } });
      }) as typeof fetch;
      try {
        if (!setupOnly) {
          assert.equal(await main(['deploy', '--updates', '--yes'], io), 2);
          assert.equal(exists, false);
          assert.ok(outputs.at(-1)?.includes(`npx tasklog-cli@${VERSION} deploy --yes`));
          assert.ok(outputs.at(-1)?.includes(`npx tasklog-cli@${VERSION} update --name tasklog --yes`));
          exists = true;
        }
        assert.equal(await main(setupOnly ? ['update', '--yes'] : ['deploy', '--updates', '--yes'], io), 0, outputs.join());
        assert.ok(config);
        assert.equal(config.database, 'database');
        if (setupOnly) {
          assert.notEqual(config.runnerId, 'previous');
          assert.equal(config.previousRunnerId, 'previous');
        }
        assert.equal(sqlite.prepare('SELECT * FROM update_maintenance').get(), undefined);
        assert.equal(sqlite.prepare('SELECT runner_id FROM update_install').get()?.runner_id, config.runnerId);
        assert.equal(sqlite.prepare('SELECT user_id FROM update_operators').get()?.user_id, userIdOf(sqlite, 'admin'));
        if (setupOnly) {
          const original = config;
          for (failAt of ['tag', 'db']) {
            assert.equal(await main(['update', '--yes'], io), 1);
            assert.match(outputs.at(-1)!, /同名の別の Worker/);
            assert.equal(config, original, 'must not deploy over an unrelated Worker');
          }
          failAt = '';
          assert.equal(await main(['update', '--yes'], io), 0, outputs.join());
          const registered = sqlite.prepare('SELECT * FROM update_install').get();
          failAt = 'demote';
          assert.equal(await main(['update', '--yes'], io), 2);
          assert.match(outputs.at(-1)!, /更新担当者の登録/);
          assert.deepEqual(sqlite.prepare('SELECT * FROM update_install').get(), registered);
          assert.equal(sqlite.prepare('SELECT * FROM update_maintenance').get(), undefined);
        } else {
          for (failAt of ['preflight', 'cron']) {
            assert.equal(await main(['update', '--yes'], io), 1);
            assert.equal(revoked, 1);
            assert.equal(sqlite.prepare('SELECT * FROM update_maintenance').get(), undefined);
          }
          assert.ok(outputs.at(-2)?.includes(`npx tasklog-cli@${VERSION} update --name tasklog`));
          assert.match(outputs.join(), /tasklog-updates-[0-9a-f]{8}.*失効/);
        }
        assert.doesNotMatch(outputs.join(), /worker-only|deploy-only/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
