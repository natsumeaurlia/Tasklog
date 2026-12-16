import { afterAll, describe, it, setSystemTime } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { flagOn, parseArgs } from '../../cli/src/args.ts';
import { ConnectionError, fetchFrom, httpTransport } from '../../cli/src/http.ts';
import type { Connection, Io } from '../../cli/src/io.ts';
import { main } from '../../cli/src/main.ts';
import { describe as describeValue, displayWidth, renderTable } from '../../cli/src/output.ts';
import type { ApiRequest, ApiResponse } from '../../spec/client.ts';
import { OPERATIONS } from '../../spec/operations.ts';
import { VERSION } from '../../spec/version.ts';

const DEVICE_CODE_FOR_REDIRECT = 'e'.repeat(64);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-cli-test-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const PROJECT = {
  project: { id: 1, project_key: 'TASK' },
  statuses: [
    { id: 1, name: '未対応' },
    { id: 4, name: '完了' },
  ],
  issueTypes: [{ id: 11, name: 'バグ' }],
  categories: [{ id: 3, name: 'フロントエンド' }],
  milestones: [],
};

interface Run {
  code: number;
  out: string;
  err: string;
  requests: ApiRequest[];
  connections: Connection[];
  /** The pages the command opened in the browser. */
  opened: string[];
  /** Every sleep duration requested by the command, in milliseconds. */
  slept: number[];
}

interface RunOptions {
  env?: Record<string, string>;
  input?: string;
  interactive?: boolean;
  /** Answers to the questions the command asks, in order. */
  answers?: string[];
  respond?: (request: ApiRequest) => ApiResponse | undefined;
  /** Stands in for waiting, such as between polls; by default the wait is over at once. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock the command reads; by default one that only the sleeps move forward. */
  now?: () => number;
  /** Stands in for opening the browser, after the page is recorded as opened. */
  openBrowser?: (url: string) => Promise<boolean>;
}

/** Runs the CLI against a stand-in server, with the terminal and the config file under the control of the test. */
async function run(argv: string[], options: RunOptions = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const requests: ApiRequest[] = [];
  const connections: Connection[] = [];
  const opened: string[] = [];
  const slept: number[] = [];
  const answers = [...(options.answers ?? [])];
  let clock = 0;
  const io: Io = {
    env: {
      TASKLOG_CONFIG: path.join(scratch, 'config.json'),
      TASKLOG_URL: 'https://tasklog.test',
      TASKLOG_API_KEY: 'pk_test',
      ...options.env,
    },
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    interactive: options.interactive ?? false,
    readInput: () => Promise.resolve(options.input ?? ''),
    async *inputLines() {
      yield* (options.input ?? '').split('\n');
    },
    ask: () => Promise.resolve(answers.shift() ?? ''),
    connect(connection) {
      connections.push(connection);
      return (request) => {
        requests.push(request);
        const route = `${request.method} ${request.path}`;
        const answer =
          options.respond?.(request) ??
          (route === 'GET /api/projects/TASK' ? { status: 200, data: PROJECT } : undefined) ??
          (route === 'GET /api/auth/me'
            ? { status: 200, data: { user: { id: 1, user_id: 'admin', name: '管理者 太郎', role: 'admin', api_key: 'pk_test' } } }
            : undefined);
        return Promise.resolve(answer ?? { status: 200, data: { ok: true } });
      };
    },
    fetch: () => Promise.reject(new Error('This test downloads nothing')),
    run: () => {
      throw new Error('This test runs no program');
    },
    openBrowser(url) {
      opened.push(url);
      return options.openBrowser ? options.openBrowser(url) : Promise.resolve(true);
    },
    sleep(ms) {
      slept.push(ms);
      clock += ms;
      return options.sleep ? options.sleep(ms) : Promise.resolve();
    },
    now: options.now ?? (() => clock),
  };
  const code = await main(argv, io);
  return { code, out: out.join('\n'), err: err.join('\n'), requests, connections, opened, slept };
}

const ISSUES = {
  issues: [
    {
      issue_key: 'TASK-2',
      issue_type_name: 'バグ',
      status_name: '未対応',
      priority_id: 2,
      assignee_name: '佐藤 花子',
      due_date: '2026-12-20',
      summary: 'ログインできない',
    },
    {
      issue_key: 'TASK-1',
      issue_type_name: 'タスク',
      status_name: '完了',
      priority_id: 3,
      assignee_name: null,
      due_date: '',
      summary: 'README を書く',
    },
  ],
  total: 40,
};
const listIssues = (request: ApiRequest) => (request.path === '/api/projects/TASK/issues' ? { status: 200, data: ISSUES } : undefined);

describe('tasklog CLI: command line', () => {
  it('parses long, short, inline, negated and repeated flags', () => {
    const specs = [{ name: 'project', short: 'p' }, { name: 'issue-type' }, { name: 'active', boolean: true }, { name: 'tags' }];
    const parsed = parseArgs(
      ['list', '-p', 'TASK', '--issue_type=バグ', '--no-active', '--tags', 'a', '--tags', 'b', '-', '--', '--literal'],
      specs
    );
    assert.deepEqual(parsed.positionals, ['list', '-', '--literal']);
    assert.deepEqual(Object.fromEntries(parsed.flags), { project: ['TASK'], 'issue-type': ['バグ'], active: [false], tags: ['a', 'b'] });
    // A value that starts with a dash is still the value of the flag before it.
    assert.deepEqual(parseArgs(['--tags', '-1'], specs).flags.get('tags'), ['-1']);
    // Default mode preserves existing flag parsing behavior.
    assert.equal(flagOn(parseArgs(['--active=yes'], specs), 'active'), false);
    assert.equal(flagOn(parseArgs(['--active=false'], specs), 'active'), false);
    assert.equal(flagOn(parseArgs(['--active=true'], specs), 'active'), true);
    // Strict mode used by subcommands such as `import backlog`.
    assert.deepEqual(parseArgs(['--active=true'], specs, { strict: true }).flags.get('active'), [true]);
    assert.deepEqual(parseArgs(['--active=false'], specs, { strict: true }).flags.get('active'), [false]);
    assert.deepEqual(parseArgs(['--active=1'], specs, { strict: true }).flags.get('active'), [true]);
    assert.deepEqual(parseArgs(['--active=0'], specs, { strict: true }).flags.get('active'), [false]);
    assert.throws(() => parseArgs(['--active=yes'], specs, { strict: true }), /--active には true または false を指定してください/);
    assert.throws(() => parseArgs(['--tags', '--active'], specs, { strict: true }), /--tags には値が必要です/);
    assert.deepEqual(parseArgs(['--tags', '-1'], specs, { strict: true }).flags.get('tags'), ['-1']);
    assert.throws(() => parseArgs(['--nope'], specs), /不明なオプションです: --nope/);
    assert.throws(() => parseArgs(['--no-tags'], specs), /不明なオプションです: --no-tags/);
    assert.throws(() => parseArgs(['--tags'], specs), /--tags には値が必要です/);
  });

  it('prints help for the tool, a noun and a command without contacting the server', async () => {
    const overview = await run([]);
    assert.equal(overview.code, 0);
    assert.ok(overview.out.includes('tasklog <コマンド>'));
    for (const noun of ['issue', 'wiki', 'repo', 'auth', 'api', 'mcp', 'import'])
      assert.ok(new RegExp(`^  ${noun}\\s`, 'm').test(overview.out), noun);

    const noun = await run(['issue', '--help']);
    assert.ok(/^ {2}create\s+課題を登録する$/m.test(noun.out));

    const command = await run(['issue', 'create', '--help']);
    assert.ok(command.out.includes('tasklog issue create [-p <project>] [オプション]'));
    assert.ok(/--issue-type <名前\|ID>\s+種別/.test(command.out));
    assert.ok(/--summary <文字列>\s+件名（必須）/.test(command.out));
    assert.ok(command.out.includes('API: POST /api/projects/{project}/issues'));
    assert.ok((await run(['project', 'edit', '--help'])).out.includes('--[no-]archived'));

    const group = [await run(['issue', 'checklist']), await run(['issue', 'checklist', '--help'])];
    for (const help of group) assert.ok(/^ {2}add-item\s+チェックリストに項目を追加する$/m.test(help.out), help.err);

    assert.equal((await run(['--version'])).out, VERSION);
    assert.deepEqual(
      [overview, noun, command, ...group].flatMap((result) => result.requests),
      []
    );
  });

  it('has help for every command of the catalogue', async () => {
    for (const op of OPERATIONS) {
      if (!op.cli) continue;
      const help = await run([...op.cli.split(' '), '--help']);
      assert.equal(help.code, 0, op.cli);
      assert.ok(help.out.startsWith(op.summary), op.cli);
    }
  });

  it('explains what is wrong with a command line and exits with 2', async () => {
    const cases: [string[], RegExp][] = [
      [['nonsense'], /不明なコマンドです: nonsense/],
      [['issue', 'frobnicate'], /不明なサブコマンドです: issue frobnicate。課題のサブコマンド: .*list/],
      [
        ['issue', 'checklist', 'frobnicate'],
        /不明なサブコマンドです: issue checklist frobnicate。issue checklistのサブコマンド: add \/ edit/,
      ],
      [['issue', 'list', '--colour', 'red'], /不明なオプションです: --colour/],
      [['issue', 'list'], /プロジェクトを -p で指定してください/],
      [['issue', 'view'], /必須の引数がありません: issue/],
      [['issue', 'view', 'TASK-1', 'TASK-2'], /引数が多すぎます: TASK-2/],
      [['issue', 'create', '-p', 'TASK'], /必須の引数がありません: summary/],
      [['issue', 'create', '-p', 'TASK', '--summary', 'x', '--estimated-hours', 'many'], /estimated_hours には数値を指定してください/],
      [['issue', 'edit', 'TASK-1', '--status', '保留'], /状態「保留」はプロジェクト TASK にありません。指定できる値: 未対応, 完了/],
      [['auth', 'whoami'], /不明なサブコマンドです: auth whoami/],
    ];
    for (const [argv, message] of cases) {
      const result = await run(argv);
      assert.equal(result.code, 2, argv.join(' '));
      assert.match(result.err, message);
      assert.equal(result.out, '');
      assert.ok(!result.requests.some((request) => request.method !== 'GET'), argv.join(' '));
    }
  });

  it('needs a server and a key, from the environment or from the saved login', async () => {
    const none = await run(['project', 'list'], { env: { TASKLOG_URL: '', TASKLOG_API_KEY: '' } });
    assert.equal(none.code, 2);
    assert.match(none.err, /接続先が設定されていません/);

    const used = await run(['project', 'list'], { env: { TASKLOG_URL: 'https://tasklog.test/' } });
    assert.deepEqual(used.connections, [{ url: 'https://tasklog.test', apiKey: 'pk_test' }]);
  });
});

describe('tasklog CLI: commands', () => {
  it('lists issues as a table, with names turned into ids for the API', async () => {
    const result = await run(
      [
        'issue',
        'list',
        '-p',
        'TASK',
        '--status',
        '未対応',
        '--status',
        '完了',
        '--assignee',
        'me',
        '--category',
        'フロントエンド',
        '--limit',
        '2',
      ],
      {
        respond: listIssues,
      }
    );
    assert.equal(result.code, 0);
    assert.deepEqual(result.requests.at(-1), {
      method: 'GET',
      path: '/api/projects/TASK/issues',
      query: { statusId: '1,4', assigneeId: '1', categoryId: '3', limit: '2' },
      body: undefined,
    });
    assert.deepEqual(result.out.split('\n'), [
      'ISSUE_KEY  ISSUE_TYPE_NAME  STATUS_NAME  PRIORITY_ID  ASSIGNEE_NAME  DUE_DATE    SUMMARY',
      'TASK-2     バグ             未対応       2            佐藤 花子      2026-12-20  ログインできない',
      'TASK-1     タスク           完了         3                                       README を書く',
    ]);
    assert.equal(result.err, '全 40 件のうち 2 件を表示しています');
  });

  it('takes the project from -p, from a leading argument, or from the default', async () => {
    const paths = async (argv: string[], env: Record<string, string> = {}) =>
      (await run(argv, { env, respond: listIssues })).requests.map((request) => request.path);
    assert.deepEqual(await paths(['issue', 'list', 'TASK']), ['/api/projects/TASK/issues']);
    assert.deepEqual(await paths(['issue', 'list'], { TASKLOG_PROJECT: 'TASK' }), ['/api/projects/TASK/issues']);
    assert.deepEqual(await paths(['wiki', 'view', 'TASK', '設計/認証']), [
      '/api/projects/TASK/wikis/%E8%A8%AD%E8%A8%88%2F%E8%AA%8D%E8%A8%BC',
    ]);
    assert.deepEqual(await paths(['wiki', 'view', 'Home', '-p', 'WEB'], { TASKLOG_PROJECT: 'TASK' }), ['/api/projects/WEB/wikis/Home']);
    assert.deepEqual(await paths(['repo', 'edit', '7', '--no-auto-close-issues'], { TASKLOG_PROJECT: 'TASK' }), [
      '/api/projects/TASK/git/repos/7',
    ]);
  });

  it('takes the files of a share link only through --files', async () => {
    const env = { TASKLOG_PROJECT: 'TASK' };
    for (const [argv, message] of [
      [['file', 'share', '1', '2'], /引数が多すぎます: 2/],
      [['file', 'share', '5'], /必須の引数がありません: files/],
    ] as const) {
      const result = await run([...argv], { env });
      assert.deepEqual([result.code, result.requests], [2, []], argv.join(' '));
      assert.match(result.err, message);
    }
    const shared = await run(['file', 'share', '--files', '1,2'], { env });
    assert.deepEqual(
      [shared.code, shared.requests],
      [0, [{ method: 'POST', path: '/api/projects/TASK/files/shares', query: {}, body: { attachment_ids: [1, 2] } }]]
    );
  });

  it('prints JSON, whole or reduced to the chosen fields', async () => {
    const whole = await run(['issue', 'list', '-p', 'TASK', '--json'], { respond: listIssues });
    assert.deepEqual(JSON.parse(whole.out), ISSUES);

    const reduced = await run(['issue', 'list', '-p', 'TASK', '--json', '--fields', 'issue_key,summary'], { respond: listIssues });
    assert.deepEqual(JSON.parse(reduced.out).issues[0], { issue_key: 'TASK-2', summary: 'ログインできない' });
    assert.equal(JSON.parse(reduced.out).total, 40);

    const table = await run(['issue', 'list', '-p', 'TASK', '--fields', 'summary,issue_key'], { respond: listIssues });
    assert.equal(table.out.split('\n')[0], 'SUMMARY           ISSUE_KEY');

    const empty = await run(['issue', 'list', '-p', 'TASK'], { respond: () => ({ status: 200, data: { issues: [], total: 0 } }) });
    assert.deepEqual([empty.code, empty.out, empty.err], [0, '', '該当するデータはありません']);
  });

  it('sends typed values, and reads long text from standard input', async () => {
    const created = await run(
      [
        'issue',
        'create',
        '-p',
        'TASK',
        '--summary',
        'ログインできない',
        '--issue-type',
        'バグ',
        '--priority',
        'high',
        '--estimated-hours',
        '2.5',
        '--description',
        '-',
      ],
      {
        input: '再現手順\n1. 開く\n',
        respond: (request) => (request.method === 'POST' ? { status: 201, data: { issue: { issue_key: 'TASK-3' } } } : undefined),
      }
    );
    assert.equal(created.code, 0);
    assert.deepEqual(created.requests.at(-1)!.body, {
      summary: 'ログインできない',
      description: '再現手順\n1. 開く',
      issue_type_id: 11,
      priority_id: 2,
      estimated_hours: 2.5,
    });
    assert.equal(created.out, 'issue:\n  issue_key: TASK-3');

    const edited = await run(['project', 'edit', 'TASK', '--no-wiki-enabled', '--archived', '--name=新しい名前']);
    assert.deepEqual(edited.requests.at(-1)!.body, { name: '新しい名前', wiki_enabled: false, archived: true });

    const hook = await run([
      'webhook',
      'add',
      '-p',
      'TASK',
      '--name',
      'CI',
      '--url',
      'https://ci.test/hook',
      '--events',
      'issue.created,issue.updated',
    ]);
    assert.deepEqual(hook.requests.at(-1)!.body, { name: 'CI', url: 'https://ci.test/hook', events: ['issue.created', 'issue.updated'] });
  });

  it('does not show the API key of the caller', async () => {
    const me = await run(['user', 'me', '--json']);
    assert.equal(JSON.parse(me.out).user.user_id, 'admin');
    assert.ok(!me.out.includes('pk_test'));
  });

  it('deletes only when told to: with --yes, or after a yes at the terminal', async () => {
    const refused = await run(['issue', 'delete', 'TASK-1']);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /元に戻せません。実行するには --yes を付けてください/);
    assert.deepEqual(refused.requests, []);

    const declined = await run(['issue', 'delete', 'TASK-1'], { interactive: true, answers: ['n'] });
    assert.deepEqual([declined.code, declined.err, declined.requests.length], [1, '中止しました', 0]);

    const confirmed = await run(['issue', 'delete', 'TASK-1'], { interactive: true, answers: ['y'] });
    const forced = await run(['issue', 'delete', 'TASK-1', '--yes']);
    for (const result of [confirmed, forced]) {
      assert.equal(result.code, 0);
      assert.deepEqual(result.requests, [{ method: 'DELETE', path: '/api/issues/TASK-1', query: {}, body: undefined }]);
    }
  });

  it('exits with 1 and the message of the server when the API refuses', async () => {
    const result = await run(['issue', 'view', 'TASK-404'], {
      respond: () => ({ status: 404, data: { error: { code: 'NOT_FOUND', message: '課題が見つかりません' } } }),
    });
    assert.deepEqual([result.code, result.out, result.err], [1, '', 'エラー: 課題が見つかりません（404 NOT_FOUND）']);
  });

  it('stops before writing when a name resolves to a malformed id', async () => {
    const result = await run(['issue', 'create', 'TASK', '--summary', '件名', '--status', '完了'], {
      respond: () => ({ status: 200, data: { ...PROJECT, statuses: [{ id: '4', name: '完了' }] } }),
    });
    assert.equal(result.code, 1, result.err);
    assert.match(result.err, /INVALID_RESPONSE/);
    assert.deepEqual(
      result.requests.map((request) => request.method),
      ['GET']
    );
  });

  it('refuses a non-object JSON body before sending a request', async () => {
    const body = await run(['api', '/api/projects', '--input', '-'], { input: '[1, 2]' });
    assert.deepEqual([body.code, body.requests], [2, []]);
  });

  it('rejects malformed config even when the project is supplied', async () => {
    const file = path.join(scratch, 'invalid-config.json');
    for (const data of [{ project: { name: 'TASK' } }, []]) {
      fs.writeFileSync(file, JSON.stringify(data));
      const config = await run(['issue', 'list', 'TASK'], { env: { TASKLOG_CONFIG: file } });
      assert.deepEqual([config.code, config.requests], [2, []]);
    }
  });

  it('keeps the complete upload response in JSON output and rejects an invalid issue before uploading', async () => {
    const file = path.join(scratch, 'example.txt');
    fs.writeFileSync(file, 'example');
    const args = ['file', 'upload', file, '--issue', 'TASK-1', '--json'];
    const invalid = await run(args, { respond: () => ({ status: 200, data: { issue: { project_key: 'TASK' } } }) });
    assert.equal(invalid.code, 1);
    assert.deepEqual(
      invalid.requests.map((request) => request.method),
      ['GET']
    );

    const data = { attachment: { id: 5, filename: 'example.txt', size_bytes: 7 }, extra: true };
    const uploaded = await run(args, {
      respond: ({ method }) =>
        method === 'GET' ? { status: 200, data: { issue: { id: 1, project_key: 'TASK' } } } : { status: 201, data },
    });
    assert.equal(uploaded.code, 0, uploaded.err);
    assert.equal(uploaded.requests.at(-1)?.body?.issue_id, 1);
    assert.deepEqual(JSON.parse(uploaded.out), data);
  });

  it('reports the saved, unconfirmed and unsent files when one upload cannot be confirmed', async () => {
    const files = ['a', 'b', 'c'].map((name) => {
      const file = path.join(scratch, `${name}.txt`);
      fs.writeFileSync(file, name);
      return file;
    });
    const args = ['file', 'upload', '-p', 'TASK', ...files, '--json'];
    const respond = (request: ApiRequest) =>
      request.path.endsWith('/files/upload')
        ? { status: 201, data: { attachment: request.body?.filename === 'b.txt' ? null : { id: 5, filename: 'a.txt' } } }
        : undefined;
    const partial = await run(args, { respond });
    assert.equal(partial.code, 1);
    assert.equal(partial.requests.length, 2);
    assert.deepEqual(JSON.parse(partial.out), {
      uploaded: [{ attachment: { id: 5, filename: 'a.txt' } }],
      unconfirmed: files[1],
      not_sent: [files[2]],
    });
    assert.match(partial.err, /未送信のファイル: .*c\.txt/);

    const text = await run(['file', 'upload', '-p', 'TASK', ...files], { respond });
    assert.equal(text.code, 1);
    assert.equal(text.out, 'アップロードしました: a.txt（ID 5）');
    assert.match(text.err, /b\.txt/);
  });

  it('calls any endpoint with tasklog api', async () => {
    const read = await run(['api', 'projects/TASK/issues?sort=updated', '-f', 'statusId=not_closed'], { respond: listIssues });
    assert.deepEqual(read.requests, [
      { method: 'GET', path: '/api/projects/TASK/issues', query: { sort: 'updated', statusId: 'not_closed' } },
    ]);
    assert.deepEqual(JSON.parse(read.out), ISSUES);

    const write = await run([
      'api',
      '-X',
      'patch',
      '/api/issues/TASK-1',
      '-F',
      'status_id=4',
      '-F',
      'notify_user_ids=[1,2]',
      '-f',
      'comment=4',
    ]);
    assert.deepEqual(write.requests, [
      { method: 'PATCH', path: '/api/issues/TASK-1', query: {}, body: { status_id: 4, notify_user_ids: [1, 2], comment: '4' } },
    ]);

    const piped = await run(['api', '/api/projects', '--input', '-', '-f', 'name=上書き'], { input: '{"name":"元","project_key":"NEW"}' });
    assert.deepEqual(piped.requests, [{ method: 'POST', path: '/api/projects', query: {}, body: { name: '上書き', project_key: 'NEW' } }]);

    const failed = await run(['api', '/api/nope'], {
      respond: () => ({ status: 404, data: { error: { code: 'NOT_FOUND', message: 'なし' } } }),
    });
    assert.equal(failed.code, 1);
    assert.equal(JSON.parse(failed.err).error.code, 'NOT_FOUND');
    assert.equal((await run(['api', '-X', 'TRACE', '/api/health'])).code, 2);
  });
});

describe('tasklog CLI: login', () => {
  const env = { TASKLOG_CONFIG: path.join(scratch, 'login', 'config.json'), TASKLOG_URL: '', TASKLOG_API_KEY: '' };

  it('does not save a login if the server returns a malformed user', async () => {
    const file = path.join(scratch, 'malformed-user.json');
    const result = await run(['auth', 'login', '--url', 'tasklog.test', '--with-token'], {
      env: { ...env, TASKLOG_CONFIG: file },
      input: 'test-key',
      respond: () => ({ status: 200, data: { user: {} } }),
    });
    assert.equal(result.code, 1);
    assert.equal(fs.existsSync(file), false);
  });

  it('saves a checked key where only its owner can read it, and uses it afterwards', async () => {
    const rejected = await run(['auth', 'login', '--url', 'tasklog.test', '--with-token'], {
      env,
      input: 'pk_wrong\n',
      respond: () => ({ status: 200, data: { user: null } }),
    });
    assert.equal(rejected.code, 2);
    assert.match(rejected.err, /API キーが正しくありません/);
    assert.equal(fs.existsSync(env.TASKLOG_CONFIG), false);

    const login = await run(['auth', 'login', '--url', 'tasklog.test/', '--with-token', '--project', 'TASK'], { env, input: 'pk_saved\n' });
    assert.equal(login.code, 0);
    assert.deepEqual(login.connections, [{ url: 'https://tasklog.test', apiKey: 'pk_saved' }]);
    assert.ok(login.out.includes('https://tasklog.test に 管理者 太郎（admin）としてログインしました'));
    assert.deepEqual(JSON.parse(fs.readFileSync(env.TASKLOG_CONFIG, 'utf8')), {
      url: 'https://tasklog.test',
      apiKey: 'pk_saved',
      project: 'TASK',
    });
    if (process.platform !== 'win32') assert.equal(fs.statSync(env.TASKLOG_CONFIG).mode & 0o777, 0o600);

    const later = await run(['issue', 'list'], { env, respond: listIssues });
    assert.deepEqual(later.connections, [{ url: 'https://tasklog.test', apiKey: 'pk_saved' }]);
    assert.equal(later.requests.at(-1)!.path, '/api/projects/TASK/issues');

    // The environment wins over the saved login.
    const overridden = await run(['issue', 'list'], {
      env: { ...env, TASKLOG_API_KEY: 'pk_env', TASKLOG_PROJECT: 'WEB' },
      respond: listIssues,
    });
    assert.deepEqual(overridden.connections, [{ url: 'https://tasklog.test', apiKey: 'pk_env' }]);

    const status = await run(['auth', 'status'], { env });
    assert.equal(status.code, 0);
    assert.ok(status.out.includes('URL: https://tasklog.test'));
    assert.ok(status.out.includes('既定のプロジェクト: TASK'));
    assert.ok(!status.out.includes('pk_saved'));
  });

  it('asks at the terminal, and refuses to guess when there is none', async () => {
    const piped = await run(['auth', 'login', '--url', 'https://tasklog.test'], { env });
    assert.equal(piped.code, 2);
    assert.match(piped.err, /--with-token/);

    // A server older than browser sign-in answers 404, and the terminal asks for the key instead.
    const typed = await run(['auth', 'login'], {
      env: { ...env, TASKLOG_CONFIG: path.join(scratch, 'typed.json') },
      interactive: true,
      answers: ['http://localhost:8787', 'pk_typed'],
      respond: (request) =>
        request.path === '/api/cli-auth/requests' ? { status: 404, data: { error: { code: 'NOT_FOUND', message: 'なし' } } } : undefined,
    });
    assert.equal(typed.code, 0);
    assert.match(typed.err, /ブラウザでのログインに対応していません/);
    assert.ok(!typed.err.includes('暗号化されません'));
    assert.deepEqual(typed.connections.at(-1), { url: 'http://localhost:8787', apiKey: 'pk_typed' });
  });

  it('forgets the login on logout', async () => {
    assert.equal((await run(['auth', 'logout'], { env })).code, 0);
    assert.equal(fs.existsSync(env.TASKLOG_CONFIG), false);
    const status = await run(['auth', 'status'], { env });
    assert.deepEqual([status.code, status.err], [1, 'ログインしていません。tasklog auth login を実行してください']);
  });

  const DEVICE_CODE = 'd'.repeat(64);
  const fresh = (name: string) => ({ ...env, TASKLOG_CONFIG: path.join(scratch, 'browser', `${name}.json`) });
  const APPROVED = {
    status: 'approved',
    api_key: 'pk_browser',
    expires_at: '2027-03-08 12:00:00',
    user: { user_id: 'admin', name: '管理者 太郎' },
  };

  function browserServer(polls: Record<string, unknown>[], start: Record<string, unknown> = {}) {
    const queue = [...polls];
    return (request: ApiRequest): ApiResponse | undefined => {
      if (request.path === '/api/cli-auth/requests') {
        return {
          status: 201,
          data: {
            device_code: DEVICE_CODE,
            user_code: 'WDJB-MJHT',
            verification_path: '/cli-auth?code=WDJB-MJHT',
            expires_in: 600,
            interval: 3,
            ...start,
          },
        };
      }
      if (request.path === '/api/cli-auth/token') return { status: 200, data: queue.shift() ?? { status: 'pending' } };
      return undefined;
    };
  }

  it('signs in via browser, preserves concurrent project edits, skips browser over SSH, and refuses unsafe URLs', async () => {
    const file = fresh('approved');
    fs.mkdirSync(path.dirname(file.TASKLOG_CONFIG), { recursive: true });
    fs.writeFileSync(file.TASKLOG_CONFIG, JSON.stringify({ url: 'https://tasklog.test', apiKey: 'pk_old', project: 'OLD' }));
    const server = browserServer([{ status: 'pending' }, APPROVED]);
    const login = await run(['auth', 'login', '--url', 'https://tasklog.test'], {
      env: file,
      interactive: true,
      respond: (req) => {
        if (req.path === '/api/cli-auth/token') {
          fs.writeFileSync(file.TASKLOG_CONFIG, JSON.stringify({ url: 'https://tasklog.test', apiKey: 'pk_other', project: 'NEW' }));
        }
        return server(req);
      },
    });
    assert.equal(login.code, 0, login.err);
    assert.deepEqual(login.opened, ['https://tasklog.test/cli-auth?code=WDJB-MJHT']);
    assert.ok(login.err.includes('確認コード: WDJB-MJHT') && !login.out.includes(DEVICE_CODE) && !login.err.includes(DEVICE_CODE));
    assert.ok(login.out.includes('API キーの有効期限: 2027-03-08'));
    assert.deepEqual(JSON.parse(fs.readFileSync(file.TASKLOG_CONFIG, 'utf8')), {
      url: 'https://tasklog.test',
      apiKey: 'pk_browser',
      project: 'NEW',
    });
    assert.ok(login.requests[0].signal, 'the start request can be given up on');

    // A login to another server that saved during the wait does not hand its project to this one.
    fs.writeFileSync(file.TASKLOG_CONFIG, JSON.stringify({ url: 'https://tasklog.test', apiKey: 'pk_old', project: 'OLD' }));
    const elsewhere = await run(['auth', 'login', '--url', 'https://tasklog.test'], {
      env: file,
      interactive: true,
      respond: (req) => {
        if (req.path === '/api/cli-auth/token') {
          fs.writeFileSync(file.TASKLOG_CONFIG, JSON.stringify({ url: 'https://other.test', apiKey: 'pk_other', project: 'THEIRS' }));
        }
        return browserServer([APPROVED])(req);
      },
    });
    assert.equal(elsewhere.code, 0, elsewhere.err);
    assert.equal(JSON.parse(fs.readFileSync(file.TASKLOG_CONFIG, 'utf8')).project, 'OLD');

    const ssh = await run(['auth', 'login', '--url', 'http://tasklog.test'], {
      env: { ...fresh('ssh'), SSH_TTY: '/dev/pts/0' },
      interactive: true,
      respond: browserServer([APPROVED]),
    });
    assert.equal(ssh.code, 0);
    assert.match(ssh.err, /この接続は暗号化されません/);
    assert.deepEqual(ssh.opened, []);

    for (const targetPath of [
      'https://evil.example/cli-auth?code=WDJB-MJHT',
      '/other',
      '/cli-auth/evil?code=WDJB-MJHT',
      '/cli-auth?code=ZZZZ-ZZZZ',
      '/cli-auth?code=WDJB-MJHT#frag',
      'https://user:pw@tasklog.test/cli-auth?code=WDJB-MJHT',
    ]) {
      const bad = await run(['auth', 'login', '--url', 'https://tasklog.test'], {
        env: fresh('elsewhere'),
        interactive: true,
        respond: browserServer([APPROVED], { verification_path: targetPath }),
      });
      assert.equal(bad.code, 1, targetPath);
      assert.deepEqual(bad.opened, []);
      assert.ok(!bad.err.includes('pw') && !bad.err.includes('evil.example'), bad.err);
    }
    const ctrl = await run(['auth', 'login', '--url', 'https://tasklog.test'], {
      env: fresh('elsewhere'),
      interactive: true,
      respond: browserServer([APPROVED], { user_code: 'WDJB-\x1b[31m' }),
    });
    assert.deepEqual([ctrl.code, ctrl.opened], [1, []]);
  });

  it('handles browser denial, expiry, 429 Retry-After backoff, and deadline cap', async () => {
    const lapsed = (respond: (request: ApiRequest) => ApiResponse | undefined, extra: Partial<RunOptions> = {}) =>
      run(['auth', 'login', '--url', 'https://tasklog.test'], { env: fresh('ended'), interactive: true, respond, ...extra });

    const denied = await lapsed(browserServer([{ status: 'denied' }]));
    assert.deepEqual([denied.code, denied.err.split('\n').at(-1)], [1, 'エラー: ブラウザで拒否されました']);
    assert.match((await lapsed(browserServer([{ status: 'expired' }]))).err, /時間切れです/);
    assert.match((await lapsed(browserServer([{ status: 'approved', api_key: '' }]))).err, /正しい認証応答/);

    let limited = true;
    const retried = await lapsed((req) => {
      if (req.path === '/api/cli-auth/token' && limited) {
        limited = false;
        return { status: 429, data: { error: { code: 'RATE_LIMITED', message: '待って' } }, retryAfter: 5 };
      }
      return browserServer([APPROVED])(req);
    });
    assert.equal(retried.code, 0, retried.err);
    assert.deepEqual(retried.slept, [3000, 5000]);
    fs.rmSync(fresh('ended').TASKLOG_CONFIG, { force: true });

    const tooLong = await lapsed((req) =>
      req.path === '/api/cli-auth/token'
        ? { status: 429, data: { error: { code: 'RATE_LIMITED', message: '待って' } }, retryAfter: 900 }
        : browserServer([], { expires_in: 10 })(req)
    );
    assert.deepEqual([tooLong.code, tooLong.slept], [1, [3000]]);

    let clock = 0;
    const sentAt: number[] = [];
    const server = browserServer([], { expires_in: 2, interval: 1 });
    const timedOut = await lapsed(
      (req) => {
        if (req.path === '/api/cli-auth/token') {
          sentAt.push(clock);
          clock += 1200;
        }
        return server(req);
      },
      {
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
      }
    );
    assert.deepEqual([timedOut.code, sentAt], [1, [1000]]);

    // System suspend freezes monotonic time while wall clock advances past expires_in (during sleep or during a poll):
    // polling stops and even an approved response arriving past wall-clock expiry is rejected.
    const realDateNow = Date.now;
    let wall = 10_000;
    Date.now = () => wall;
    try {
      const suspended = await lapsed(server, {
        sleep: async () => {
          wall += 5000;
        },
        now: () => 0,
      });
      assert.equal(suspended.code, 1);
      assert.deepEqual(
        suspended.requests.map((r) => r.path),
        ['/api/cli-auth/requests']
      );

      wall = 10_000;
      const lateApprove = browserServer([APPROVED], { expires_in: 2, interval: 1 });
      const jumpedDuringPoll = await lapsed(
        (req) => {
          if (req.path === '/api/cli-auth/token') wall += 5000;
          return lateApprove(req);
        },
        { sleep: async () => {}, now: () => 0 }
      );
      assert.equal(jumpedDuringPoll.code, 1);
      assert.match(jumpedDuringPoll.err, /時間切れです/);
      assert.equal(fs.existsSync(fresh('ended').TASKLOG_CONFIG), false);
    } finally {
      Date.now = realDateNow;
    }
  });
});

describe('tasklog CLI: HTTP', () => {
  interface Seen {
    method: string;
    url: string;
    headers: IncomingHttpHeaders;
    body: string;
  }

  async function listen(handle: (seen: Seen) => { status: number; headers?: Record<string, string>; body?: string } | null) {
    const seen: Seen[] = [];
    const server: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        const entry = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
        seen.push(entry);
        const answer = handle(entry);
        if (!answer) return;
        res.writeHead(answer.status, { 'Content-Type': 'application/json', ...answer.headers });
        res.end(answer.body ?? '{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    return {
      url: `http://127.0.0.1:${port}`,
      seen,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    };
  }

  const realIo = (cfgName: string, extra: Partial<Io> = {}): { io: Io; errors: string[] } => {
    const errors: string[] = [];
    return {
      errors,
      io: {
        env: { TASKLOG_CONFIG: path.join(scratch, cfgName, 'config.json'), TASKLOG_URL: '', TASKLOG_API_KEY: '' },
        out: () => {},
        err: (text) => void errors.push(text),
        interactive: false,
        readInput: () => Promise.resolve(''),
        inputLines: async function* () {},
        ask: () => Promise.resolve(''),
        connect: httpTransport,
        fetch: fetchFrom,
        openBrowser: () => Promise.resolve(false),
        sleep: () => Promise.resolve(),
        now: () => performance.now(),
        run: () => {
          throw new Error('This test runs no program');
        },
        ...extra,
      },
    };
  };

  it('sends the operation key even for a request without a JSON body', async () => {
    const server = await listen(({ headers }) => ({
      status: 200,
      body: JSON.stringify({ key: headers['idempotency-key'], type: headers['content-type'] }),
    }));
    try {
      const idempotencyKey = crypto.randomUUID();
      const response = await httpTransport({ url: server.url })({ method: 'DELETE', path: '/link', query: {}, idempotencyKey });
      assert.deepEqual(response.data, { key: idempotencyKey });
    } finally {
      await server.close();
    }
  });

  it('parses Retry-After, refuses URL credentials, follows same-origin redirects, and blocks cross-origin redirects', async () => {
    let retryAfter = '';
    const elsewhere = await listen(() => ({ status: 200 }));
    const server = await listen((seen): { status: number; headers?: Record<string, string>; body?: string } | null => {
      const [pathname, query] = seen.url.split('?');
      if (pathname === '/retry') return { status: 429, headers: { 'Retry-After': retryAfter } };
      if (pathname === '/creds') return { status: 302, headers: { Location: `http://user:pw@${seen.headers.host}/next?sig=secret` } };
      if (pathname === '/moved') return { status: Number(query), headers: { Location: '/landed' } };
      if (pathname === '/hop') return { status: 302, headers: { Location: '/away' } };
      if (pathname === '/away' || pathname === '/api/auth/me') {
        return { status: 307, headers: { Location: `${elsewhere.url}/next?sig=secret#part` } };
      }
      if (pathname === '/loop') return { status: 302, headers: { Location: '/loop' } };
      return { status: 200, body: JSON.stringify({ method: seen.method, body: seen.body }) };
    });
    const send = (method: 'GET' | 'POST', pathname: string, body?: Record<string, unknown>) =>
      httpTransport({ url: server.url, apiKey: 'pk_test' })({ method, path: pathname, query: {}, body });
    try {
      retryAfter = '10';
      assert.equal((await send('POST', '/retry')).retryAfter, 10);
      const at = Date.parse('2026-01-01T00:00:00Z');
      setSystemTime(new Date(at));
      retryAfter = new Date(at + 30_000).toUTCString();
      assert.equal((await send('POST', '/retry')).retryAfter, 30);
      setSystemTime();
      retryAfter = 'soon';
      assert.equal((await send('POST', '/retry')).retryAfter, undefined);

      const noLeak = (err: Error) => /URL に認証情報が含まれています/.test(err.message) && !/pw|secret/.test(err.message);
      await assert.rejects(
        httpTransport({ url: `http://user:pw@${new URL(server.url).host}`, apiKey: 'pk_test' })({
          method: 'GET',
          path: '/next',
          query: {},
        }),
        noLeak
      );
      await assert.rejects(send('GET', '/creds'), noLeak);

      assert.deepEqual((await send('POST', '/moved?302', { a: 1 })).data, { method: 'GET', body: '' });
      assert.deepEqual((await send('POST', '/moved?307', { a: 1 })).data, { method: 'POST', body: '{"a":1}' });
      assert.equal(server.seen.at(-1)!.headers['x-api-key'], 'pk_test');

      await assert.rejects(send('GET', '/hop'), (err: Error) => {
        assert.match(err.message, /別の origin（http:\/\/127\.0\.0\.1:\d+）へ転送されました/);
        return !/secret|part|next/.test(err.message);
      });
      await assert.rejects(send('GET', '/loop'), /redirect count exceeded/);
      await assert.rejects(
        httpTransport({ url: server.url, apiKey: 'pk_example\nother' })({ method: 'GET', path: '/next', query: {} }),
        (err: Error) => err instanceof ConnectionError && /サーバーに接続できません/.test(err.message)
      );

      const { io, errors } = realIo('redirect', { readInput: () => Promise.resolve('pk_secret\n') });
      assert.equal(await main(['auth', 'login', '--url', server.url, '--with-token'], io), 1);
      assert.match(errors.join('\n'), /別の origin/);
      await assert.rejects(
        httpTransport({ url: server.url, apiKey: 'pk_secret' })({ method: 'GET', path: `//${new URL(elsewhere.url).host}/x`, query: {} }),
        /設定したサーバー以外/
      );
      const apiAttack = realIo('api-attack');
      assert.equal(
        await main(['api', `/foo/..//${new URL(elsewhere.url).host}/x`], {
          ...apiAttack.io,
          env: { ...apiAttack.io.env, TASKLOG_URL: server.url, TASKLOG_API_KEY: 'pk_secret' },
        }),
        2
      );
      assert.match(apiAttack.errors.join('\n'), /\/api\/ で始めて/);
      await assert.rejects(
        httpTransport({ url: server.url })({ method: 'POST', path: '/away', query: {}, body: { device_code: DEVICE_CODE_FOR_REDIRECT } }),
        /別の origin/
      );
      assert.deepEqual(elsewhere.seen, []);
    } finally {
      setSystemTime();
      await Promise.all([server.close(), elsewhere.close()]);
    }
  });

  it('aborts a hanging poll once the sign-in expires', async () => {
    const server = await listen((seen) =>
      seen.url === '/api/cli-auth/requests'
        ? {
            status: 201,
            body: JSON.stringify({
              device_code: DEVICE_CODE_FOR_REDIRECT,
              user_code: 'WDJB-MJHT',
              verification_path: '/cli-auth?code=WDJB-MJHT',
              expires_in: 1.5,
              interval: 1,
            }),
          }
        : null
    );
    try {
      const { io, errors } = realIo('hang', { interactive: true });
      const started = performance.now();
      assert.equal(await main(['auth', 'login', '--url', server.url], io), 1);
      const took = performance.now() - started;
      assert.match(errors.join('\n'), /時間切れです/);
      assert.ok(took >= 1400 && took < 3000, `ended after ${Math.round(took)} ms`);
      assert.deepEqual(
        server.seen.map((seen) => seen.url),
        ['/api/cli-auth/requests', '/api/cli-auth/token']
      );
    } finally {
      await server.close();
    }
  }, 10_000);
});

describe('tasklog CLI: MCP over standard input and output', () => {
  it('answers one JSON-RPC message per line and keeps anything else off standard output', async () => {
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      '',
      'not json',
      JSON.stringify([
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/cancelled' },
      ]),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_issues', arguments: { project: 'TASK' } } }),
    ].join('\n');
    const result = await run(['mcp', '--toolsets', 'issue', '--read-only'], { input, respond: listIssues });
    assert.equal(result.code, 0);
    assert.ok(result.err.includes('MCP サーバー'));

    const answers = result.out.split('\n').map((line) => JSON.parse(line));
    const byId = (id: number) => answers.find((answer) => !Array.isArray(answer) && answer.id === id);
    assert.equal(answers.length, 4);
    assert.equal(byId(1).result.serverInfo.version, VERSION);
    assert.ok(answers.some((answer) => answer.error?.code === -32700));
    assert.deepEqual(
      answers.find((answer) => Array.isArray(answer)),
      [{ jsonrpc: '2.0', id: 2, result: {} }]
    );
    assert.equal(JSON.parse(byId(3).result.content[0].text).issues[0].issue_key, 'TASK-2');
  });

  it('rejects a toolset it does not have', async () => {
    const result = await run(['mcp', '--toolsets', 'issue,payroll']);
    assert.equal(result.code, 2);
    assert.match(result.err, /不明なツールセットです: payroll/);
  });
});

describe('tasklog CLI: output', () => {
  it('measures full-width text as two cells a character', () => {
    assert.equal(displayWidth('abc'), 3);
    assert.equal(displayWidth('課題キー'), 8);
    assert.equal(displayWidth('ＡＢ'), 4);
    assert.equal(displayWidth('é'), 1);
  });

  it('aligns table columns, flattens line breaks and shortens long cells', () => {
    const table = renderTable(
      [
        { key: 'TASK-1', title: '複数行の\n件名', tags: ['a', 'b'], nested: { n: 1 } },
        { key: 'P-2', title: 'x'.repeat(80), tags: [], nested: null },
      ],
      ['key', 'title', 'tags', 'nested.n']
    );
    const lines = table.split('\n');
    assert.equal(lines[0], `KEY     TITLE${' '.repeat(57)}TAGS  NESTED.N`);
    assert.equal(lines[1], `TASK-1  複数行の 件名${' '.repeat(49)}a, b  1`);
    assert.equal(lines[2], `P-2     ${'x'.repeat(57)}...`);
    // A column may name an inherited function: it has no text, where an object is written as JSON.
    assert.equal(
      renderTable([{ key: 'A', nested: { n: 1 } }], ['key', 'toString', 'nested']),
      `KEY  TOSTRING  NESTED\nA${' '.repeat(14)}{"n":1}`
    );
  });

  it('prints scalar values and skips unsupported cells without calling their string converters', () => {
    assert.equal(
      renderTable([{ values: [0, false, 12n, null, 'ok'], other: Symbol() }], ['values', 'other']).split('\n')[1],
      '0, false, 12, , ok'
    );
    assert.equal(describeValue(false), 'false');
    assert.equal(describeValue(undefined), '');
  });

  it('describes an answer as indented text and leaves empty values out', () => {
    const text = describeValue({
      issue: { issue_key: 'TASK-1', description: '一行目\n二行目', assignee: null, tags: ['a', 'b'], due_date: '' },
      comments: [
        { id: 1, content: 'はい' },
        { id: 2, content: 'いいえ', stars: [] },
      ],
      total: 0,
    });
    assert.equal(
      text,
      [
        'issue:',
        '  issue_key: TASK-1',
        '  description: |',
        '    一行目',
        '    二行目',
        '  tags: a, b',
        'comments:',
        '  - id: 1',
        '    content: はい',
        '  - id: 2',
        '    content: いいえ',
        'total: 0',
      ].join('\n')
    );
  });
});
