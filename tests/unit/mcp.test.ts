import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import type { ApiRequest, Transport } from '../../spec/client.ts';
import { EMOJI } from '../../spec/comment-reactions.ts';
import { createMcpServer, listTools } from '../../spec/mcp.ts';
import { OPERATIONS } from '../../spec/operations.ts';

const PROJECT = {
  project: { id: 1, project_key: 'TASK' },
  statuses: [
    { id: 1, name: '未対応' },
    { id: 2, name: '処理中' },
    { id: 4, name: '完了' },
  ],
  issueTypes: [
    { id: 10, name: 'タスク' },
    { id: 11, name: 'バグ' },
  ],
  categories: [],
  milestones: [{ id: 7, name: 'v1.0' }],
};

const USERS = [
  { id: 1, user_id: 'admin', name: '管理者 太郎', email: 'admin@tasklog.example' },
  { id: 2, user_id: 'sato', name: '佐藤 花子', email: 'sato@tasklog.example' },
  { id: 3, user_id: 'blank', name: '', email: 'blank@tasklog.example' },
];

/** A stand-in for the server that records what it is sent. */
function fakeServer(): { transport: Transport; requests: ApiRequest[] } {
  const requests: ApiRequest[] = [];
  const transport: Transport = (request) => {
    requests.push(request);
    const route = `${request.method} ${request.path}`;
    if (route === 'GET /api/projects/TASK') return Promise.resolve({ status: 200, data: PROJECT });
    if (route === 'GET /api/users') return Promise.resolve({ status: 200, data: { users: USERS } });
    if (route === 'GET /api/projects/TASK/comment-reactions')
      return Promise.resolve({
        status: 200,
        data: { reactions: [{ id: 10, comment_id: 7, emoji: EMOJI.checking, label: '確認中' }] },
      });
    if (route === 'GET /api/projects/TASK/comment-notifications')
      return Promise.resolve({ status: 200, data: { notifications: [{ id: 9, comment_id: 7, is_read: 1, my_reaction: EMOJI.checking }] } });
    if (route === 'GET /api/auth/me') return Promise.resolve({ status: 200, data: { user: { ...USERS[0], api_key: 'pk_secret' } } });
    if (route === 'GET /api/projects/TASK/issues') {
      const issues = [
        {
          id: 5,
          issue_key: 'TASK-5',
          issue_type_name: 'バグ',
          status_name: '未対応',
          priority_id: 3,
          assignee_name: null,
          due_date: '',
          summary: '件名',
          description: '長い詳細',
        },
      ];
      return Promise.resolve({ status: 200, data: { issues, total: 1 } });
    }
    if (route === 'POST /api/projects/TASK/issues')
      return Promise.resolve({ status: 201, data: { issue: { id: 9, issue_key: 'TASK-9', ...request.body } } });
    if (route === 'DELETE /api/issues/TASK-404') {
      return Promise.resolve({ status: 404, data: { error: { code: 'NOT_FOUND', message: '課題が見つかりません' } } });
    }
    return Promise.resolve({ status: 500, data: { error: { code: 'UNEXPECTED', message: route } } });
  };
  return { transport, requests };
}

function connect(options: { toolsets?: string[]; readOnly?: boolean } = {}) {
  const server = fakeServer();
  const answer = createMcpServer({ transport: server.transport, version: '9.9.9', ...options });
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await answer({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const result = response!.result as { content: { type: string; text: string }[]; isError?: boolean };
    return { text: result.content[0].text, isError: result.isError === true };
  };
  return { ...server, answer, call };
}

describe('MCP server', () => {
  it('negotiates the protocol version and introduces itself', async () => {
    const { answer } = connect();
    const known = await answer({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(known!.id, 'a');
    const result = known!.result as any;
    assert.equal(result.protocolVersion, '2025-03-26');
    assert.deepEqual(result.serverInfo, { name: 'tasklog', title: 'Tasklog', version: '9.9.9' });
    assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
    assert.ok(result.instructions.includes('TASK-12'));

    const unknown = await answer({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    assert.equal((unknown!.result as any).protocolVersion, '2025-11-25');
    assert.deepEqual((await answer({ jsonrpc: '2.0', id: 3, method: 'ping' }))!.result, {});
  });

  it('answers requests only: notifications and stray responses get nothing, and bad messages get an error', async () => {
    const { answer } = connect();
    assert.equal(await answer({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
    assert.equal(await answer({ jsonrpc: '2.0', id: 1, result: {} }), undefined);
    assert.deepEqual(await answer({ jsonrpc: '2.0', id: 7, method: 'resources/list' }), {
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32601, message: 'Method not found: resources/list' },
    });
    assert.equal((await answer('nonsense'))!.error!.code, -32600);
    assert.equal((await answer({ id: 1, method: 'ping' }))!.error!.code, -32600);
    const unknownTool = await answer({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'no_such_tool' } });
    assert.equal(unknownTool!.error!.code, -32602);
  });

  it('offers one tool per catalogue entry, with a schema a model can fill in', async () => {
    const { answer } = connect();
    const { tools } = (await answer({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!.result as { tools: any[] };
    assert.deepEqual(
      tools.map((tool) => tool.name),
      OPERATIONS.flatMap((op) => op.tool ?? [])
    );

    const create = tools.find((tool) => tool.name === 'create_issue');
    assert.deepEqual(create.inputSchema.required, ['project', 'summary']);
    assert.equal(create.inputSchema.additionalProperties, false);
    // The API takes ids here. The tool takes a name as well, so the argument is text.
    assert.deepEqual(create.inputSchema.properties.status, { type: 'string', description: '状態（名前または ID）' });
    assert.deepEqual(create.inputSchema.properties.notify, {
      type: 'array',
      description: 'お知らせするユーザー（名前または ID）',
      items: { type: 'string' },
    });
    assert.equal(create.inputSchema.properties.estimated_hours.type, 'number');
    assert.deepEqual(create.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });

    const list = tools.find((tool) => tool.name === 'list_issues');
    assert.equal(list.annotations.readOnlyHint, true);
    assert.ok(list.inputSchema.properties.fields.description.includes('issue_key'));
    assert.equal(tools.find((tool) => tool.name === 'delete_issue').annotations.destructiveHint, true);
  });

  it('limits the tools to the chosen toolsets and to reading', () => {
    const issueOnly = listTools({ toolsets: ['issue'] });
    assert.ok(issueOnly.length > 0);
    assert.ok(issueOnly.every((tool) => OPERATIONS.find((op) => op.tool === tool.name)!.group === 'issue'));

    const readOnly = listTools({ readOnly: true });
    assert.ok(readOnly.some((tool) => tool.name === 'list_issues'));
    assert.ok(readOnly.every((tool) => tool.annotations.readOnlyHint));
    assert.equal(listTools({ toolsets: [] }).length, listTools().length);
  });

  it('publishes template and diagram tools and propagates write retry keys without exposing writes in read-only mode', async () => {
    const options = { toolsets: ['diagram'] };
    const available = listTools(options).map((t) => t.name);
    assert.ok(available.includes('tasklog_create_diagram') && available.includes('tasklog_update_diagram'));
    const read = listTools({ ...options, readOnly: true });
    assert.ok(read.some((t) => t.name === 'tasklog_get_diagram_content'));
    assert.ok(read.some((t) => t.name === 'tasklog_list_diagram_templates'));
    assert.ok(read.every((t) => t.annotations.readOnlyHint));
    const sent: ApiRequest[] = [];
    const answer = createMcpServer({
      ...options,
      version: 'test',
      transport: async (req) => {
        sent.push(req);
        return { status: 201, data: { id: 'd_test' } };
      },
    });
    const create = (args: Record<string, unknown>) =>
      answer({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'tasklog_create_diagram', arguments: args } });
    const key = crypto.randomUUID();
    const item = { title: '年度目標', project_id: 1, template_id: 'okr', values: { t1: '今年の目標' } };
    await create({ ...item, request_id: key });
    await create(item);
    await create({ ...item, request_id: 'bad-key' });
    assert.equal(sent.length, 2);
    assert.equal(sent[0].idempotencyKey, key);
    assert.deepEqual(sent[0].body, item);
    assert.equal(sent[0].path, '/api/diagrams/compose');
    assert.match(sent[1].idempotencyKey!, /^[a-f0-9-]{36}$/);
  });

  it('refuses a tool that is outside the options, as if it did not exist', async () => {
    const { answer, requests } = connect({ readOnly: true });
    const refused = await answer({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'delete_issue', arguments: { issue: 'TASK-1' } },
    });
    assert.equal(refused!.error!.code, -32602);
    assert.deepEqual(requests, []);
  });

  it('turns names into ids before it calls the API', async () => {
    const { call, requests } = connect();
    const created = await call('create_issue', {
      project: 'TASK',
      summary: 'ログインできない',
      status: '処理中',
      issue_type: 'バグ',
      priority: '高',
      assignee: 'sato',
      milestone: 'v1.0',
      notify: ['管理者 太郎', 'sato@tasklog.example'],
      estimated_hours: 1.5,
    });
    assert.equal(created.isError, false);
    assert.equal(JSON.parse(created.text).issue.issue_key, 'TASK-9');
    assert.deepEqual(requests.at(-1), {
      method: 'POST',
      path: '/api/projects/TASK/issues',
      query: {},
      body: {
        summary: 'ログインできない',
        status_id: 2,
        issue_type_id: 11,
        priority_id: 2,
        assignee_id: 2,
        milestone_id: 7,
        notify_user_ids: [1, 2],
        estimated_hours: 1.5,
      },
    });
    // The project settings and the user list are fetched once for the whole call.
    assert.deepEqual(requests.map((request) => request.path).sort(), ['/api/projects/TASK', '/api/projects/TASK/issues', '/api/users']);
  });

  it('resolves lists in a query, keeps the special values, and passes ids through', async () => {
    const { call, requests } = connect();
    await call('list_issues', { project: 'TASK', status: '未対応,処理中', assignee: 'me', priority: 3, limit: 20 });
    assert.deepEqual(requests.at(-1)!.query, { statusId: '1,2', assigneeId: '1', priorityId: '3', limit: '20' });

    await call('list_issues', { project: 'TASK', status: 'not_closed', assignee: 'unassigned' });
    assert.deepEqual(requests.at(-1)!.query, { statusId: 'not_closed', assigneeId: 'unassigned' });
  });

  it('returns the main columns of a list unless other fields are asked for', async () => {
    const { call } = connect();
    const columns = OPERATIONS.find((op) => op.tool === 'list_issues')!.list!.columns;
    const brief = JSON.parse((await call('list_issues', { project: 'TASK' })).text);
    assert.deepEqual(Object.keys(brief.issues[0]), [...columns]);
    assert.equal(brief.total, 1);

    const chosen = JSON.parse((await call('list_issues', { project: 'TASK', fields: 'issue_key, description' })).text);
    assert.deepEqual(chosen.issues, [{ issue_key: 'TASK-5', description: '長い詳細' }]);

    const everything = JSON.parse((await call('list_issues', { project: 'TASK', fields: '*' })).text);
    assert.equal(everything.issues[0].id, 5);
  });

  it('keeps received responses separate from personal comment notifications', async () => {
    const { call } = connect({ toolsets: ['notification'] });
    const [alert] = JSON.parse((await call('list_comment_responses', { project: 'TASK' })).text).reactions;
    const [card] = JSON.parse((await call('list_comment_notifications', { project: 'TASK', filter: 'read' })).text).notifications;
    assert.deepEqual([alert.comment_id, alert.emoji, alert.label], [7, EMOJI.checking, '確認中']);
    assert.deepEqual([card.comment_id, card.my_reaction], [7, EMOJI.checking]);
  });

  it('never hands the API key of the caller to the model', async () => {
    const { call } = connect();
    const me = await call('get_myself', {});
    assert.equal(JSON.parse(me.text).user.user_id, 'admin');
    assert.ok(!me.text.includes('pk_secret'));
  });

  it('reports mistakes and API errors as tool results the model can act on', async () => {
    const { call, requests } = connect();
    const badName = await call('create_issue', { project: 'TASK', summary: 'x', status: '保留' });
    assert.equal(badName.isError, true);
    assert.equal(badName.text, '引数エラー: 状態「保留」はプロジェクト TASK にありません。指定できる値: 未対応, 処理中, 完了');
    assert.ok(!requests.some((request) => request.method === 'POST'));

    const missing = await call('create_issue', { project: 'TASK' });
    assert.equal(missing.text, '引数エラー: 必須の引数がありません: summary');

    const extra = await call('get_issue', { issue: 'TASK-1', colour: 'red' });
    assert.equal(extra.text, '引数エラー: 不明な引数です: colour。指定できる引数: issue');

    const notFound = await call('delete_issue', { issue: 'TASK-404' });
    assert.deepEqual(notFound, { text: 'エラー (404 NOT_FOUND): 課題が見つかりません', isError: true });

    const stranger = await call('create_issue', { project: 'TASK', summary: 'x', assignee: 'nobody' });
    assert.ok(stranger.isError && stranger.text.includes('ユーザー「nobody」が見つかりません'));

    // An object is no name: it is not the user whose name is empty.
    const shaped = await call('create_issue', { project: 'TASK', summary: 'x', assignee: {} });
    assert.deepEqual(shaped, { text: '引数エラー: assignee には名前か ID を指定してください', isError: true });
  });
});

describe('MCP list arguments', () => {
  it('requires integer ids and accepts fractional estimates', async () => {
    const { call, requests } = connect();
    for (const assignee of [2.5, '9007199254740993', '  ']) {
      const result = await call('create_issue', { project: 'TASK', summary: 'x', assignee });
      assert.equal(result.isError, true, result.text);
    }
    assert.equal(requests.length, 0);
    const created = await call('create_issue', { project: 'TASK', summary: 'x', estimated_hours: 1.5 });
    assert.equal(created.isError, false, created.text);
    assert.deepEqual(requests.at(-1)?.body, { summary: 'x', estimated_hours: 1.5 });
  });

  it('refuses malformed list entries before calling the API', async () => {
    const { call, requests } = connect();
    const batch = await call('create_issues', { project: 'TASK', issues: [{ summary: 'x' }, null] });
    assert.ok(batch.isError && batch.text.includes('引数エラー'), batch.text);
    for (const status of [{ id: 4 }, false]) {
      const filter = await call('list_issues', { project: 'TASK', status });
      assert.ok(filter.isError && filter.text.includes('引数エラー'), filter.text);
    }
    assert.deepEqual(requests, []);
  });

  it('refuses a list longer than the limit before looking any name up, and resolves me once', async () => {
    const { call, requests } = connect();
    const tooMany = await call('create_issue', { project: 'TASK', summary: '件名', notify: Array(101).fill('me') });
    assert.equal(tooMany.isError, true);
    assert.ok(tooMany.text.includes('100件まで'), tooMany.text);
    assert.equal(requests.filter((r) => r.path === '/api/auth/me').length, 0);

    const many = await call('create_issue', { project: 'TASK', summary: '件名', notify: Array(100).fill('me') });
    assert.equal(many.isError, false, many.text);
    assert.equal(requests.filter((r) => r.path === '/api/auth/me').length, 1);
  });
});
