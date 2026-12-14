import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import * as loginRoute from '../../routes/api/auth/login.ts';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as bootstrapRoute from '../../routes/api/bootstrap.ts';
import * as scimTokenRoute from '../../routes/api/org/scim-token.ts';
import * as scimUserRoute from '../../routes/api/scim/v2/Users/[id].ts';
import { importTasklogBundles } from '../../server/import-export.ts';
import type { AuthUser, Env } from '../../server/types.ts';
import { validEmail } from '../../server/users.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';
import { sessionCookieFor, seededEnv, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const PASSWORD = ['tasklog', '123'].join('');
const routes = { '/api/auth/register': registerRoute, '/api/bootstrap': bootstrapRoute };

function harness(env: Partial<Env> = {}) {
  const { DB, sqlite } = createMemoryDb();
  const app = createRouteApp({ DB, ...env } as unknown as Env, routes);
  const signup = (body: Record<string, string>) =>
    app.request('/api/auth/register', {
      method: 'POST',
      body: { name: '新規', password: PASSWORD, ...body },
      headers: { 'CF-Connecting-IP': '198.51.100.9' },
    });
  const count = (where = '1') => (sqlite.prepare(`SELECT COUNT(*) AS n FROM users WHERE ${where}`).get() as { n: number }).n;
  return { app, signup, count };
}

describe('signing up', () => {
  it('asks for SETUP_TOKEN before anyone can become the first admin', async () => {
    const { app, signup, count } = harness({ SETUP_TOKEN: 'setup-secret' });
    assert.equal((await app.request('/api/bootstrap')).data.setupTokenRequired, true);
    assert.equal((await signup({ email: 'first@example.com' })).status, 403);
    const wrong = await signup({ email: 'first@example.com', setup_token: 'wrong' });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.data.error.code, 'SETUP_TOKEN_INVALID');
    assert.equal(count(), 0);
    const created = await signup({ email: 'first@example.com', setup_token: 'setup-secret' });
    assert.equal(created.status, 201);
    assert.equal(created.data.user.role, 'admin');
    assert.equal((await app.request('/api/bootstrap')).data.setupTokenRequired, false);
  });

  it('lets only one of two simultaneous signups on an empty space become admin', async () => {
    const { signup, count } = harness();
    const [a, b] = await Promise.all([signup({ email: 'a@example.com' }), signup({ email: 'b@example.com' })]);
    assert.deepEqual(
      [a.status, b.status].sort((x, y) => x - y),
      [201, 409]
    );
    assert.equal([a, b].find((res) => res.status === 409)!.data.error.code, 'ALREADY_SET_UP');
    assert.equal(count("role = 'admin'"), 1);
  });

  it('refuses an address that reads as a link', () => {
    assert.equal(validEmail('a@evil.example/login'), false);
    assert.equal(validEmail('a@evil.example?x=1'), false);
    assert.equal(validEmail('https://evil.example@x'), false);
    assert.equal(validEmail(`${'a'.repeat(242)}@example.com`), true);
    assert.equal(validEmail(`${'a'.repeat(243)}@example.com`), false);
    assert.equal(validEmail('o.brien+tag@example.co.jp'), true);
  });
});

describe('an account registered before addresses were checked this strictly', () => {
  const LEGACY = 'sato/old@tasklog.example';
  async function legacyHarness() {
    const { env, sqlite } = await seededEnv();
    sqlite.prepare("UPDATE users SET email = ? WHERE user_id = 'sato'").run(LEGACY);
    const app = createRouteApp(env, {
      '/api/auth/login': loginRoute,
      '/api/org/scim-token': scimTokenRoute,
      '/api/scim/v2/Users/:id': scimUserRoute,
    });
    return { env, sqlite, app, sato: userIdOf(sqlite, 'sato'), admin: userIdOf(sqlite, 'admin') };
  }

  it('still signs in', async () => {
    const { app } = await legacyHarness();
    assert.equal((await app.request('/api/auth/login', { method: 'POST', body: { email: LEGACY, password: PASSWORD } })).status, 200);
  });

  it('keeps syncing over SCIM while its address stays the same', async () => {
    const { sqlite, app, sato, admin } = await legacyHarness();
    const issued = await app.request('/api/org/scim-token', { method: 'POST', headers: { Cookie: sessionCookieFor(sqlite, admin) } });
    const put = await app.request(`/api/scim/v2/Users/${sato}`, {
      method: 'PUT',
      body: { userName: LEGACY, active: false },
      headers: { Authorization: `Bearer ${issued.data.token}`, 'Content-Type': 'application/scim+json' },
    });
    assert.equal(put.status, 200);
  });

  it('still links to the same person in an imported project', async () => {
    const { env, sqlite, sato, admin } = await legacyHarness();
    const importer = sqlite.prepare('SELECT * FROM users WHERE id = ?').get(admin) as unknown as AuthUser;
    const { projects } = await importTasklogBundles(env.DB, importer, [
      { project: { project_key: 'LEGACY', name: 'Legacy' }, users: [{ ref: 'u1', name: '佐藤', email: LEGACY, role: 'member' }] },
    ]);
    assert.ok(sqlite.prepare('SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?').get(projects[0].project.id, sato));
  });
});
