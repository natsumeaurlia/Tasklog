import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import { createSession } from '../../server/auth.ts';
import { retryEvents } from '../../server/connector/events.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp, loadApiRoutes } from '../helpers/route-app.ts';

const origin = 'https://tasklog.example';
const mcp = '/api/connector/mcp';
const resource = origin + mcp;
const grants = '/api/connector/grants';
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const jsonrpc = '2.0';
const endpoint = 'https://events.example';
const callback = endpoint + '/receive';
const secret = () => 'whsec_' + randomBytes(32).toString('base64');

async function setup(handle = 'admin', redirect_uri = redirect) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const env = { DB, APP_URL: origin, MCP_CONNECTOR_SECRET: randomBytes(32).toString('hex'), MCP_EVENT_ORIGINS: endpoint } as unknown as Env;
  const app = createRouteApp(env, await loadApiRoutes(), { origin });
  const userId = Number(sqlite.prepare('SELECT id FROM users WHERE user_id=?').get(handle)!.id);
  const headers = { Cookie: 'tasklog_session=' + (await createSession(DB, userId)).token };
  const post = (path: string, body: unknown, auth: Record<string, string> = {}) =>
    app.request(path, { method: 'POST', headers: auth, body });
  const register = await post('/api/connector/register', { redirect_uris: [redirect_uri], token_endpoint_auth_method: 'none' });
  assert.equal(register.status, 201);
  const client_id: string = register.data.client_id;
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    client_id,
    redirect_uri,
    resource,
    response_type: 'code',
    state: 'return-to-chat',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  const consent = grants + '?' + query;
  const exchange = (values: Record<string, string>) =>
    post('/api/connector/token', new URLSearchParams({ client_id, resource, ...values }));
  const redeem = (code: string, code_verifier = verifier) =>
    exchange({ grant_type: 'authorization_code', code, code_verifier, redirect_uri });
  const refresh = (refresh_token: string) => exchange({ grant_type: 'refresh_token', refresh_token });
  const approve = async (write = true, events = true) => {
    const result = await post(consent, { action: 'allow', userId, projects: [1], write, events }, headers);
    assert.equal(result.status, 200);
    const location = new URL(result.data.redirect);
    assert.equal(location.searchParams.get('state'), 'return-to-chat');
    assert.equal(location.searchParams.get('iss'), origin);
    return location.searchParams.get('code')!;
  };
  const rpc = (token: string, method: string, params: object = {}) =>
    post(mcp, { jsonrpc, id: 1, method, params }, { Authorization: 'Bearer ' + token });
  async function connect(write = true, events = true) {
    const token = await redeem(await approve(write, events));
    assert.equal(token.status, 200);
    const call = (method: string, params: object = {}) => rpc(token.data.access_token, method, params);
    const tool = async (name: string, args: object = {}) => {
      const { data } = await call('tools/call', { name, arguments: args });
      assert.ok(data.result && !data.result.isError, JSON.stringify(data));
      return JSON.parse(data.result.content[0].text);
    };
    return { call, tool, token: token.data.access_token as string };
  }
  return { app, env, post, headers, userId, sqlite, consent, approve, redeem, refresh, rpc, connect };
}

describe('Tasklog AI connections', () => {
  it('discovers the server, limits clients and requires explicit browser consent and a matching PKCE exchange', async () => {
    const h = await setup();
    const init = await h.post(mcp, { jsonrpc, id: 1, method: 'initialize' }, h.headers);
    assert.equal(init.status, 401);
    assert.match(init.headers.get('WWW-Authenticate')!, /oauth-protected-resource\/api\/connector\/mcp/);
    assert.equal((await h.app.request('/.well-known/oauth-protected-resource' + mcp)).data.resource, resource);
    assert.equal((await h.app.request('/.well-known/oauth-authorization-server')).data.authorization_endpoint, origin + '/connect');
    assert.equal((await h.post('/api/connector/register', { redirect_uris: ['https://unrelated.example/callback'] })).status, 400);
    assert.equal((await h.app.request(h.consent, { headers: { 'X-API-Key': seededApiKey(h.sqlite, 'admin') } })).status, 403);
    const denied = await h.post(h.consent, { action: 'deny', userId: h.userId }, h.headers);
    assert.equal(new URL(denied.data.redirect).searchParams.get('error'), 'access_denied');
    assert.equal((await h.post(h.consent, { action: 'allow', userId: h.userId, projects: [] }, h.headers)).status, 400);
    const code = await h.approve();
    assert.equal((await h.redeem(code, 'x'.repeat(43))).status, 400);
    const token = await h.redeem(code);
    assert.equal(token.status, 200);
    assert.equal((await h.redeem(code)).status, 400);
    const next = await h.refresh(token.data.refresh_token);
    assert.equal(next.status, 200);
    assert.equal((await h.refresh(token.data.refresh_token)).status, 400);
    assert.equal((await h.rpc(token.data.access_token, 'tools/list')).status, 401);
    assert.equal((await h.rpc(next.data.access_token, 'tools/list')).status, 200);
    assert.equal((await h.app.request('/api/projects', { headers: { Authorization: 'Bearer ' + next.data.access_token } })).status, 401);
    assert.equal((await h.app.request(grants + '/1', { method: 'DELETE', headers: h.headers })).status, 200);
    assert.equal((await h.rpc(next.data.access_token, 'tools/list')).status, 401);
    assert.equal((await h.refresh(next.data.refresh_token)).status, 400);
  });

  it('does not grant unrequested offline access, write tools or subscriptions', async () => {
    const h = await setup();
    const result = await h.post(
      h.consent + '&scope=tasks%3Aread',
      { action: 'allow', userId: h.userId, projects: [1], write: true, events: true },
      h.headers
    );
    const token = await h.redeem(new URL(result.data.redirect).searchParams.get('code')!);
    assert.equal(token.data.scope, 'tasks:read');
    assert.equal(token.data.refresh_token, undefined);
    assert.equal(h.sqlite.prepare('SELECT refresh_hash FROM mcp_grants').get()!.refresh_hash, null);
    assert.equal((await h.rpc(token.data.access_token, 'events/list')).data.error.code, -32601);
    assert.equal((await h.rpc(token.data.access_token, 'tools/list')).data.result.tools.length, 4);
  });

  it('limits even an admin to selected projects and read-only tools, and applies edits immediately', async () => {
    const h = await setup('admin', 'https://claude.ai/api/mcp/auth_callback');
    const { tool, call } = await h.connect(false, false);
    assert.deepEqual((await call('initialize')).data.result.capabilities, { tools: { listChanged: false } });
    assert.equal((await call('events/list')).data.error.code, -32601);
    assert.deepEqual(
      (await call('tools/list')).data.result.tools.map((t: { name: string }) => t.name),
      ['list_projects', 'get_project', 'list_issues', 'get_issue']
    );
    assert.equal(
      (await call('tools/call', { name: 'create_issue', arguments: { project: 'TASK', summary: 'No' } })).data.error.code,
      -32602
    );
    assert.deepEqual(
      (await tool('list_projects')).projects.map((p: { project_key: string }) => p.project_key),
      ['TASK']
    );
    const other = await h.post('/api/projects/WEB/issues', { summary: 'Other board' }, h.headers);
    const key = other.data.issue.issue_key;
    for (const [name, args] of [
      ['list_issues', { project: 'WEB' }],
      ['get_issue', { issue: key }],
      ['get_issue', { issue: String(other.data.issue.id) }],
    ]) {
      assert.equal((await call('tools/call', { name, arguments: args })).data.result.isError, true);
    }
    const updated = await h.app.request(grants + '/1', { method: 'PATCH', headers: h.headers, body: { userId: h.userId, projects: [2] } });
    assert.equal(updated.status, 200);
    assert.equal((await tool('get_issue', { issue: key })).issue.summary, 'Other board');
    assert.equal((await call('tools/call', { name: 'get_issue', arguments: { issue: 'TASK-1' } })).data.result.isError, true);
  });

  it('creates, searches, updates and comments on the same tasks as the browser without exporting private notes', async () => {
    const h = await setup();
    const { tool, call } = await h.connect();
    const tools = (await call('tools/list')).data.result.tools;
    assert.equal(tools.length, 7);
    for (const entry of tools) {
      const write = ['create_issue', 'update_issue', 'add_comment'].includes(entry.name);
      const schemes = [{ type: 'oauth2', scopes: write ? ['tasks:read', 'tasks:write'] : ['tasks:read'] }];
      assert.deepEqual(entry.securitySchemes, schemes);
      assert.deepEqual(entry._meta.securitySchemes, schemes);
    }
    const { issue } = await tool('create_issue', { project: 'TASK', summary: '見積もりを確認', due_date: '2027-01-10', assignee: 'me' });
    const key = issue.issue_key;
    assert.equal(issue.url, origin + '/view/' + key);
    const list = await tool('list_issues', {
      project: 'TASK',
      status: 'not_closed',
      assignee: 'me',
      due_to: '2027-01-11',
      keyword: '見積もり',
    });
    assert.ok(list.issues.some((i: { issue_key: string }) => i.issue_key === key));
    const update = { issue: key, status: '処理中', expected_updated_at: issue.updated_at };
    await tool('update_issue', update);
    assert.equal((await call('tools/call', { name: 'update_issue', arguments: update })).data.result.isError, true);
    await tool('add_comment', { issue: key, body: '確認中です' });
    const rest = await h.app.request('/api/issues/' + key, { headers: h.headers });
    assert.equal(rest.data.issue.status_name, '処理中');
    assert.equal(rest.data.comments.at(-1).content, '確認中です');
    assert.equal(
      (await h.post('/api/issues/' + key + '/comments', { content: 'Internal only', is_internal: true }, h.headers)).status,
      200
    );
    const read = await tool('get_issue', { issue: key });
    assert.equal(read.comments.length, 1);
    assert.equal(read.comments[0].content, '確認中です');
    assert.equal((await tool('list_issues', { project: 'TASK', keyword: 'Internal only' })).issues.length, 0);
    assert.equal((await tool('list_issues', { project: 'TASK', keyword: '確認中です' })).issues[0].issue_key, key);
    await tool('update_issue', { issue: String(rest.data.issue.id), status: '完了', expected_updated_at: read.issue.updated_at });
    assert.equal((await tool('get_issue', { issue: key })).issue.status_name, '完了');
    assert.equal((await call('tools/call', { name: 'delete_issue', arguments: { issue: key } })).data.error.code, -32602);
    assert.equal(
      (await call('tools/call', { name: 'create_issue', arguments: { project: 'WEB', summary: 'not shared' } })).data.result.isError,
      true
    );
  });

  it('lets a subscribed assistant read a task created by a human and return a public comment to the board', async () => {
    const h = await setup('sato');
    const { call, tool } = await h.connect();
    const incoming: { name: string; data: { issue_key: string; url: string } }[] = [];
    const original = globalThis.fetch;
    const delivery = { mode: 'webhook', url: callback, secret: secret() };
    const lookup = () => h.app.request(grants, { headers: h.headers });
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input !== callback || typeof init?.body !== 'string') throw Error('Unexpected delivery');
      const event = JSON.parse(init.body);
      if (event.type === 'verification') return Response.json({ challenge: event.challenge });
      incoming.push(event);
      return new Response(null, { status: 202 });
    }, original);
    try {
      assert.deepEqual((await lookup()).data.grants[0].watches, []);
      const admin = Number(h.sqlite.prepare("SELECT id FROM users WHERE user_id='admin'").get()!.id);
      const human = { Cookie: 'tasklog_session=' + (await createSession(h.env.DB, admin)).token };
      assert.deepEqual((await h.app.request(grants, { headers: human })).data.grants, []);
      const before = await h.post('/api/projects/TASK/issues', { summary: '購読許可のみ' }, human);
      assert.ok(before.data.issue.issue_key);
      assert.equal(incoming.length, 0);
      for (const name of ['issue.created', 'issue.commented']) {
        const response = await call('events/subscribe', { name, arguments: { project: 'TASK' }, delivery });
        assert.ok(response.data.result.id);
      }
      const { data } = await lookup();
      assert.deepEqual(data.grants[0].watches.map((w: { name: string }) => w.name).sort(), ['issue.commented', 'issue.created']);
      assert.ok(!JSON.stringify(data).includes(callback));
      assert.ok(!JSON.stringify(data).includes(delivery.secret));
      const issue = await h.post(
        '/api/projects/TASK/issues',
        { summary: '見積書を確認', description: '依頼元と納期を確認してください' },
        human
      );
      assert.equal(incoming.length, 1);
      const [event] = incoming;
      assert.equal(event.name, 'issue.created');
      assert.equal(event.data.issue_key, issue.data.issue.issue_key);
      assert.ok(!('description' in event.data));
      const { issue: task } = await tool('get_issue', { issue: event.data.issue_key });
      assert.equal(task.description, '依頼元と納期を確認してください');
      assert.equal(task.url, event.data.url);
      await tool('add_comment', { issue: task.issue_key, body: '納期はいつですか？' });
      const board = await h.app.request('/api/issues/' + task.issue_key, { headers: human });
      assert.equal(board.data.comments.at(-1).content, '納期はいつですか？');
      assert.equal(incoming.length, 1);
      assert.equal((await h.app.request(grants + '/1', { method: 'DELETE', headers: h.headers })).status, 200);
      await h.post('/api/projects/TASK/issues', { summary: '解除後' }, human);
      assert.equal(incoming.length, 1);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('verifies and signs webhooks, filters projects, retries with the same event ID, and stops after permission changes', async () => {
    const h = await setup('sato');
    const { tool, call } = await h.connect();
    assert.deepEqual((await call('initialize', { protocolVersion: '2025-03-26' })).data.result.capabilities.events, {});
    const events = (await call('events/list')).data.result.events;
    assert.deepEqual(
      events.map((e: { name: string }) => e.name),
      ['issue.created', 'issue.updated', 'issue.commented']
    );
    const signingKey = secret();
    const rotated = secret();
    const params = {
      name: 'issue.created',
      arguments: { project: 'TASK' },
      delivery: { mode: 'webhook', url: callback, secret: signingKey },
    };
    const received: { id: string; body: string; signature: string; expected: string; subscription: string }[] = [];
    const original = globalThis.fetch;
    let verified = false;
    let responseStatus = 503;
    const subscribe = (args: object = params) => call('events/subscribe', args);
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (input !== callback || init?.redirect !== 'error') throw Error('Unexpected destination');
      const headers = new Headers(init.headers);
      const id = headers.get('webhook-id')!;
      if (typeof init.body !== 'string') throw Error('Unexpected body');
      const body = init.body;
      const signatureFor = (key: string) =>
        'v1,' +
        createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
          .update(id + '.' + headers.get('webhook-timestamp') + '.' + body)
          .digest('base64');
      received.push({
        id,
        body,
        signature: headers.get('webhook-signature')!,
        expected: JSON.parse(body).name === 'issue.updated' ? [rotated, signingKey].map(signatureFor).join(' ') : signatureFor(signingKey),
        subscription: headers.get('X-MCP-Subscription-Id')!,
      });
      if (JSON.parse(body).type === 'verification') return Response.json({ challenge: verified ? JSON.parse(body).challenge : 'wrong' });
      return new Response(null, { status: responseStatus });
    }, original);
    try {
      assert.equal((await subscribe({ ...params, arguments: { project: 'WEB' } })).data.error.code, -32602);
      assert.equal(
        (await subscribe({ ...params, delivery: { ...params.delivery, url: 'https://example.org/not-allowed' } })).data.error.code,
        -32602
      );
      assert.equal((await subscribe({ ...params, delivery: { ...params.delivery, secret: 'short' } })).data.error.code, -32602);
      assert.equal(received.length, 0);
      assert.equal((await subscribe()).data.error.code, -32015);
      verified = true;
      const sub = (await subscribe()).data.result;
      assert.ok(sub.id);
      assert.equal((await subscribe()).data.result.id, sub.id);
      assert.equal(received.length, 2);
      const stored = h.sqlite.prepare('SELECT * FROM mcp_subscriptions').all();
      assert.equal(stored.length, 1);
      assert.ok(!JSON.stringify(stored).includes(signingKey));
      assert.ok(!JSON.stringify(stored).includes(callback));
      await h.post('/api/projects/WEB/issues', { summary: 'Out of scope' }, h.headers);
      assert.equal(received.length, 2);
      const { issue } = await tool('create_issue', { project: 'TASK', summary: '通知テスト' });
      assert.equal(received.length, 3);
      const sent = received[2];
      assert.equal(sent.subscription, sub.id);
      assert.equal(JSON.parse(sent.body).data.issue_key, issue.issue_key);
      assert.equal(JSON.parse(sent.body).eventId, sent.id);
      assert.equal(JSON.parse(sent.body).data.url, issue.url);
      assert.ok(Number(h.sqlite.prepare('SELECT due_at FROM mcp_deliveries').get()!.due_at) > Date.now() + 240_000);
      responseStatus = 204;
      h.sqlite.exec('UPDATE mcp_deliveries SET due_at=0');
      await retryEvents(h.env);
      assert.equal(received[3].id, sent.id);
      assert.equal(received[3].body, sent.body);
      for (const r of received) assert.equal(r.signature, r.expected);
      const updates = { ...params, name: 'issue.updated' };
      const expires = Date.now() + 60_000;
      const short = (await subscribe({ ...updates, ttlMs: 60_000 })).data.result;
      assert.ok(Math.abs(Date.parse(short.refreshBefore) - expires) < 3000);
      const renewed = (await subscribe({ ...updates, delivery: { ...updates.delivery, secret: rotated } })).data.result;
      assert.equal(short.id, renewed.id);
      assert.ok(Date.parse(renewed.refreshBefore) > expires);
      const issuePath = '/api/issues/' + issue.issue_key;
      assert.equal((await h.app.request(issuePath, { method: 'PATCH', headers: h.headers, body: { due_date: '2027-01-20' } })).status, 200);
      // A refresh reuses the verified callback and signs with both keys during the rotation window.
      assert.equal(received[4].signature, received[4].expected);
      assert.equal(JSON.parse(received.at(-1)!.body).name, 'issue.updated');
      assert.ok(JSON.parse(received.at(-1)!.body).data.changed.includes('due_date'));
      await tool('update_issue', {
        issue: issue.issue_key,
        due_date: '2027-01-22',
        expected_updated_at: (await tool('get_issue', { issue: issue.issue_key })).issue.updated_at,
      });
      assert.equal(received.length, 5);
      h.sqlite.prepare('UPDATE mcp_subscriptions SET expires_at=0 WHERE id=?').run(renewed.id);
      await h.app.request(issuePath, { method: 'PATCH', headers: h.headers, body: { due_date: '2027-01-23' } });
      assert.equal(received.length, 5);
      const comments = { ...params, name: 'issue.commented' };
      await subscribe(comments);
      const watchList = async () => (await h.app.request(grants, { headers: h.headers })).data.grants[0].watches;
      assert.equal((await watchList()).length, 2);
      const path = '/api/issues/' + issue.issue_key + '/comments';
      await h.post(path, { content: '質問です' }, h.headers);
      assert.equal(JSON.parse(received.at(-1)!.body).name, 'issue.commented');
      await tool('add_comment', { issue: issue.issue_key, body: '返信です' });
      await h.post(path, { content: 'Internal', is_internal: true }, h.headers);
      assert.equal(received.length, 6);
      assert.deepEqual((await call('events/unsubscribe', comments)).data.result, {});
      assert.deepEqual(await watchList(), [{ project_id: 1, name: 'issue.created' }]);
      await h.post(path, { content: '停止後' }, h.headers);
      assert.equal(received.length, 6);
      responseStatus = 410;
      await h.post('/api/projects/TASK/issues', { summary: 'Gone' }, h.headers);
      assert.equal(received.length, 7);
      assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS n FROM mcp_deliveries').get()!.n, 0);
      h.sqlite.prepare('DELETE FROM project_members WHERE user_id=? AND project_id=1').run(h.userId);
      assert.deepEqual((await tool('list_projects')).projects, []);
      assert.deepEqual(await watchList(), []);
      await h.post('/api/projects/TASK/issues', { summary: '参加解除後' }, { 'X-API-Key': seededApiKey(h.sqlite, 'admin') });
      assert.equal(received.length, 7);
      assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS n FROM mcp_deliveries').get()!.n, 0);
      const edit = await h.app.request(grants + '/1', { method: 'PATCH', headers: h.headers, body: { userId: h.userId, projects: [2] } });
      assert.equal(edit.status, 200);
      assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS n FROM mcp_subscriptions').get()!.n, 0);
    } finally {
      globalThis.fetch = original;
    }
  });
});
