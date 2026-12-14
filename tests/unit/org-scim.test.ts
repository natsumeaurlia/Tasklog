import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import * as loginRoute from '../../routes/api/auth/login.ts';
import * as bootstrapRoute from '../../routes/api/bootstrap.ts';
import * as orgRoute from '../../routes/api/org/index.ts';
import * as scimTokenRoute from '../../routes/api/org/scim-token.ts';
import * as orgUserRoute from '../../routes/api/org/users/[id].ts';
import * as usersRoute from '../../routes/api/users/index.ts';
import * as scimUserRoute from '../../routes/api/scim/v2/Users/[id].ts';
import * as scimUsersRoute from '../../routes/api/scim/v2/Users/index.ts';
import { sessionCookieFor, seededEnv, userIdOf } from '../helpers/org.ts';
import { seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';
import type { RouteResponse } from '../helpers/route-app.ts';

const PASSWORD = ['tasklog', '123'].join('');

async function scimApp() {
  const { env, sqlite } = await seededEnv();
  const app = createRouteApp(env, {
    '/api/org': orgRoute,
    '/api/org/scim-token': scimTokenRoute,
    '/api/org/users/:id': orgUserRoute,
    '/api/users': usersRoute,
    '/api/bootstrap': bootstrapRoute,
    '/api/auth/login': loginRoute,
    '/api/scim/v2/Users': scimUsersRoute,
    '/api/scim/v2/Users/:id': scimUserRoute,
  });
  const asAdmin = { Cookie: sessionCookieFor(sqlite, userIdOf(sqlite, 'admin')) };
  const issued = await app.request('/api/org/scim-token', { method: 'POST', headers: asAdmin });
  assert.equal(issued.status, 201);
  const token: string = issued.data.token;
  const scim = async (path: string, method = 'GET', body?: unknown): Promise<RouteResponse> => {
    const res = await app.request(`/api/scim/v2/Users${path}`, {
      method,
      body,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/scim+json' },
    });
    return { ...res, data: scimJson(res) };
  };
  return { app, sqlite, DB: env.DB, asAdmin, token, scim };
}

/** SCIM answers in `application/scim+json`, which the route app leaves as text. */
function scimJson(res: RouteResponse): any {
  return typeof res.data === 'string' && res.data ? JSON.parse(res.data) : res.data;
}

const NEW_USER = {
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
  userName: 'Kato@Tasklog.example',
  name: { givenName: '恵', familyName: '加藤' },
  emails: [{ value: 'kato@tasklog.example', type: 'work', primary: true }],
  active: true,
};

describe('SCIM 2.0 provisioning', () => {
  it('answers 401 without the current token or while SCIM is switched off', async () => {
    const { app, asAdmin, token, scim } = await scimApp();
    assert.equal((await scim('')).status, 200);
    const missing = await app.request('/api/scim/v2/Users');
    assert.equal(missing.status, 401);
    assert.deepEqual(scimJson(missing).schemas, ['urn:ietf:params:scim:api:messages:2.0:Error']);
    const wrong = await app.request('/api/scim/v2/Users', { headers: { Authorization: 'Bearer scim_wrong' } });
    assert.equal(wrong.status, 401);

    await app.request('/api/org', { method: 'PATCH', headers: asAdmin, body: { scim_enabled: false } });
    const disabled = await app.request('/api/scim/v2/Users', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(disabled.status, 401);
    assert.equal(
      (await app.request('/api/scim/v2/Users/1', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } })).status,
      401
    );
  });

  it('creates a user, finds it by userName and id, and refuses a duplicate', async () => {
    const { app, sqlite, scim } = await scimApp();
    const created = await scim('', 'POST', NEW_USER);
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('Content-Type'), 'application/scim+json');
    assert.equal(created.data.userName, 'kato@tasklog.example');
    assert.equal(created.data.displayName, '加藤 恵');
    assert.equal(created.data.active, true);
    assert.equal(created.headers.get('Location'), `http://localhost:8787/api/scim/v2/Users/${created.data.id}`);
    const row = sqlite.prepare("SELECT role, status FROM users WHERE email = 'kato@tasklog.example'").get() as Record<string, string>;
    assert.deepEqual({ ...row }, { role: 'member', status: 'active' });
    // SCIM sets no password: the account gets a random one nobody knows, so it signs in through SSO only.
    for (const password of ['', PASSWORD, 'kato@tasklog.example']) {
      const login = await app.request('/api/auth/login', { method: 'POST', body: { email: 'kato@tasklog.example', password } });
      assert.notEqual(login.status, 200, `password ${JSON.stringify(password)}`);
    }

    const found = await scim(`?filter=${encodeURIComponent('userName eq "KATO@tasklog.example"')}`);
    assert.equal(found.data.totalResults, 1);
    assert.equal(found.data.Resources[0].id, created.data.id);
    const none = await scim(`?filter=${encodeURIComponent('userName eq "nobody@tasklog.example"')}`);
    assert.equal(none.data.totalResults, 0);
    assert.deepEqual(none.data.Resources, []);
    const unsupported = await scim(`?filter=${encodeURIComponent('externalId eq "abc"')}`);
    assert.equal(unsupported.status, 400);
    assert.equal(unsupported.data.scimType, 'invalidFilter');

    assert.equal((await scim(`/${created.data.id}`)).data.userName, 'kato@tasklog.example');
    assert.equal((await scim('/99999')).status, 404);

    const stagedId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status, import_staging) VALUES ('scimstaged', 'scim-staged@tasklog.example', 'SCIM Staged', '', 'member', 'invited', 1)"
        )
        .run().lastInsertRowid
    );
    assert.equal((await scim(`?filter=${encodeURIComponent('userName eq "scim-staged@tasklog.example"')}`)).data.totalResults, 0);
    assert.equal((await scim('')).data.totalResults, 5);
    assert.equal((await scim(`/${stagedId}`)).status, 404);
    assert.equal((await scim(`/${stagedId}`, 'PATCH', { active: true })).status, 404);

    const busy = await scim('', 'POST', { userName: 'scim-staged@tasklog.example' });
    assert.equal(busy.status, 503);
    assert.equal((await scim(`/${created.data.id}`, 'PUT', { userName: 'scim-staged@tasklog.example' })).status, 503);
    const duplicate = await scim('', 'POST', NEW_USER);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.data.scimType, 'uniqueness');
    const notEmail = await scim('', 'POST', { ...NEW_USER, userName: 'kato', emails: [] });
    assert.equal(notEmail.status, 400);
  });

  it('rechecks an import reservation that lands between SCIM lookup and write', async () => {
    for (const method of ['POST', 'PUT']) {
      const { DB, sqlite, scim } = await scimApp();
      const id = userIdOf(sqlite, 'sato');
      const prepare = DB.prepare.bind(DB);
      DB.prepare = (sql: string) => {
        if (/^(insert into|update) "users"/i.test(sql)) {
          DB.prepare = prepare;
          sqlite
            .prepare(
              "INSERT INTO users (user_id,email,name,password_hash,role,status,import_staging) VALUES ('reserved',?,'Reserved','','member','invited',1)"
            )
            .run('reserved@tasklog.example');
        }
        return prepare(sql);
      };
      const path = method === 'POST' ? '' : '/' + id;
      const body = { userName: 'reserved@tasklog.example' };
      const busy = await scim(path, method, body);
      assert.equal(busy.status, 503);
      assert.equal(busy.headers.get('Retry-After'), '60');
      assert.equal(sqlite.prepare('SELECT email FROM users WHERE id = ?').get(id)?.email, 'sato@tasklog.example');
      sqlite.exec("DELETE FROM users WHERE user_id='reserved'");
      assert.equal((await scim(path, method, body)).status, method === 'POST' ? 201 : 200);
    }
  });

  it('pages through the users with startIndex and count', async () => {
    const { scim } = await scimApp();
    const page = await scim('?startIndex=2&count=2');
    assert.equal(page.data.totalResults, 4);
    assert.equal(page.data.startIndex, 2);
    assert.equal(page.data.itemsPerPage, 2);
    assert.deepEqual(
      page.data.Resources.map((u: { userName: string }) => u.userName),
      ['sato@tasklog.example', 'suzuki@tasklog.example']
    );
  });

  it('deactivates with an Okta PATCH so that the session, the API key and the password stop working, and reactivates with an Entra ID PATCH', async () => {
    const { app, sqlite, scim } = await scimApp();
    const satoId = userIdOf(sqlite, 'sato');
    const satoCookie = sessionCookieFor(sqlite, satoId);
    const satoKey = seededApiKey(sqlite, 'sato');
    const whoAmI = async () => ({
      bySession: (await app.request('/api/bootstrap', { headers: { Cookie: satoCookie } })).data.user?.email ?? null,
      byApiKey: (await app.request('/api/bootstrap', { headers: { 'X-API-Key': satoKey } })).data.user?.email ?? null,
    });
    const passwordLogin = () =>
      app.request('/api/auth/login', { method: 'POST', body: { email: 'sato@tasklog.example', password: PASSWORD } });
    assert.deepEqual(await whoAmI(), { bySession: 'sato@tasklog.example', byApiKey: 'sato@tasklog.example' });

    const okta = await scim(`/${satoId}`, 'PATCH', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [{ op: 'replace', value: { active: false } }],
    });
    assert.equal(okta.status, 200);
    assert.equal(okta.data.active, false);
    assert.deepEqual(await whoAmI(), { bySession: null, byApiKey: null });
    assert.equal((await passwordLogin()).status, 403);

    const entra = await scim(`/${satoId}`, 'PATCH', {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: [
        { op: 'Replace', path: 'active', value: 'True' },
        { op: 'Replace', path: 'name.familyName', value: '佐藤' },
        { op: 'Replace', path: 'name.givenName', value: '美咲子' },
      ],
    });
    assert.equal(entra.status, 200);
    assert.equal(entra.data.active, true);
    assert.equal(entra.data.displayName, '佐藤 美咲子');
    assert.equal((await passwordLogin()).status, 200);
    assert.equal((await whoAmI()).byApiKey, 'sato@tasklog.example');

    const actions = (
      sqlite.prepare("SELECT action FROM audit_logs WHERE target = 'sato@tasklog.example' AND action LIKE 'SCIM%' ORDER BY id").all() as {
        action: string;
      }[]
    ).map((r) => r.action);
    assert.deepEqual(actions, ['SCIMでユーザーを無効化', 'SCIMでユーザーを有効化']);
  });

  it('lists a deactivated user as suspended, apart from the signups that wait for approval, until a space administrator reactivates it', async () => {
    const { app, sqlite, asAdmin, scim } = await scimApp();
    const satoId = userIdOf(sqlite, 'sato');
    const emails = async (status: string) =>
      (await app.request(`/api/users?status=${status}`, { headers: asAdmin })).data.users.map((u: { email: string }) => u.email);
    const passwordLogin = () =>
      app.request('/api/auth/login', { method: 'POST', body: { email: 'sato@tasklog.example', password: PASSWORD } });

    await scim(`/${satoId}`, 'PATCH', { Operations: [{ op: 'replace', value: { active: false } }] });

    assert.deepEqual(await emails('suspended'), ['sato@tasklog.example']);
    assert.deepEqual(await emails('pending'), []);
    assert.equal((await app.request('/api/bootstrap', { headers: asAdmin })).data.pendingUsers, 0);
    const refused = await passwordLogin();
    assert.deepEqual(
      [refused.status, refused.data.error],
      [403, { code: 'ACCOUNT_SUSPENDED', message: 'このアカウントは停止されています。スペース管理者に確認してください。' }]
    );

    const resumed = await app.request(`/api/org/users/${satoId}`, { method: 'PATCH', headers: asAdmin, body: { status: 'active' } });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.mail, undefined);
    assert.deepEqual(await emails('suspended'), []);
    assert.equal((await passwordLogin()).status, 200);
    const actions = (
      sqlite.prepare('SELECT action FROM audit_logs WHERE target = ? ORDER BY id').all(`user#${satoId}`) as { action: string }[]
    ).map((r) => r.action);
    assert.deepEqual(actions, ['ユーザーの停止を解除']);
  });

  it('replaces a user with PUT and deletes it with DELETE', async () => {
    const { sqlite, scim } = await scimApp();
    const suzukiId = userIdOf(sqlite, 'suzuki');
    const replaced = await scim(`/${suzukiId}`, 'PUT', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: 'kenta.suzuki@tasklog.example',
      displayName: '鈴木 健太郎',
      active: true,
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.data.userName, 'kenta.suzuki@tasklog.example');
    assert.equal(replaced.data.displayName, '鈴木 健太郎');
    const taken = await scim(`/${suzukiId}`, 'PUT', { userName: 'sato@tasklog.example' });
    assert.equal(taken.status, 409);

    // A user who created a project and belongs to a team: the project stays, the membership goes.
    sqlite.prepare("UPDATE projects SET created_by = ? WHERE project_key = 'WEB'").run(suzukiId);
    const teamId = sqlite.prepare("INSERT INTO teams (name) VALUES ('削除検証')").run().lastInsertRowid;
    sqlite.prepare('INSERT INTO team_members (team_id, user_id) VALUES (?, ?)').run(teamId, suzukiId);
    const deleted = await scim(`/${suzukiId}`, 'DELETE');
    assert.equal(deleted.status, 204);
    assert.equal((await scim(`/${suzukiId}`)).status, 404);
    assert.equal(sqlite.prepare('SELECT id FROM users WHERE id = ?').get(suzukiId), undefined);
    assert.deepEqual(
      { ...(sqlite.prepare("SELECT created_by FROM projects WHERE project_key = 'WEB'").get() as object) },
      { created_by: null }
    );
    assert.equal(sqlite.prepare('SELECT user_id FROM team_members WHERE team_id = ?').get(teamId), undefined);
  });

  it('keeps the last active admin', async () => {
    const { sqlite, scim } = await scimApp();
    const adminId = userIdOf(sqlite, 'admin');
    const deactivate = await scim(`/${adminId}`, 'PATCH', { Operations: [{ op: 'replace', path: 'active', value: false }] });
    assert.equal(deactivate.status, 400);
    assert.equal(deactivate.data.scimType, 'mutability');
    assert.equal((await scim(`/${adminId}`, 'DELETE')).status, 400);
    assert.equal((sqlite.prepare('SELECT status FROM users WHERE id = ?').get(adminId) as { status: string }).status, 'active');
  });
});
