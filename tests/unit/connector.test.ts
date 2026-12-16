import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createEmailTestHarness } from 'void/email/testing';
import { EMOJI } from '../../spec/comment-reactions.ts';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import { createSession } from '../../server/auth.ts';
import { retryEvents } from '../../server/connector/events.ts';
import { flushStorageDeletes } from '../../server/files.ts';
import { handleInboundEmail } from '../../server/inbound-email.ts';
import type { Env } from '../../server/types.ts';
import { createBackgroundContext, createMemoryBucket, createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp, loadApiRoutes } from '../helpers/route-app.ts';

const origin = 'https://tasklog.example';
const mcp = '/api/connector/mcp';
const resource = origin + mcp;
const grants = '/api/connector/grants';
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const jsonrpc = '2.0';
const endpoint = 'https://events.example';
const callback = endpoint + '/receive';
const fullAccess = { content: true, contentWrite: true, delete: true };
const secret = () => 'whsec_' + randomBytes(32).toString('base64');

async function setup(handle = 'admin', redirect_uri = redirect) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const env = {
    DB,
    STORAGE: createMemoryBucket(),
    APP_URL: origin,
    MCP_CONNECTOR_SECRET: randomBytes(32).toString('hex'),
    MCP_EVENT_ORIGINS: endpoint,
  } as unknown as Env;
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
  const approve = async (write = true, events = true, options: object = {}) => {
    const result = await post(consent, { action: 'allow', userId, projects: [1], write, events, ...options }, headers);
    assert.equal(result.status, 200);
    const location = new URL(result.data.redirect);
    assert.equal(location.searchParams.get('state'), 'return-to-chat');
    assert.equal(location.searchParams.get('iss'), origin);
    return location.searchParams.get('code')!;
  };
  const rpc = (token: string, method: string, params: object = {}) =>
    post(mcp, { jsonrpc, id: 1, method, params }, { Authorization: 'Bearer ' + token });
  async function connect(write = true, events = true, options: object = {}) {
    const token = await redeem(await approve(write, events, options));
    assert.equal(token.status, 200);
    const call = (method: string, params: object = {}) => rpc(token.data.access_token, method, params);
    const tool = async (name: string, args: object = {}) => {
      const { data } = await call('tools/call', { name, arguments: args });
      assert.ok(data.result && !data.result.isError, JSON.stringify(data));
      return JSON.parse(data.result.content[0].text);
    };
    const rejected = async (name: string, args: object) => {
      const { data } = await call('tools/call', { name, arguments: args });
      assert.equal(data.result?.isError, true, JSON.stringify(data));
    };
    return { call, tool, rejected, token: token.data.access_token as string };
  }
  return { app, env, post, headers, userId, sqlite, consent, approve, redeem, refresh, rpc, connect };
}

// Commit a concurrent change after the route's lookup, before the write reaches SQLite.
function beforeWrite(db: D1Database, pattern: RegExp, change: () => void) {
  const prepare = db.prepare.bind(db);
  db.prepare = (query) => {
    if (pattern.test(query)) {
      db.prepare = prepare;
      change();
    }
    return prepare(query);
  };
}

describe('Tasklog AI connections', () => {
  it('requires separate diagram consent and checks every diagram against current project access', async () => {
    const h = await setup();
    const names = async (client: Awaited<ReturnType<typeof h.connect>>) =>
      (await client.call('tools/list')).data.result.tools.map((tool: { name: string }) => tool.name) as string[];
    const both = { diagrams: true, diagramsWrite: true };
    Object.assign(h.env, { DIAGRAMS_MODE: 'off' });
    const disabled = await h.connect(true, true, both);
    assert.ok(!(await names(disabled)).includes('list_diagrams'));
    Object.assign(h.env, { DIAGRAMS_MODE: undefined });
    assert.ok(!(await names(disabled)).includes('list_diagrams'));
    const existing = await h.connect(true, true, fullAccess);
    assert.ok(!(await names(existing)).includes('list_diagrams'));
    const writeOnly = await h.connect(false, false, { diagramsWrite: true });
    assert.ok(!(await names(writeOnly)).includes('create_diagram'));
    const reader = await h.connect(false, false, { diagrams: true });
    const readerTools = await names(reader);
    assert.ok(readerTools.includes('list_diagrams'));
    assert.ok(!readerTools.includes('update_diagram') && !readerTools.includes('create_diagram'));
    const client = await h.connect(false, false, both);
    const definition = (await client.call('tools/list')).data.result.tools.find((t: { name: string }) => t.name === 'create_diagram');
    assert.deepEqual(definition.inputSchema.required.sort(), ['project_id', 'title']);
    assert.ok(!('personal' in definition.inputSchema.properties) && !('space_id' in definition.inputSchema.properties));
    const catalog = await reader.tool('list_diagram_templates', { premium: true, limit: 4 });
    assert.equal(catalog.total, 27);
    assert.equal(catalog.next_offset, 4);
    const template = await reader.tool('get_diagram_template', { template: 'okr' });
    assert.equal(template.id, 'okr');
    const args = {
      project_id: 1,
      title: '次の四半期',
      template_id: 'okr',
      values: { [template.fields[0].key]: '初回体験の改善' },
      request_id: crypto.randomUUID(),
    };
    await client.rejected('create_diagram', { ...args, project_id: 2 });
    await client.rejected('create_diagram', { ...args, personal: true });
    await client.rejected('list_diagrams', {});
    await client.rejected('list_diagrams', { project_id: 2 });
    const saved = await client.tool('create_diagram', args);
    const diagram = saved.diagram.id as string;
    assert.equal(saved.diagram.project_id, 1);
    assert.equal((await client.tool('create_diagram', args)).diagram.id, diagram);
    await client.rejected('create_diagram', { ...args, title: '別の作成依頼' });
    assert.equal((await reader.tool('list_diagrams', { project_id: 1 })).items[0].id, diagram);
    const current = await reader.tool('get_diagram_content', { diagram });
    assert.equal(current.head, 1);
    assert.equal(current.pages.length, 1);
    const target = current.items.find((e: { text?: string }) => e.text === '初回体験の改善');
    assert.ok(target);
    const update = {
      diagram,
      base_rev: current.head,
      epoch: current.epoch,
      expected_updated_at: current.updated_at,
      changes: { [target.id]: '初回設定の短縮' },
      append_template: 'kpt',
      request_id: crypto.randomUUID(),
    };
    assert.equal((await client.tool('update_diagram', update)).rev, 2);
    assert.equal((await client.tool('update_diagram', update)).rev, 2);
    await client.rejected('update_diagram', { ...update, request_id: crypto.randomUUID() });
    const result = await reader.tool('get_diagram_content', { diagram });
    assert.equal(result.pages.length, 2);
    assert.equal(result.items.find((e: { id: string }) => e.id === target.id).text, '初回設定の短縮');
    assert.equal((await reader.tool('diagram_revisions', { diagram })).items.length, 2);
    assert.equal((await reader.tool('get_diagram', { diagram })).diagram.id, diagram);
    for (const dest of [{ personal: true }, { project_id: 2 }]) {
      const local = await h.post(
        '/api/diagrams/compose',
        { ...dest, title: '共有していない図', template_id: 'kpt' },
        { ...h.headers, 'Idempotency-Key': crypto.randomUUID() }
      );
      assert.equal(local.status, 201);
      const hidden = local.data.diagram.id;
      for (const op of ['get_diagram', 'get_diagram_content', 'diagram_revisions']) await client.rejected(op, { diagram: hidden });
      await client.rejected('update_diagram', {
        ...update,
        diagram: hidden,
        request_id: crypto.randomUUID(),
        expected_updated_at: local.data.diagram.updated_at,
      });
    }
    assert.equal((await reader.tool('list_diagrams', { project_id: 1 })).items.length, 1);
    Object.assign(h.env, { DIAGRAMS_MODE: 'off' });
    assert.ok(!(await names(client)).includes('get_diagram_content'));
  });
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
    assert.equal((await h.app.request(h.consent + '&state=second', { headers: h.headers })).status, 400);
    const repeated = new URLSearchParams([
      ['grant_type', 'authorization_code'],
      ['grant_type', 'refresh_token'],
    ]);
    assert.equal((await h.post('/api/connector/token', repeated)).data.error, 'invalid_request');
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

  it('cancels the issue edit and handoff if sharing is withdrawn before the write', async () => {
    const h = await setup();
    const { tool, rejected } = await h.connect();
    const { issue } = await tool('create_issue', { project: 'TASK', summary: '原稿', ball_holder: 'me' });
    beforeWrite(h.env.DB, /^update "issues"/i, () => h.sqlite.exec("UPDATE mcp_grants SET project_ids='[2]'"));
    await rejected('update_issue', {
      issue: issue.issue_key,
      summary: '変更',
      assignees: ['sato'],
      ball_holder: 'sato',
      expected_updated_at: issue.updated_at,
    });
    const read = await h.app.request('/api/issues/' + issue.issue_key, { headers: h.headers });
    assert.equal(read.data.issue.summary, '原稿');
    assert.equal(read.data.issue.ball_holder_id, h.userId);
  });

  it('does not delete a document after a rename or a sharing change', async () => {
    const h = await setup();
    const { tool, rejected } = await h.connect(true, true, fullAccess);
    const project = 'TASK';
    const { document } = await tool('create_document', { project, title: '原稿' });
    beforeWrite(h.env.DB, /^delete from "documents"/i, () =>
      h.sqlite.prepare("UPDATE documents SET title='改訂版' WHERE id=?").run(document.id)
    );
    await rejected('delete_document', { project, document: document.id, confirm: '原稿' });
    assert.equal((await tool('get_document', { project, document: document.id })).document.title, '改訂版');
    beforeWrite(h.env.DB, /^delete from "documents"/i, () => h.sqlite.exec("UPDATE mcp_grants SET project_ids='[2]'"));
    await rejected('delete_document', { project, document: document.id, confirm: '改訂版' });
    assert.ok(h.sqlite.prepare('SELECT 1 FROM documents WHERE id=?').get(document.id));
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

  it('leaves event delivery off until an operator explicitly enables destinations', async () => {
    const h = await setup();
    Reflect.deleteProperty(h.env, 'MCP_EVENT_ORIGINS');
    const info = await h.app.request('/.well-known/oauth-authorization-server');
    assert.ok(!info.data.scopes_supported.includes('events:subscribe'));
    const unauthenticated = await h.post(mcp, { jsonrpc, id: 1, method: 'initialize' });
    assert.ok(!unauthenticated.headers.get('www-authenticate')?.includes('events:subscribe'));
    Object.assign(h.env, { MCP_EVENT_ORIGINS: ' , http://events.example' });
    const { call, tool } = await h.connect();
    assert.equal((await call('events/list')).data.error.code, -32601);
    assert.equal((await tool('list_projects')).projects[0].project_key, 'TASK');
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
    assert.equal(tools.length, 8);
    for (const entry of tools) {
      const write = ['create_issue', 'update_issue', 'add_comment', 'update_comment'].includes(entry.name);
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

  it('passes the ball independently of the assignees, leaves a handoff, and edits only public comments', async () => {
    const h = await setup();
    const { tool, rejected } = await h.connect(true, false, { delete: true });
    const { issue } = await tool('create_issue', { project: 'TASK', summary: '原稿', assignees: ['me', 'sato'], ball_holder: 'me' });
    const key = issue.issue_key;
    assert.equal(issue.ball_holder_id, h.userId);
    assert.equal(issue.assignees.length, 2);
    const next = await tool('update_issue', {
      issue: key,
      expected_updated_at: issue.updated_at,
      reviewers: ['sato'],
      ball_holder: 'sato',
      comment: '校正をお願いします',
    });
    const read = await tool('get_issue', { issue: key });
    assert.equal(read.issue.ball_holder_id, read.issue.reviewers[0].id);
    assert.equal(read.issue.assignee_id, h.userId);
    assert.equal(read.comments[0].content, '校正をお願いします');
    const response = await h.post(`/api/issues/${key}/comments/${next.commentId}/reaction`, { emoji: EMOJI.checking }, h.headers);
    assert.equal(response.status, 200);
    const [reaction] = (await tool('get_issue', { issue: key })).comments[0].reactions;
    assert.deepEqual([reaction.emoji, reaction.label], [EMOJI.checking, '確認中']);
    const { issues } = await tool('list_issues', { project: 'TASK', ball_holder: 'sato', reviewer: 'sato', keyword: '原稿' });
    assert.equal(issues.find((i: { issue_key: string }) => i.issue_key === key).ball_holder_name, read.issue.ball_holder_name);
    const cleared = await tool('update_issue', {
      issue: key,
      expected_updated_at: next.issue.updated_at,
      assignee: 'sato',
      reviewers: [],
      ball_holder: 'unassigned',
    });
    assert.equal(cleared.issue.ball_holder_id, null);
    assert.equal(cleared.issue.assignee_id, read.issue.ball_holder_id);
    assert.deepEqual(cleared.issue.reviewers, []);
    const target = { issue: key, comment: next.commentId };
    await tool('update_comment', { ...target, body: '確認いただけますか' });
    assert.equal((await tool('get_issue', { issue: key })).comments[0].content, '確認いただけますか');
    const internal = await h.post('/api/issues/' + key + '/comments', { content: '社内メモ', is_internal: true }, h.headers);
    const id = internal.data.commentId;
    assert.ok(id);
    await rejected('update_comment', { issue: key, comment: id, body: '非公開' });
    await rejected('delete_comment', { issue: key, comment: id, confirm: key + '#' + id });
    await rejected('delete_comment', { ...target, confirm: 'different' });
    await tool('delete_comment', { ...target, confirm: key + '#' + next.commentId });
    assert.deepEqual((await tool('get_issue', { issue: key })).comments, []);
    await rejected('delete_issue', { issue: key });
    await rejected('delete_issue', { issue: key, confirm: 'TASK-0' });
    assert.equal((await tool('get_issue', { issue: key })).issue.issue_key, key);
    await tool('delete_issue', { issue: key, confirm: key });
    await rejected('get_issue', { issue: key });
  });

  it('requires an unambiguous user before changing a handoff or posting its comment', async () => {
    const h = await setup();
    h.sqlite.exec("UPDATE users SET name='同姓同名' WHERE user_id IN ('sato','suzuki')");
    const { tool, rejected } = await h.connect();
    const { issue } = await tool('create_issue', { project: 'TASK', summary: '校正', ball_holder: 'me' });
    const edit = { issue: issue.issue_key, expected_updated_at: issue.updated_at, comment: 'お願いします' };
    for (const field of ['ball_holder', 'assignee', 'reviewers']) {
      await rejected('update_issue', { ...edit, [field]: field === 'reviewers' ? ['同姓同名'] : '同姓同名' });
    }
    const read = await tool('get_issue', { issue: issue.issue_key });
    assert.equal(read.issue.ball_holder_id, h.userId);
    assert.deepEqual(read.comments, []);
    const updated = await tool('update_issue', { ...edit, ball_holder: 'suzuki' });
    assert.equal(updated.issue.ball_holder_id, h.sqlite.prepare("SELECT id FROM users WHERE user_id='suzuki'").get()!.id);
  });

  it('requires separate consent for reading, writing and deleting project content', async () => {
    const h = await setup();
    const names = async (write: boolean, options: object) => {
      const { call } = await h.connect(write, false, options);
      const tools = (await call('tools/list')).data.result.tools;
      return tools.map((t: { name: string }) => t.name) as string[];
    };
    assert.equal((await names(false, { contentWrite: true, delete: true })).length, 4);
    const reader = await names(true, { content: true });
    assert.ok(reader.includes('get_document') && !reader.includes('update_document') && !reader.includes('delete_issue'));
    const writer = await names(false, fullAccess);
    assert.ok(writer.includes('delete_wiki') && !writer.includes('delete_issue'));
    const { call } = await h.connect(true, false, fullAccess);
    const tools = (await call('tools/list')).data.result.tools;
    assert.equal(tools.length, 26);
    for (const t of tools) {
      assert.equal(t.annotations.destructiveHint, t.name.startsWith('delete_'));
      assert.equal(t.securitySchemes[0].scopes.includes('items:delete'), t.annotations.destructiveHint);
      assert.deepEqual(t.securitySchemes, t._meta.securitySchemes);
    }
    assert.deepEqual(tools.find((t: { name: string }) => t.name === 'update_wiki').securitySchemes[0].scopes, [
      'tasks:read',
      'content:read',
      'content:write',
    ]);
  });

  it('keeps a wiki and its files if another editor makes it internal during deletion', async () => {
    const h = await setup();
    const { tool, rejected } = await h.connect(true, false, fullAccess);
    const project = 'TASK';
    const { wiki } = await tool('create_wiki', { project, name: '公開手順', content: '手順' });
    const key = 'wiki-file';
    h.sqlite.prepare('INSERT INTO attachments(project_id, wiki_id, filename, r2_key) VALUES (1, ?, ?, ?)').run(wiki.id, key, key);
    await h.env.STORAGE.put(key, 'file');
    const batch = h.env.DB.batch.bind(h.env.DB);
    h.env.DB.batch = (statements) => {
      h.env.DB.batch = batch;
      h.sqlite.prepare('UPDATE wikis SET is_internal=1, version=version+1 WHERE id=?').run(wiki.id);
      return batch(statements);
    };
    await rejected('delete_wiki', { project, wiki: wiki.id, confirm: wiki.name });
    assert.equal(h.sqlite.prepare('SELECT is_internal FROM wikis WHERE id=?').get(wiki.id)?.is_internal, 1);
    assert.ok(h.sqlite.prepare('SELECT 1 FROM attachments WHERE wiki_id=?').get(wiki.id));
    assert.ok(await h.env.STORAGE.get(key));
    await flushStorageDeletes(h.env);
    assert.ok(await h.env.STORAGE.get(key));

    h.sqlite.prepare('UPDATE wikis SET is_internal=0 WHERE id=?').run(wiki.id);
    const remove = h.env.STORAGE.delete.bind(h.env.STORAGE);
    h.env.STORAGE.delete = async () => {
      throw new Error('unavailable');
    };
    await tool('delete_wiki', { project, wiki: wiki.id, confirm: wiki.name });
    assert.ok(!h.sqlite.prepare('SELECT 1 FROM wikis WHERE id=?').get(wiki.id));
    assert.ok(await h.env.STORAGE.get(key));
    h.env.STORAGE.delete = remove;
    await flushStorageDeletes(h.env);
    assert.equal(await h.env.STORAGE.get(key), null);
    assert.equal(h.sqlite.prepare('SELECT count(*) n FROM pending_storage_deletes').get()!.n, 0);
  });

  it('edits public wikis and documents with version checks and never removes an entire document tree', async () => {
    const h = await setup();
    const { tool, rejected } = await h.connect(true, false, fullAccess);
    const project = 'TASK';
    const { wiki } = await tool('create_wiki', { project, name: '手順/初版', content: '準備', tags: ['手順'] });
    const target = { project, wiki: wiki.id };
    assert.equal((await tool('list_wikis', { project, keyword: '準備' })).wikis[0].id, wiki.id);
    assert.equal((await tool('get_wiki', target)).wiki.content, '準備');
    assert.equal(wiki.url, origin + '/projects/TASK/wiki?page=' + encodeURIComponent(wiki.name));
    const edit = { ...target, content: '完成', expected_version: wiki.version };
    await tool('update_wiki', edit);
    await rejected('update_wiki', edit);
    const latest = await tool('get_wiki', target);
    const web = await h.app.request('/api/projects/TASK/wikis/' + wiki.id, { headers: h.headers });
    assert.equal(latest.wiki.content, '完成');
    assert.ok(web.data.revisions.length);
    assert.deepEqual(latest, { wiki: { ...web.data.wiki, url: wiki.url } });
    const hidden = await h.post(
      '/api/projects/TASK/wikis',
      { name: '秘密の手順', content: 'secret', is_internal: true, tags: ['hidden'] },
      h.headers
    );
    assert.equal(hidden.status, 201);
    assert.ok(!JSON.stringify(await tool('list_wikis', { project, fields: '*' })).includes('hidden'));
    const internal = { project, wiki: hidden.data.wiki.id };
    await rejected('get_wiki', internal);
    await rejected('update_wiki', { ...internal, content: '変更', expected_version: 1 });
    await rejected('delete_wiki', { ...internal, confirm: '秘密の手順' });
    await rejected('get_wiki', { ...target, project: 'WEB' });
    await rejected('delete_wiki', { ...target, confirm: '違うページ' });
    await tool('delete_wiki', { ...target, confirm: wiki.name });
    await rejected('get_wiki', target);
    const parent = (await tool('create_document', { project, title: '資料' })).document;
    const child = (await tool('create_document', { project, title: '仕様', parent: parent.id, content: '本文' })).document;
    assert.equal(child.url, origin + '/projects/TASK/docs?doc=' + child.id);
    const childTarget = { project, document: child.id };
    assert.equal((await tool('get_document', childTarget)).document.parent_id, parent.id);
    const patch = { ...childTarget, expected_updated_at: child.updated_at, content: '改訂版' };
    await tool('update_document', patch);
    await rejected('update_document', patch);
    const delParent = { project, document: parent.id, confirm: parent.title };
    await rejected('delete_document', delParent);
    assert.equal((await tool('get_document', childTarget)).document.content, '改訂版');
    await rejected('delete_document', { ...childTarget, project: 'WEB', confirm: child.title });
    await tool('delete_document', { ...childTarget, confirm: child.title });
    await tool('delete_document', delParent);
    assert.ok(!(await tool('list_documents', { project })).documents.some((d: { id: number }) => d.id === parent.id));
  });

  it('uploads, reads, moves and deletes individual shared files, never folders or files outside consent', async () => {
    const h = await setup();
    const { tool, rejected } = await h.connect(false, false, fullAccess);
    const project = 'TASK';
    const { folder } = await tool('create_folder', { project, name: '成果物' });
    const text = '進捗を共有します';
    const { attachment } = await tool('upload_file', { project, filename: 'note.txt', text });
    const target = { attachment: attachment.id };
    assert.ok(attachment.id && !('r2_key' in attachment));
    assert.equal((await tool('get_file', target)).text, text);
    await tool('update_file', { ...target, filename: '改訂.txt', folder: '/成果物' });
    const list = await tool('list_files', { project, folder: '/成果物', fields: '*' });
    assert.equal(list.items[0].filename, '改訂.txt');
    assert.ok(!JSON.stringify(list).includes('r2_key'));
    const binary = await tool('upload_file', { project, filename: 'bytes.bin', content_base64: 'AP8=' });
    assert.equal((await tool('get_file', { attachment: binary.attachment.id })).content_base64, 'AP8=');
    const large = 'x'.repeat(48 * 1024 - 1) + '次の行';
    const uploaded = await tool('upload_file', { project, filename: 'large.txt', text: large });
    const ref = { attachment: uploaded.attachment.id };
    const first = await tool('get_file', ref);
    assert.equal(first.next_offset, 48 * 1024 - 1);
    const second = await tool('get_file', { ...ref, offset: first.next_offset });
    assert.equal(first.text + second.text, large);
    assert.equal(second.next_offset, undefined);
    await rejected('get_file', { ...ref, offset: -1 });
    await rejected('delete_file', { attachment: folder.id, confirm: '成果物' });
    await rejected('delete_file', { ...target, confirm: 'note.txt' });
    assert.equal((await tool('get_file', target)).filename, '改訂.txt');
    const other = await h.post('/api/projects/WEB/files/upload', { filename: 'other.txt', content_base64: 'YQ==' }, h.headers);
    assert.equal(other.status, 201);
    const outsider = { attachment: other.data.attachment.id };
    await rejected('get_file', outsider);
    await rejected('update_file', { ...outsider, filename: 'no' });
    await rejected('delete_file', { ...outsider, confirm: 'other.txt' });
    beforeWrite(h.env.DB, /^delete from "attachments"/i, () =>
      h.sqlite.prepare("UPDATE attachments SET filename='最新.txt' WHERE id=?").run(target.attachment)
    );
    await rejected('delete_file', { ...target, confirm: '改訂.txt' });
    await flushStorageDeletes(h.env);
    assert.equal((await tool('get_file', target)).filename, '最新.txt');
    await tool('delete_file', { ...target, confirm: '最新.txt' });
    await rejected('get_file', target);
  });

  it('delivers an assistant comment to the person who authorized it, without echoing their own reply', async () => {
    const h = await setup();
    const { tool } = await h.connect();
    const created = await h.post('/api/projects/TASK/issues', { summary: '公開日を決める' }, h.headers);
    const issue = created.data.issue.issue_key;
    const inbox = () => h.app.request('/api/projects/TASK/comment-notifications?filter=attention', { headers: h.headers });
    const email = createEmailTestHarness();
    try {
      await tool('update_issue', {
        issue,
        expected_updated_at: created.data.issue.updated_at,
        ball_holder: 'me',
        comment: '金曜日に公開してよいですか？',
      });
      assert.equal(email.messages.length, 0);
    } finally {
      email.dispose();
    }
    const question = (await inbox()).data;
    assert.equal(question.unreadCount, 1);
    assert.equal(question.notifications[0].content, '金曜日に公開してよいですか？');
    assert.equal(question.notifications[0].via_connector, 1);
    const bell = (await h.app.request('/api/notifications', { headers: h.headers })).data;
    assert.equal(bell.unreadCount, 1);
    assert.equal(bell.notifications[0].id, question.notifications[0].id);
    assert.equal(bell.notifications[0].via_connector, 1);
    const answered = await h.post('/api/issues/' + issue + '/comments', { content: '金曜日でお願いします。' }, h.headers);
    assert.equal(answered.status, 200);
    assert.equal((await inbox()).data.unreadCount, 1);
    await tool('add_comment', { issue, body: '金曜日に公開します' });
    assert.equal((await inbox()).data.unreadCount, 2);
    await h.post('/api/issues/' + issue + '/mute', {}, h.headers);
    await tool('add_comment', { issue, body: '準備中です' });
    assert.equal((await inbox()).data.unreadCount, 2);
  });

  it('lets a subscribed assistant read a task created by a human and return a public comment to the board', async () => {
    const h = await setup('sato');
    const { call, tool } = await h.connect();
    const incoming: { name: string; data: { issue_key: string; url: string; changed: string[] } }[] = [];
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
      for (const name of ['issue.created', 'issue.commented', 'issue.updated']) {
        const response = await call('events/subscribe', { name, arguments: { project: 'TASK' }, delivery });
        assert.ok(response.data.result.id);
      }
      const { data } = await lookup();
      assert.deepEqual(data.grants[0].watches.map((w: { name: string }) => w.name).sort(), [
        'issue.commented',
        'issue.created',
        'issue.updated',
      ]);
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
      const other = await h.connect();
      await other.tool('update_issue', { issue: task.issue_key, ball_holder: 'me', expected_updated_at: board.data.issue.updated_at });
      await other.tool('add_comment', { issue: task.issue_key, body: '明日です' });
      assert.deepEqual(
        incoming.map((e) => e.name),
        ['issue.created', 'issue.updated', 'issue.commented']
      );
      assert.ok(incoming[1].data.changed.includes('ball_holder_id'));
      beforeWrite(h.env.DB, /^insert into "issue_comments"/i, () => h.sqlite.exec('DELETE FROM mcp_grants WHERE id=2'));
      await other.rejected('add_comment', { issue: task.issue_key, body: '取り消した投稿' });
      assert.ok(!h.sqlite.prepare("SELECT 1 FROM issue_comments WHERE content='取り消した投稿'").get());
      assert.ok(!h.sqlite.prepare('SELECT 1 FROM mcp_deliveries').get());
      // Stop after the issue commit, before the ordinary webhook dispatcher can run.
      h.sqlite.exec("CREATE TEMP TRIGGER stop_activity BEFORE INSERT ON activities BEGIN SELECT RAISE(ABORT, 'interrupted'); END;");
      const interrupted = await h.post('/api/projects/TASK/issues', { summary: '保存後に中断' }, human);
      assert.equal(interrupted.status, 500);
      h.sqlite.exec('DROP TRIGGER stop_activity');
      const committed = h.sqlite.prepare("SELECT issue_key FROM issues WHERE summary='保存後に中断'").get();
      assert.ok(committed);
      await retryEvents(h.env);
      assert.equal(incoming.at(-1)?.data.issue_key, committed.issue_key);

      assert.equal((await h.app.request(grants + '/1', { method: 'DELETE', headers: h.headers })).status, 200);
      await h.post('/api/projects/TASK/issues', { summary: '解除後' }, human);
      assert.equal(incoming.length, 4);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('delivers mail, handoffs, recurring issues and GitHub comments through the same subscriptions', async () => {
    const h = await setup();
    const { call } = await h.connect();
    const received: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.ok(typeof init?.body === 'string');
      const { challenge, name } = JSON.parse(init.body);
      if (challenge) return Response.json({ challenge });
      received.push(name);
      return new Response(null, { status: 204 });
    }, original);
    try {
      const delivery = { mode: 'webhook', url: callback, secret: secret() };
      for (const name of ['issue.created', 'issue.updated', 'issue.commented']) {
        assert.ok((await call('events/subscribe', { name, arguments: { project: 'TASK' }, delivery })).data.result.id);
      }
      const ctx = createBackgroundContext();
      const mail = {
        from: 'sato@tasklog.example',
        headerFrom: 'sato@tasklog.example',
        authResults: [],
        to: 'issues+TASK@example.net',
        text: 'message',
      };
      const first = await handleInboundEmail({ ...mail, subject: '新規依頼' }, h.env, ctx);
      assert.ok('issueKey' in first);
      await ctx.flush();
      await handleInboundEmail({ ...mail, subject: first.issueKey }, h.env, ctx);
      await ctx.flush();
      await h.app.request('/api/issues/' + first.issueKey + '/ball', {
        method: 'PATCH',
        headers: h.headers,
        body: { ball_holder_id: h.userId },
      });
      const schedule = await h.post(
        '/api/projects/TASK/recurring-issues',
        { name: '定期', summary_template: '作業', frequency: 'daily', interval_value: 1, run_hour: 9, priority_id: 3 },
        h.headers
      );
      await h.post('/api/projects/TASK/recurring-issues/' + schedule.data.rule.id + '/run', {}, h.headers);
      const key = randomBytes(32).toString('hex');
      Object.assign(h.env, { GITHUB_WEBHOOK_SECRET: key });
      for (const message of [first.issueKey, 'fixes ' + first.issueKey]) {
        const body = {
          ref: 'refs/heads/main',
          repository: { full_name: 'tasklog-demo/tasklog' },
          commits: [{ id: randomBytes(20).toString('hex'), message }],
        };
        const signature = 'sha256=' + createHmac('sha256', key).update(JSON.stringify(body)).digest('hex');
        assert.equal(
          (await h.post('/api/webhooks/github', body, { 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': signature })).status,
          200
        );
      }
      assert.deepEqual(received, [
        'issue.created',
        'issue.commented',
        'issue.updated',
        'issue.created',
        'issue.commented',
        'issue.updated',
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('delivers one creation event for a diagram issue only after its link and receipt commit', async () => {
    const h = await setup();
    Object.assign(h.env, { DIAGRAMS_MODE: 'single' });
    h.sqlite.exec(`
      INSERT INTO diagram_spaces(id,kind,name,project_id) VALUES('s_1','project','開発',1);
      INSERT INTO diagrams(id,space_id,title,format,head) VALUES('d_1','s_1','受付','scene',1);
      INSERT INTO diagram_revisions(diagram_id,rev,request_id,request_hash,source_key,manifest_key,sha256,purpose)
        VALUES('d_1',1,'req','hash','source','manifest','hash','manual');
      INSERT INTO diagram_anchors(diagram_id,id,target_json,created_rev) VALUES('d_1','whole','{"kind":"whole"}',1);
    `);
    const { call } = await h.connect();
    const headers = { ...h.headers, 'Idempotency-Key': crypto.randomUUID() };
    const create = () => h.post('/api/diagrams/d_1/issues', { anchor_id: 'whole', issue: { summary: '受付の確認' } }, headers);
    const received: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.ok(typeof init?.body === 'string');
      const event = JSON.parse(init.body);
      if (event.challenge) return Response.json({ challenge: event.challenge });
      const committed = h.sqlite
        .prepare(
          `SELECT l.id FROM diagram_issue_links l
        JOIN issues i ON i.id=l.issue_id JOIN diagram_requests r ON r.op='diagram.issue' AND r.actor_id=l.created_by
          AND json_extract(r.result_json,'$.link_id')=l.id AND json_extract(r.result_json,'$.issue_id')=i.id
        WHERE i.issue_key=? AND l.diagram_id='d_1' AND r.request_id=?`
        )
        .get(event.data.issue_key, headers['Idempotency-Key']);
      assert.ok(committed, 'delivery requires the matching link and request receipt');
      received.push(event.data.issue_key);
      return new Response(null, { status: 204 });
    }, original);
    try {
      const delivery = { mode: 'webhook', url: callback, secret: secret() };
      assert.ok((await call('events/subscribe', { name: 'issue.created', arguments: { project: 'TASK' }, delivery })).data.result.id);
      h.sqlite.exec("CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON diagram_requests BEGIN SELECT RAISE(ABORT, 'rejected'); END;");
      assert.equal((await create()).status, 500);
      assert.equal(h.sqlite.prepare('SELECT 1 FROM mcp_deliveries').get(), undefined);
      assert.deepEqual(received, []);
      h.sqlite.exec('DROP TRIGGER reject_receipt');
      const saved = await create();
      assert.equal(saved.status, 201);
      assert.deepEqual(received, [saved.data.issue.issue_key]);
      assert.deepEqual((await create()).data, saved.data);
      assert.equal(received.length, 1);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('rolls back a GitHub close notification when the activity insert fails and sends it once on retry', async () => {
    const h = await setup();
    const { call } = await h.connect();
    const key = randomBytes(32).toString('hex');
    Object.assign(h.env, { GITHUB_WEBHOOK_SECRET: key });
    const body = {
      action: 'closed',
      repository: { full_name: 'tasklog-demo/tasklog' },
      pull_request: { number: 42, title: 'fixes TASK-3', merged: true, base: { ref: 'main' } },
    };
    const signature = 'sha256=' + createHmac('sha256', key).update(JSON.stringify(body)).digest('hex');
    const send = () => h.post('/api/webhooks/github', body, { 'X-GitHub-Event': 'pull_request', 'X-Hub-Signature-256': signature });
    const pending = h.sqlite.prepare('SELECT 1 FROM mcp_deliveries');
    const received: { name: string; issueKey: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(input, callback);
      assert.ok(typeof init?.body === 'string');
      const { challenge, name, data } = JSON.parse(init.body);
      if (challenge) return Response.json({ challenge });
      received.push({ name, issueKey: data.issue_key });
      return new Response(null, { status: 204 });
    }, original);
    try {
      const delivery = { mode: 'webhook', url: callback, secret: secret() };
      const subscription = await call('events/subscribe', { name: 'issue.updated', arguments: { project: 'TASK' }, delivery });
      assert.ok(subscription.data.result.id);

      h.sqlite.exec(
        "CREATE TEMP TRIGGER stop_close BEFORE INSERT ON activities WHEN NEW.type = 2 BEGIN SELECT RAISE(ABORT, 'interrupted'); END"
      );
      assert.equal((await send()).status, 500);
      assert.ok(!pending.get());
      assert.deepEqual(received, []);

      h.sqlite.exec('DROP TRIGGER stop_close');
      assert.equal((await send()).status, 200);
      assert.deepEqual(received, [{ name: 'issue.updated', issueKey: 'TASK-3' }]);
      assert.ok(!pending.get());
    } finally {
      globalThis.fetch = original;
    }
  });

  it('uses one subscription for a numeric project key and its ID, including on unsubscribe', async () => {
    const h = await setup();
    h.sqlite.exec("UPDATE projects SET project_key='101' WHERE id=1");
    const { call, tool } = await h.connect();
    const { project } = await tool('get_project', { project: '1' });
    const delivery = { mode: 'webhook', url: callback, secret: secret() };
    const params = (ref: string | number) => ({ name: 'issue.created', arguments: { project: ref }, delivery });
    const original = globalThis.fetch;
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.ok(typeof init?.body === 'string');
      return Response.json({ challenge: JSON.parse(init.body).challenge });
    }, original);
    try {
      const legacy = await call('events/subscribe', params(project.project_key));
      assert.ok(legacy.data.result.id);
      const byId = params(String(project.id));
      assert.equal((await call('events/subscribe', byId)).data.result?.id, legacy.data.result.id);
      assert.equal((await call('events/unsubscribe', params('999'))).data.error.code, -32602);
      const watches = () =>
        h.sqlite
          .prepare('SELECT project_id FROM mcp_subscriptions ORDER BY project_id')
          .all()
          .map((row) => row.project_id);
      assert.deepEqual(watches(), [1]);

      // A newly shared project's ID now collides with the old subscription's numeric key.
      h.sqlite.exec("INSERT INTO projects (id, project_key, name) VALUES (101, 'OTHER', 'Other')");
      const body = { userId: h.userId, projects: [1, 101] };
      assert.equal((await h.app.request(grants + '/1', { method: 'PATCH', headers: h.headers, body })).status, 200);
      assert.equal((await call('events/unsubscribe', params('101'))).data.error?.code, -32602);
      assert.ok((await call('events/subscribe', params('101'))).data.result.id);
      assert.equal((await call('events/unsubscribe', params('101'))).data.error?.code, -32602);
      assert.deepEqual(watches(), [1, 101]);
      assert.deepEqual((await call('events/unsubscribe', params(101))).data.result, {});
      assert.deepEqual(watches(), [1]);
      assert.deepEqual((await call('events/unsubscribe', byId)).data.result, {});
      assert.deepEqual(watches(), []);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('does not save a subscription when the project is removed during callback verification', async () => {
    const h = await setup();
    const { call } = await h.connect();
    const original = globalThis.fetch;
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.ok(typeof init?.body === 'string');
      const { challenge } = JSON.parse(init.body);
      const edited = await h.app.request(grants + '/1', { method: 'PATCH', headers: h.headers, body: { userId: h.userId, projects: [2] } });
      assert.equal(edited.status, 200);
      return Response.json({ challenge });
    }, original);
    try {
      const result = await call('events/subscribe', {
        name: 'issue.created',
        arguments: { project: 'TASK' },
        delivery: { mode: 'webhook', url: callback, secret: secret() },
      });
      assert.equal(result.data.error?.code, -32602);
      assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS n FROM mcp_subscriptions').get()!.n, 0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('does not transfer claimed deliveries to a recreated subscription and allows removal after disabling its origin', async () => {
    const h = await setup();
    const { call, tool } = await h.connect();
    const params = {
      name: 'issue.created',
      arguments: { project: 'TASK' },
      delivery: { mode: 'webhook', url: callback, secret: secret() },
    };
    const original = globalThis.fetch;
    let sent = 0;
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.ok(typeof init?.body === 'string');
      const { challenge } = JSON.parse(init.body);
      if (challenge) return Response.json({ challenge });
      sent++;
      return new Response(null, { status: 204 });
    }, original);
    try {
      assert.ok((await call('events/subscribe', params)).data.result.id);
      h.sqlite.exec(`CREATE TEMP TABLE saved AS SELECT * FROM mcp_subscriptions;
        CREATE TEMP TRIGGER recreate AFTER UPDATE OF due_at ON mcp_deliveries BEGIN
          DELETE FROM mcp_subscriptions;
          INSERT INTO mcp_subscriptions SELECT * FROM saved;
        END;`);
      await tool('create_issue', { project: 'TASK', summary: '旧購読の通知' });
      assert.equal(sent, 0);
      h.sqlite.exec(`DROP TRIGGER recreate;
        INSERT INTO mcp_deliveries(subscription_id,event_id,body,due_at) SELECT id,'expired','{}',0 FROM mcp_subscriptions;
        UPDATE mcp_subscriptions SET expires_at=0;`);
      assert.ok((await call('events/subscribe', params)).data.result.id);
      await retryEvents(h.env);
      assert.equal(sent, 0);
      Reflect.deleteProperty(h.env, 'MCP_EVENT_ORIGINS');
      assert.equal((await call('events/subscribe', params)).data.error.code, -32602);
      assert.deepEqual((await call('events/unsubscribe', params)).data.result, {});
      assert.equal(h.sqlite.prepare('SELECT count(*) n FROM mcp_subscriptions').get()!.n, 0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('attempts every new delivery in batches and leaves retries scheduled', async () => {
    const h = await setup();
    const { call, tool } = await h.connect();
    const original = globalThis.fetch;
    const received: string[] = [];
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.ok(typeof init?.body === 'string');
      const { challenge } = JSON.parse(init.body);
      if (challenge) return Response.json({ challenge });
      assert.ok(typeof input === 'string');
      received.push(input);
      return new Response(null, { status: received.length === 1 ? 503 : 204 });
    }, original);
    try {
      for (let i = 0; i < 21; i++) {
        const delivery = { mode: 'webhook', url: callback + '/' + i, secret: secret() };
        const result = await call('events/subscribe', { name: 'issue.created', arguments: { project: 'TASK' }, ttlMs: 60000, delivery });
        assert.ok(result.data.result.id);
      }
      await tool('create_issue', { project: 'TASK', summary: '一斉通知' });
      assert.equal(new Set(received).size, 21);
      assert.equal(received.length, 21);
      assert.deepEqual(
        h.sqlite
          .prepare('SELECT attempts FROM mcp_deliveries')
          .all()
          .map((row) => row.attempts),
        [1]
      );
      // A worker can stop between the final send and recording its outcome. The lease must remain recoverable.
      h.sqlite.exec(`UPDATE mcp_deliveries SET attempts=2, due_at=0;
        CREATE TEMP TRIGGER stop_worker BEFORE DELETE ON mcp_deliveries BEGIN SELECT RAISE(ABORT, 'interrupted'); END;`);
      await assert.rejects(retryEvents(h.env), /interrupted/);
      h.sqlite.exec('DROP TRIGGER stop_worker; UPDATE mcp_deliveries SET due_at=0');
      await retryEvents(h.env);
      assert.equal(received.length, 23);
      assert.equal(h.sqlite.prepare('SELECT count(*) n FROM mcp_deliveries').get()!.n, 0);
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
