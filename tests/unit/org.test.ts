import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import * as reviewRoute from '../../routes/api/ai/review.ts';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as bootstrapRoute from '../../routes/api/bootstrap.ts';
import * as orgRoute from '../../routes/api/org/index.ts';
import * as orgUserRoute from '../../routes/api/org/users/[id].ts';
import * as githubRoute from '../../routes/api/projects/[key]/git/repos/[id]/[resource].ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as spaceRoute from '../../routes/api/space/index.ts';
import * as usageRoute from '../../routes/api/space/usage.ts';
import * as teamRoute from '../../routes/api/teams/[id]/index.ts';
import * as teamMemberRoute from '../../routes/api/teams/[id]/members/[userId].ts';
import * as teamMembersRoute from '../../routes/api/teams/[id]/members/index.ts';
import * as teamsRoute from '../../routes/api/teams/index.ts';
import { ipAllowed } from '../../server/ip-guard.ts';
import { requestHeaders, requestUrl } from '../helpers/fetch.ts';
import { sessionCookieFor, seededEnv, startLocalServer, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function orgApp(bindings: Record<string, unknown> = {}) {
  const { env, sqlite } = await seededEnv(bindings);
  const app = createRouteApp(env, {
    '/api/org': orgRoute,
    '/api/space': spaceRoute,
    '/api/space/usage': usageRoute,
    '/api/bootstrap': bootstrapRoute,
    '/api/auth/register': registerRoute,
    '/api/projects': projectsRoute,
    '/api/ai/review': reviewRoute,
    '/api/org/users/:id': orgUserRoute,
    '/api/teams': teamsRoute,
    '/api/teams/:id': teamRoute,
    '/api/teams/:id/members': teamMembersRoute,
    '/api/teams/:id/members/:userId': teamMemberRoute,
    '/api/projects/:key/git/repos/:id/:resource': githubRoute,
  });
  const asAdmin = { Cookie: sessionCookieFor(sqlite, userIdOf(sqlite, 'admin')) };
  const asMember = { Cookie: sessionCookieFor(sqlite, userIdOf(sqlite, 'sato')) };
  const patchOrg = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.request('/api/org', { method: 'PATCH', headers: { ...asAdmin, ...headers }, body });
  return { app, sqlite, asAdmin, asMember, patchOrg };
}

describe('organization settings API', () => {
  it('is for admins only and reports credentials as set, never their values', async () => {
    const { app, asAdmin, asMember, patchOrg } = await orgApp();
    assert.equal((await app.request('/api/org', { headers: asMember })).status, 403);
    assert.equal((await app.request('/api/org', { method: 'PATCH', headers: asMember, body: { ai_enabled: false } })).status, 403);

    await patchOrg({ ai_api_key: 'sk-secret', sso_client_secret: 'oidc-secret' });
    const res = await app.request('/api/org', { headers: asAdmin });
    assert.equal(res.status, 200);
    assert.equal(res.data.org.has_ai_api_key, true);
    assert.equal(res.data.org.has_sso_client_secret, true);
    assert.ok(!JSON.stringify(res.data).includes('sk-secret'));
    assert.ok(!JSON.stringify(res.data).includes('oidc-secret'));
    assert.equal(res.data.client_ip, '127.0.0.1');
  });

  it('validates the session length and password length per field instead of storing 8', async () => {
    const { patchOrg, sqlite } = await orgApp();
    const refused: Record<string, unknown>[] = [
      { session_timeout_days: 0 },
      { session_timeout_days: 'abc' },
      { session_timeout_days: 366 },
      { password_min_length: 5 },
      { password_min_length: 33 },
      { ai_provider: 'gemini' },
      { ai_enabled: 'yes' },
    ];
    for (const body of refused) {
      const res = await patchOrg(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.error.code, 'INVALID_SETTING');
    }
    const saved = await patchOrg({ session_timeout_days: '90', password_min_length: 12 });
    assert.equal(saved.data.org.session_timeout_days, 90);
    assert.equal(saved.data.org.password_min_length, 12);
    await patchOrg({ session_timeout_days: 90, password_min_length: 14 });
    const audit = sqlite.prepare("SELECT target FROM audit_logs WHERE action = '組織設定を更新' ORDER BY id").all() as { target: string }[];
    assert.deepEqual(
      audit.map((a) => a.target),
      ['session_timeout_days, password_min_length', 'password_min_length']
    );
  });

  it('rejects non-string objects for URL and list settings instead of clearing stored values', async () => {
    const { app, asAdmin, patchOrg } = await orgApp();
    const initial = await patchOrg({
      ai_api_url: 'https://llm.internal.example/v1/chat/completions',
      sso_userinfo_url: 'https://idp.example/userinfo',
      email_allowed_domains: ['example.com'],
      allowed_ips: ['127.0.0.1/32'],
    });
    assert.equal(initial.status, 200);

    const invalidPayloads: Record<string, unknown>[] = [
      { ai_api_url: { bad: 1 } },
      { sso_userinfo_url: { bad: 1 } },
      { email_allowed_domains: { bad: 1 } },
      { email_allowed_domains: [{ bad: 1 }] },
      { allowed_ips: { bad: 1 } },
      { ai_model: { bad: 1 } },
      { ai_api_key: { bad: 1 } },
    ];
    for (const body of invalidPayloads) {
      const res = await patchOrg(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.error.code, 'INVALID_SETTING');
    }

    const after = await app.request('/api/org', { headers: asAdmin });
    assert.equal(after.data.org.ai_api_url, 'https://llm.internal.example/v1/chat/completions');
    assert.equal(after.data.org.sso_userinfo_url, 'https://idp.example/userinfo');
    assert.deepEqual(after.data.org.email_allowed_domains, ['example.com']);
    assert.deepEqual(after.data.org.allowed_ips, ['127.0.0.1/32']);
  });
});

describe('IP restriction', () => {
  it('matches IPv4 and IPv6 addresses and CIDR blocks, including IPv4-mapped IPv6 clients', () => {
    const rules = ['203.0.113.0/24', '198.51.100.42', '2001:db8::/32', '::1'];
    const expectations: [string, boolean][] = [
      ['203.0.113.200', true],
      ['203.0.114.1', false],
      ['198.51.100.42', true],
      ['198.51.100.43', false],
      ['2001:db8:0:0:0:0:0:9', true],
      ['2001:DB8:ffff::1', true],
      ['2001:db9::1', false],
      ['::ffff:203.0.113.9', true],
      ['0:0:0:0:0:0:0:1', true],
      ['not-an-ip', false],
    ];
    for (const [ip, allowed] of expectations) assert.equal(ipAllowed(rules, ip), allowed, ip);
    assert.equal(ipAllowed(['0.0.0.0/0'], '192.0.2.1'), true);
    assert.equal(ipAllowed(['0.0.0.0/0'], '2001:db8::1'), false);
    assert.equal(ipAllowed(['::/0'], '2001:db8::1'), true);
    assert.equal(ipAllowed([], '192.0.2.1'), false);
  });

  it('blocks addresses outside the allowlist and refuses a list that would lock out the admin saving it', async () => {
    const { app, asAdmin, patchOrg } = await orgApp();
    const fromIp = (ip: string) => ({ 'CF-Connecting-IP': ip });

    const invalid = await patchOrg({ ip_restriction_enabled: true, allowed_ips: '203.0.113.0/24\nnot-an-ip' }, fromIp('203.0.113.5'));
    assert.equal(invalid.status, 400);
    assert.ok(invalid.data.error.message.includes('not-an-ip'));

    const lockout = await patchOrg({ ip_restriction_enabled: true, allowed_ips: ['2001:db8::/32'] }, fromIp('203.0.113.5'));
    assert.equal(lockout.status, 409);
    assert.equal(lockout.data.error.code, 'IP_LOCKOUT');
    assert.equal((await app.request('/api/projects', { headers: { ...asAdmin, ...fromIp('198.51.100.1') } })).status, 200);
    assert.equal((await patchOrg({ ip_restriction_enabled: true, allowed_ips: [] }, fromIp('203.0.113.5'))).status, 409);

    const saved = await patchOrg({ ip_restriction_enabled: true, allowed_ips: '2001:db8::/32\n203.0.113.0/24' }, fromIp('2001:db8::5'));
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data.org.allowed_ips, ['2001:db8::/32', '203.0.113.0/24']);
    const statusFrom = async (ip: string) => (await app.request('/api/projects', { headers: { ...asAdmin, ...fromIp(ip) } })).status;
    assert.equal(await statusFrom('2001:db8:1:2::3'), 200);
    assert.equal(await statusFrom('::ffff:203.0.113.77'), 200);
    assert.equal(await statusFrom('2001:db9::1'), 403);
    assert.equal(await statusFrom('198.51.100.1'), 403);

    assert.equal((await patchOrg({ allowed_ips: ['2001:db8::/32'] }, fromIp('203.0.113.5'))).status, 409);
    assert.equal((await patchOrg({ ip_restriction_enabled: false }, fromIp('203.0.113.5'))).status, 200);
    assert.equal(await statusFrom('198.51.100.1'), 200);
  });
});

describe('AI assistant settings', () => {
  it('sends an OpenAI Chat Completions request to the configured endpoint with the configured model and key', async () => {
    const llm = await startLocalServer(() => ({ status: 200, body: { choices: [{ message: { content: ' 推敲した文章です ' } }] } }));
    try {
      const { app, asAdmin, asMember, patchOrg } = await orgApp();
      assert.equal((await app.request('/api/bootstrap', { headers: asMember })).data.aiAvailable, false);
      const saved = await patchOrg({
        ai_provider: 'openai',
        ai_api_url: `${llm.url}/v1/chat/completions`,
        ai_model: 'test-model',
        ai_api_key: 'sk-test',
      });
      assert.equal(saved.status, 200);
      assert.equal((await app.request('/api/bootstrap', { headers: asMember })).data.aiAvailable, true);

      const review = await app.request('/api/ai/review', { method: 'POST', headers: asMember, body: { text: 'てすと' } });
      assert.equal(review.status, 200);
      assert.equal(review.data.suggestion, '推敲した文章です');
      assert.equal(review.data.provider, 'openai');
      assert.equal(llm.requests.length, 1);
      assert.equal(llm.requests[0].path, '/v1/chat/completions');
      assert.equal(llm.requests[0].headers.authorization, 'Bearer sk-test');
      const sent = JSON.parse(llm.requests[0].body);
      assert.equal(sent.model, 'test-model');
      assert.deepEqual(
        sent.messages.map((m: { role: string }) => m.role),
        ['system', 'user']
      );
      assert.equal(sent.messages[1].content, 'てすと');

      assert.equal((await patchOrg({ ai_enabled: false })).status, 200);
      const off = await app.request('/api/ai/review', { method: 'POST', headers: asMember, body: { text: 'てすと' } });
      assert.equal(off.status, 403);
      assert.equal(off.data.error.code, 'AI_DISABLED');
      assert.equal((await app.request('/api/bootstrap', { headers: asAdmin })).data.aiAvailable, false);
      assert.equal(llm.requests.length, 1);
    } finally {
      await llm.close();
    }
  });

  it('lets only admins choose a tested Workers model while retaining the external model and deployment default', async () => {
    const runs: { model: string; input: Record<string, unknown> }[] = [];
    const AI = {
      run: async (model: string, input: Record<string, unknown>) => {
        runs.push({ model, input });
        return { choices: [{ message: { content: '修正案' } }] };
      },
    };
    const { app, patchOrg, asMember, asAdmin } = await orgApp({ AI, WORKERS_AI_MODEL: '@cf/example/custom' });
    const model = '@cf/google/gemma-4-26b-a4b-it';
    const get = async () => (await app.request('/api/org', { headers: asAdmin })).data;
    const ask = async () =>
      (await app.request('/api/ai/review', { method: 'POST', headers: asMember, body: { text: '校正' } })).data.suggestion;
    assert.equal((await get()).default_workers_ai_model, '@cf/example/custom');
    assert.equal((await patchOrg({ workers_ai_model: model }, asMember)).status, 403);
    assert.equal((await patchOrg({ workers_ai_model: '@cf/unlisted/model' })).status, 400);
    assert.equal((await patchOrg({ workers_ai_model: model, ai_model: 'other-provider' })).status, 200);
    assert.equal((await get()).org.workers_ai_model, model);
    assert.equal(await ask(), '修正案');
    assert.equal(runs[0].model, model);
    assert.deepEqual(runs[0].input.chat_template_kwargs, { enable_thinking: false });
    assert.equal((await patchOrg({ workers_ai_model: '' })).status, 200);
    assert.equal((await get()).org.ai_model, 'other-provider');
    assert.equal(await ask(), '修正案');
    assert.equal(runs[1].model, '@cf/example/custom');
    assert.equal(runs[1].input.chat_template_kwargs, undefined);
    assert.equal(runs[1].input.reasoning_effort, undefined);
    assert.equal((await patchOrg({ workers_ai_model: '@cf/openai/gpt-oss-20b' })).status, 200);
    assert.equal(await ask(), '修正案');
    assert.equal(runs[2].input.reasoning_effort, 'low');
    assert.equal(runs[2].input.chat_template_kwargs, undefined);
  });

  it('uses Workers AI for the cloudflare provider and never falls through to a stored external key', async () => {
    const withoutBinding = await orgApp();
    await withoutBinding.patchOrg({ ai_provider: 'cloudflare', ai_api_key: 'sk-stale', ai_api_url: 'http://127.0.0.1:9/never' });
    const unconfigured = await withoutBinding.app.request('/api/ai/review', {
      method: 'POST',
      headers: withoutBinding.asMember,
      body: { text: 'てすと' },
    });
    assert.equal(unconfigured.status, 503);
    assert.equal(unconfigured.data.error.code, 'AI_NOT_CONFIGURED');

    const runs: unknown[] = [];
    const AI = { run: async (model: string, input: unknown) => (runs.push({ model, input }), { response: 'Workers AI の回答' }) };
    const withBinding = await orgApp({ AI, WORKERS_AI_MODEL: '@cf/test/model' });
    assert.equal((await withBinding.app.request('/api/bootstrap', { headers: withBinding.asMember })).data.aiAvailable, true);
    const answered = await withBinding.app.request('/api/ai/review', {
      method: 'POST',
      headers: withBinding.asMember,
      body: { text: 'てすと' },
    });
    assert.equal(answered.data.suggestion, 'Workers AI の回答');
    assert.equal(answered.data.provider, 'cloudflare-workers-ai');
    assert.equal((runs[0] as { model: string }).model, '@cf/test/model');
  });
});

describe('space settings', () => {
  it('renames the space, sets the default theme, and records the change in the audit log', async () => {
    const { app, sqlite, asAdmin, asMember } = await orgApp();
    const patchSpace = (body: Record<string, unknown>, headers = asAdmin) => app.request('/api/space', { method: 'PATCH', headers, body });
    assert.equal((await patchSpace({ space_name: '別名' }, asMember)).status, 403);
    assert.equal((await patchSpace({ theme: 'sakura' })).status, 400);
    assert.equal((await patchSpace({ space_name: '   ' })).status, 400);

    assert.equal((await patchSpace({ space_name: 'Acme 開発', theme: 'navy' })).status, 200);
    const boot = await app.request('/api/bootstrap', { headers: asMember });
    assert.equal(boot.data.space.space_name, 'Acme 開発');
    assert.equal(boot.data.space.theme, 'navy');
    // The settings form sends every field; only the changed ones are logged, and an unchanged save logs nothing.
    assert.equal((await patchSpace({ space_name: 'Acme 開発', theme: 'navy', allow_signup: false })).status, 200);
    assert.equal((await patchSpace({ space_name: 'Acme 開発', theme: 'navy', allow_signup: false })).status, 200);
    const audit = sqlite.prepare("SELECT target, details_json FROM audit_logs WHERE action = 'スペース設定を更新' ORDER BY id").all() as {
      target: string;
      details_json: string;
    }[];
    assert.deepEqual(
      audit.map((a) => [a.target, JSON.parse(a.details_json).changed]),
      [
        ['Acme 開発', ['space_name', 'theme']],
        ['Acme 開発', ['allow_signup']],
      ]
    );
  });

  it('turns self-signup off and on', async () => {
    const { app, asAdmin } = await orgApp();
    const register = (email: string) =>
      app.request('/api/auth/register', { method: 'POST', body: { email, name: '新人', password: 'secret-pass' } });
    assert.equal((await app.request('/api/space', { method: 'PATCH', headers: asAdmin, body: { allow_signup: false } })).status, 200);
    assert.equal((await register('new1@tasklog.example')).status, 403);
    assert.equal((await app.request('/api/space', { method: 'PATCH', headers: asAdmin, body: { allow_signup: true } })).status, 200);
    assert.equal((await register('new2@tasklog.example')).status, 202);
  });

  it('uses the space GitHub token for a link a space administrator made without its own, and forgets it when cleared', async () => {
    const { app, sqlite, asAdmin } = await orgApp({ GITHUB_TOKEN: 'ghp_from_env' });
    const pack = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number };
    const repo = sqlite
      .prepare("INSERT INTO github_repos (project_id, owner, repo, space_credentials) VALUES (?, 'acme', 'app', 1)")
      .run(pack.id);
    const sentTokens: (string | null)[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!requestUrl(input).startsWith('https://api.github.com/')) return realFetch(input, init);
      sentTokens.push(requestHeaders(input, init).get('Authorization'));
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      const branches = () => app.request(`/api/projects/TASK/git/repos/${repo.lastInsertRowid}/branches`, { headers: asAdmin });
      const saved = await app.request('/api/space', { method: 'PATCH', headers: asAdmin, body: { github_default_token: 'ghp_space' } });
      assert.equal(saved.data.space.has_github_token, 1);
      assert.equal((await branches()).status, 200);
      await app.request('/api/space', { method: 'PATCH', headers: asAdmin, body: { github_default_token: '' } });
      await branches();
      const cleared = await app.request('/api/space', { method: 'PATCH', headers: asAdmin, body: { clear_github_default_token: true } });
      assert.equal(cleared.data.space.has_github_token, 0);
      await branches();
      assert.deepEqual(sentTokens, ['Bearer ghp_space', 'Bearer ghp_space', 'Bearer ghp_from_env']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('reports usage counted from the database, to admins only', async () => {
    const { app, sqlite, asAdmin, asMember } = await orgApp();
    assert.equal((await app.request('/api/space/usage', { headers: asMember })).status, 403);
    sqlite.prepare("UPDATE users SET status = 'pending' WHERE user_id = 'tanaka'").run();
    const pack = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number };
    sqlite
      .prepare(
        "INSERT INTO attachments (project_id, filename, size_bytes, r2_key, is_folder) VALUES (?, 'a.png', 1500, 'k1', 0), (?, 'b.pdf', 2500, 'k2', 0)"
      )
      .run(pack.id, pack.id);
    const count = (sql: string) => (sqlite.prepare(sql).get() as { c: number }).c;

    const usage = await app.request('/api/space/usage', { headers: asAdmin });
    assert.equal(usage.status, 200);
    assert.deepEqual(usage.data, {
      projects: count('SELECT COUNT(*) AS c FROM projects WHERE archived = 0'),
      issues: count('SELECT COUNT(*) AS c FROM issues'),
      comments: count('SELECT COUNT(*) AS c FROM issue_comments'),
      wikis: count('SELECT COUNT(*) AS c FROM wikis'),
      documents: count('SELECT COUNT(*) AS c FROM documents'),
      users: 3,
      files: 2,
      storageBytes: 4000,
      storageQuotaBytes: 10 * 1024 * 1024 * 1024,
    });
  });
});

describe('organization users', () => {
  it('deletes a user who created a project, keeps the project, and names the user in the audit log', async () => {
    const { app, sqlite, asAdmin, asMember } = await orgApp();
    const sato = userIdOf(sqlite, 'sato');
    sqlite.prepare("UPDATE projects SET created_by = ? WHERE project_key = 'WEB'").run(sato);
    assert.equal((await app.request(`/api/org/users/${sato}`, { method: 'DELETE', headers: asMember })).status, 403);

    const deleted = await app.request(`/api/org/users/${sato}`, { method: 'DELETE', headers: asAdmin });
    assert.deepEqual([deleted.status, deleted.data], [200, { ok: true }]);
    assert.deepEqual(sqlite.prepare('SELECT id FROM users WHERE id = ?').all(sato), []);
    assert.deepEqual(
      sqlite
        .prepare("SELECT created_by FROM projects WHERE project_key = 'WEB'")
        .all()
        .map((row) => ({ ...row })),
      [{ created_by: null }]
    );
    const audit = sqlite.prepare("SELECT action, target FROM audit_logs WHERE action = 'ユーザーを削除'").all();
    assert.deepEqual(
      audit.map((row) => ({ ...row })),
      [{ action: 'ユーザーを削除', target: 'sato@tasklog.example' }]
    );

    const gone = await app.request(`/api/org/users/${sato}`, { method: 'DELETE', headers: asAdmin });
    assert.deepEqual([gone.status, gone.data.error.code], [404, 'NOT_FOUND']);
    const self = await app.request(`/api/org/users/${userIdOf(sqlite, 'admin')}`, { method: 'DELETE', headers: asAdmin });
    assert.equal(self.status, 400);
  });
});

describe('teams', () => {
  it('creates a team, adds and removes members, and deletes it', async () => {
    const { app, sqlite, asAdmin, asMember } = await orgApp();
    const satoId = userIdOf(sqlite, 'sato');
    const suzukiId = userIdOf(sqlite, 'suzuki');
    const request = (path: string, method: string, body?: unknown) => app.request(path, { method, headers: asAdmin, body });
    const membersOf = async (teamId: number) =>
      (await app.request('/api/teams', { headers: asMember })).data.teams
        .find((t: { id: number }) => t.id === teamId)
        .members.map((m: { id: number }) => m.id);

    // More ids than D1 binds in one statement; unknown ones are dropped.
    const unknownIds = Array.from({ length: 150 }, (_, i) => 100000 + i);
    const created = await request('/api/teams', 'POST', { name: '開発チーム', member_ids: [satoId, ...unknownIds] });
    assert.equal(created.status, 201);
    const teamId: number = created.data.team.id;
    assert.deepEqual(await membersOf(teamId), [satoId]);
    assert.equal((await request('/api/teams', 'POST', { name: '開発チーム' })).status, 409);
    assert.equal((await app.request('/api/teams', { method: 'POST', headers: asMember, body: { name: '別チーム' } })).status, 403);

    assert.equal((await request(`/api/teams/${teamId}/members`, 'POST', { user_id: suzukiId })).status, 201);
    const byId = (a: number, b: number) => a - b;
    assert.deepEqual((await membersOf(teamId)).sort(byId), [satoId, suzukiId].sort(byId));
    assert.equal((await request(`/api/teams/${teamId}/members`, 'POST', { user_id: 99999 })).status, 400);
    assert.equal((await request('/api/teams/99999/members', 'POST', { user_id: suzukiId })).status, 404);

    assert.equal((await request(`/api/teams/${teamId}/members/${satoId}`, 'DELETE')).status, 200);
    assert.deepEqual(await membersOf(teamId), [suzukiId]);
    assert.equal((await request(`/api/teams/${teamId}/members/${satoId}`, 'DELETE')).status, 404);

    assert.equal((await request(`/api/teams/${teamId}`, 'DELETE')).status, 200);
    assert.equal((await request(`/api/teams/${teamId}`, 'DELETE')).status, 404);
  });
});
