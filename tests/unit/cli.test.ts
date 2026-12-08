import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from '../../cli/src/args.ts';
import { fetchFrom, httpTransport } from '../../cli/src/http.ts';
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
    assert.throws(() => parseArgs(['--nope'], specs), /不明なオプションです: --nope/);
    assert.throws(() => parseArgs(['--no-tags'], specs), /不明なオプションです: --no-tags/);
    assert.throws(() => parseArgs(['--tags'], specs), /--tags には値が必要です/);
  });

  it('prints help for the tool, a noun and a command without contacting the server', async () => {
    const overview = await run([]);
    assert.equal(overview.code, 0);
    assert.ok(overview.out.includes('tasklog <コマンド>'));
    for (const noun of ['issue', 'wiki', 'repo', 'auth', 'api', 'mcp'])
      assert.ok(new RegExp(`^  ${noun}\\s`, 'm').test(overview.out), noun);

    const noun = await run(['issue', '--help']);
    assert.ok(/^ {2}create\s+課題を登録する$/m.test(noun.out));

    const command = await run(['issue', 'create', '--help']);
    assert.ok(command.out.includes('tasklog issue create [-p <project>] [オプション]'));
    assert.ok(/--issue-type <名前\|ID>\s+種別/.test(command.out));
    assert.ok(/--summary <文字列>\s+件名（必須）/.test(command.out));
    assert.ok(command.out.includes('API: POST /api/projects/{project}/issues'));
    assert.ok((await run(['project', 'edit', '--help'])).out.includes('--[no-]archived'));

    assert.equal((await run(['--version'])).out, VERSION);
    assert.deepEqual(
      [overview, noun, command].flatMap((result) => result.requests),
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
      version: 2,
      current: 'tasklog.test',
      profiles: { 'tasklog.test': { url: 'https://tasklog.test', apiKey: 'pk_saved', project: 'TASK' } },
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

  /** A server that starts a sign-in, then answers each poll with the next of `polls`, and `pending` once they run out. */
  function browserServer(polls: Record<string, unknown>[], start: Record<string, unknown> = {}) {
    const queue = [...polls];
    return (request: ApiRequest): ApiResponse | undefined => {
      if (request.path === '/api/cli-auth/requests') {
        const started = {
          device_code: DEVICE_CODE,
          user_code: 'WDJB-MJHT',
          verification_path: '/cli-auth?code=WDJB-MJHT',
          expires_in: 600,
          interval: 3,
        };
        return { status: 201, data: { ...started, ...start } };
      }
      if (request.path === '/api/cli-auth/token') return { status: 200, data: queue.shift() ?? { status: 'pending' } };
      return undefined;
    };
  }
  const APPROVED = {
    status: 'approved',
    api_key: 'pk_browser',
    expires_at: '2027-03-08 12:00:00',
    user: { user_id: 'admin', name: '管理者 太郎' },
  };

  it('signs in by approving in the browser, and saves the key it receives', async () => {
    const login = await run(['auth', 'login', 'https://tasklog.test'], {
      env: fresh('approved'),
      interactive: true,
      respond: browserServer([{ status: 'pending' }, APPROVED]),
    });
    assert.equal(login.code, 0, login.err);
    assert.deepEqual(login.opened, ['https://tasklog.test/cli-auth?code=WDJB-MJHT']);
    assert.ok(login.err.includes('  https://tasklog.test/cli-auth?code=WDJB-MJHT'));
    assert.ok(login.err.includes('確認コード: WDJB-MJHT'));
    assert.deepEqual(login.connections, [{ url: 'https://tasklog.test' }, { url: 'https://tasklog.test', apiKey: 'pk_browser' }]);
    assert.deepEqual(
      login.requests.map((request) => `${request.method} ${request.path}`),
      ['POST /api/cli-auth/requests', 'POST /api/cli-auth/token', 'POST /api/cli-auth/token', 'GET /api/auth/me']
    );
    assert.equal(login.requests[0].body?.client_version, VERSION);
    assert.deepEqual(login.requests[1].body, { device_code: DEVICE_CODE });
    assert.ok(login.out.includes('API キーの有効期限: 2027-03-08'));
    assert.ok(!login.out.includes(DEVICE_CODE) && !login.err.includes(DEVICE_CODE));
    const saved = JSON.parse(fs.readFileSync(fresh('approved').TASKLOG_CONFIG, 'utf8'));
    assert.equal(saved.profiles['tasklog.test'].apiKey, 'pk_browser');
  });

  it('stops when the browser denies, or when the request lapses, and saves nothing', async () => {
    const lapsed = (respond: (request: ApiRequest) => ApiResponse | undefined) =>
      run(['auth', 'login', 'https://tasklog.test'], { env: fresh('ended'), interactive: true, respond });
    const denied = await lapsed(browserServer([{ status: 'denied' }]));
    assert.deepEqual([denied.code, denied.err.split('\n').at(-1)], [1, 'エラー: ブラウザで拒否されました']);

    const expired = await lapsed(browserServer([{ status: 'pending' }, { status: 'expired' }]));
    assert.equal(expired.code, 1);
    assert.match(expired.err, /時間切れです/);

    const gone = await lapsed((request) =>
      request.path === '/api/cli-auth/token'
        ? { status: 404, data: { error: { code: 'CLI_AUTH_NOT_FOUND', message: 'なし' } } }
        : browserServer([])(request)
    );
    assert.equal(gone.code, 1);
    assert.match(gone.err, /時間切れです/);

    // Pending until the request's own lifetime is used up: 6 seconds at 3 seconds a poll. A poll at 6 seconds
    // would find the request lapsed, so the one at 3 seconds is the last.
    const waited = await lapsed(browserServer([], { expires_in: 6 }));
    assert.equal(waited.code, 1);
    assert.match(waited.err, /時間切れです/);
    assert.equal(waited.requests.filter((request) => request.path === '/api/cli-auth/token').length, 1);

    // A request the server limits is tried again after the exact wait it asks for, without an extra interval sleep.
    let limited = true;
    const retried = await lapsed((request) => {
      if (request.path === '/api/cli-auth/token' && limited) {
        limited = false;
        return { status: 429, data: { error: { code: 'RATE_LIMITED', message: '待って' } }, retryAfter: 5 };
      }
      return browserServer([APPROVED])(request);
    });
    assert.equal(retried.code, 0, retried.err);
    assert.deepEqual(retried.slept, [3000, 5000]);
    assert.equal(fs.existsSync(fresh('ended').TASKLOG_CONFIG), true);
    fs.rmSync(fresh('ended').TASKLOG_CONFIG);

    // A Retry-After longer than the remaining lifetime fails immediately instead of sleeping past expiry.
    const tooLong = await lapsed((request) =>
      request.path === '/api/cli-auth/token'
        ? { status: 429, data: { error: { code: 'RATE_LIMITED', message: '待って' } }, retryAfter: 900 }
        : browserServer([], { expires_in: 10 })(request)
    );
    assert.equal(tooLong.code, 1);
    assert.deepEqual(tooLong.slept, [3000]);

    assert.equal((await lapsed(browserServer([{ status: 'denied' }]))).code, 1);
    assert.equal(fs.existsSync(fresh('ended').TASKLOG_CONFIG), false);
  });

  it('stops polling when the time is up, counting the time the answers take', async () => {
    let clock = 0;
    const sentAt: number[] = [];
    const server = browserServer([], { expires_in: 2, interval: 1 });
    const login = await run(['auth', 'login', 'https://tasklog.test'], {
      env: fresh('deadline'),
      interactive: true,
      respond: (request) => {
        if (request.path === '/api/cli-auth/token') {
          sentAt.push(clock);
          clock += 1200;
        }
        return server(request);
      },
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
    });
    assert.equal(login.code, 1);
    assert.match(login.err, /時間切れです/);
    // The first poll is answered at 2.2 seconds, past the end at 2: there is no second one.
    assert.deepEqual(sentAt, [1000]);

    // A wait that oversleeps the end, as when the computer sleeps meanwhile, sends no poll after it.
    clock = 0;
    const oversleptAt: number[] = [];
    const overslept = await run(['auth', 'login', 'https://tasklog.test'], {
      env: fresh('deadline'),
      interactive: true,
      respond: (request) => {
        if (request.path === '/api/cli-auth/token') oversleptAt.push(clock);
        return server(request);
      },
      sleep: (ms) => {
        clock += ms + 2000;
        return Promise.resolve();
      },
      now: () => clock,
    });
    assert.equal(overslept.code, 1);
    assert.match(overslept.err, /時間切れです/);
    assert.deepEqual(oversleptAt, []);

    // The time starts when the server answers, not once the browser has opened.
    clock = 0;
    const slowBrowserAt: number[] = [];
    const slowBrowser = await run(['auth', 'login', 'https://tasklog.test'], {
      env: fresh('deadline'),
      interactive: true,
      respond: (request) => {
        if (request.path === '/api/cli-auth/token') slowBrowserAt.push(clock);
        return server(request);
      },
      openBrowser: () => {
        clock += 1500;
        return Promise.resolve(true);
      },
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
    });
    assert.equal(slowBrowser.code, 1);
    assert.deepEqual(slowBrowserAt, [], 'a poll at 2.5 seconds would be past the end at 2');

    // An interval longer than the whole lifetime ends at once.
    const long = await run(['auth', 'login', 'https://tasklog.test'], {
      env: fresh('deadline'),
      interactive: true,
      respond: browserServer([], { expires_in: 2, interval: 5 }),
    });
    assert.deepEqual([long.code, long.slept], [1, []]);
  });

  it('shows the URL without opening a browser under --no-browser or over SSH', async () => {
    for (const [argv, extra] of [
      [['--no-browser'], {}],
      [[], { SSH_CONNECTION: '192.0.2.1 50000 192.0.2.2 22' }],
    ] as const) {
      const login = await run(['auth', 'login', 'https://tasklog.test', ...argv], {
        env: { ...fresh('quiet'), ...extra },
        interactive: true,
        respond: browserServer([APPROVED]),
      });
      assert.equal(login.code, 0, login.err);
      assert.deepEqual(login.opened, []);
      assert.ok(login.err.includes('https://tasklog.test/cli-auth?code=WDJB-MJHT'));
    }
  });

  it('refuses to send the browser anywhere but the approval page of the same server', async () => {
    for (const targetPath of ['https://evil.example/cli-auth?code=WDJB-MJHT', '/other', '/cli-auth-evil?code=WDJB-MJHT']) {
      const login = await run(['auth', 'login', 'https://tasklog.test'], {
        env: fresh('elsewhere'),
        interactive: true,
        respond: browserServer([APPROVED], { verification_path: targetPath }),
      });
      assert.equal(login.code, 1, targetPath);
      assert.deepEqual(login.opened, [], targetPath);
      assert.ok(!login.requests.some((request) => request.path === '/api/cli-auth/token'), targetPath);
    }

    const htmlReply = await run(['auth', 'login', 'https://tasklog.test'], {
      env: fresh('elsewhere'),
      interactive: true,
      respond: (request) => (request.path === '/api/cli-auth/requests' ? { status: 200, data: '<html>login</html>' } : undefined),
    });
    assert.equal(htmlReply.code, 1);
    assert.deepEqual(htmlReply.opened, []);
  });

  it('keeps a profile per server, and switches between them', async () => {
    const profiles = fresh('profiles');
    const loginTo = (url: string, key: string, ...extra: string[]) =>
      run(['auth', 'login', url, '--with-token', ...extra], { env: profiles, input: key });
    assert.equal((await loginTo('https://tasklog.test', 'pk_main', '-p', 'TASK')).code, 0);
    const staging = await loginTo('http://staging.tasklog.test:8080', 'pk_staging');
    assert.equal(staging.code, 0);
    assert.match(staging.err, /暗号化されません/);
    const saved = JSON.parse(fs.readFileSync(profiles.TASKLOG_CONFIG, 'utf8'));
    assert.deepEqual(Object.keys(saved.profiles).sort(), ['staging.tasklog.test:8080', 'tasklog.test']);
    assert.equal(saved.current, 'staging.tasklog.test:8080');

    const listWith = (extra: Record<string, string> = {}) =>
      run(['issue', 'list', '-p', 'TASK'], { env: { ...profiles, ...extra }, respond: listIssues });
    assert.deepEqual((await listWith()).connections, [{ url: 'http://staging.tasklog.test:8080', apiKey: 'pk_staging' }]);

    assert.equal((await run(['auth', 'switch', 'tasklog.test'], { env: profiles })).code, 0);
    assert.deepEqual((await listWith()).connections, [{ url: 'https://tasklog.test', apiKey: 'pk_main' }]);
    assert.deepEqual((await listWith({ TASKLOG_PROFILE: 'staging.tasklog.test:8080' })).connections, [
      { url: 'http://staging.tasklog.test:8080', apiKey: 'pk_staging' },
    ]);

    const status = await run(['auth', 'status'], { env: profiles });
    assert.ok(status.out.includes('* tasklog.test               https://tasklog.test'), status.out);
    assert.ok(status.out.includes('  staging.tasklog.test:8080  http://staging.tasklog.test:8080'), status.out);

    const unknown = await listWith({ TASKLOG_PROFILE: 'nope' });
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /profile「nope」はありません。保存されている profile: staging.tasklog.test:8080, tasklog.test/);
    assert.equal((await run(['auth', 'switch', 'nope'], { env: profiles })).code, 2);
    assert.equal((await run(['auth', 'login', 'https://tasklog.test', '--with-token', '--profile', 'a b'], { env: profiles })).code, 2);

    assert.equal((await run(['auth', 'logout', '--profile', 'staging.tasklog.test:8080'], { env: profiles })).code, 0);
    const left = JSON.parse(fs.readFileSync(profiles.TASKLOG_CONFIG, 'utf8'));
    assert.deepEqual(Object.keys(left.profiles), ['tasklog.test']);
    assert.equal(left.current, 'tasklog.test');

    // A named profile keeps its project when it logs in again without one.
    assert.equal((await loginTo('https://tasklog.test', 'pk_again')).code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(profiles.TASKLOG_CONFIG, 'utf8')).profiles['tasklog.test'], {
      url: 'https://tasklog.test',
      apiKey: 'pk_again',
      project: 'TASK',
    });
    assert.equal((await run(['auth', 'logout', '--all'], { env: profiles })).code, 0);
    assert.equal(fs.existsSync(profiles.TASKLOG_CONFIG), false);
  });

  it('keeps what other commands saved while a login waited for the browser', async () => {
    const shared = fresh('concurrent');
    assert.equal((await run(['auth', 'login', 'https://old.test', '--with-token'], { env: shared, input: 'pk_old' })).code, 0);

    let polled!: () => void;
    const waiting = new Promise<void>((resolve) => (polled = resolve));
    let release!: () => void;
    const approved = new Promise<void>((resolve) => (release = resolve));
    const slow = run(['auth', 'login', 'https://slow.test'], {
      env: shared,
      interactive: true,
      respond: browserServer([{ ...APPROVED, api_key: 'pk_slow' }]),
      sleep: () => {
        polled();
        return approved;
      },
    });
    await waiting;
    // While the browser is still open, another terminal adds one server and forgets another.
    assert.equal((await run(['auth', 'login', 'https://fast.test', '--with-token'], { env: shared, input: 'pk_fast' })).code, 0);
    assert.equal((await run(['auth', 'logout', '--profile', 'old.test'], { env: shared })).code, 0);
    release();
    assert.equal((await slow).code, 0);

    const saved = JSON.parse(fs.readFileSync(shared.TASKLOG_CONFIG, 'utf8'));
    assert.deepEqual(Object.keys(saved.profiles).sort(), ['fast.test', 'slow.test']);
    assert.equal(saved.current, 'slow.test');
    assert.deepEqual(
      fs.readdirSync(path.dirname(shared.TASKLOG_CONFIG)).filter((name) => name.startsWith('concurrent')),
      ['concurrent.json'],
      'no lock or temporary file is left behind'
    );
  });

  /**
   * Starts another process that saves the settings file through `updateConfig`, with `body` as the change it makes,
   * and answers once it has exited.
   */
  function otherProcess(file: string, body: string, args: string[] = []): Promise<number | null> {
    const script = path.join(scratch, `other-${path.basename(file)}-${Math.random().toString(36).slice(2)}.ts`);
    fs.writeFileSync(
      script,
      `import fs from 'node:fs';
import { updateConfig } from ${JSON.stringify(path.resolve('cli/src/config.ts'))};
const args = process.argv.slice(2);
updateConfig(process.env, (config) => { ${body} });
`
    );
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, TASKLOG_CONFIG: file }, stdio: 'inherit' });
    return new Promise((resolve) => child.on('exit', resolve));
  }

  async function waitForFile(file: string): Promise<void> {
    for (let waited = 0; !fs.existsSync(file); waited += 20) {
      if (waited > 10_000) throw new Error(`${file} never appeared`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  const profileNamesIn = (file: string) => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).profiles).sort();

  it('leaves the lock to a command still saving, however long it takes', async () => {
    const shared = fresh('live-lock');
    assert.equal((await run(['auth', 'login', 'https://old.test', '--with-token'], { env: shared, input: 'pk_old' })).code, 0);
    const holding = `${shared.TASKLOG_CONFIG}.holding`;
    const go = `${shared.TASKLOG_CONFIG}.go`;
    // The other command has read the file and holds the lock, but stops before it writes, as a paused process would.
    const other = otherProcess(
      shared.TASKLOG_CONFIG,
      `fs.writeFileSync(args[0], '');
         while (!fs.existsSync(args[1])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
         config.profiles['slow.test'] = { url: 'https://slow.test', apiKey: 'pk_slow' };
         config.current = 'slow.test';`,
      [holding, go]
    );
    const lock = `${shared.TASKLOG_CONFIG}.lock`;
    let waiting: Run;
    let meanwhile: string[];
    try {
      await waitForFile(holding);
      const longAgo = new Date(Date.now() - 10 * 60 * 1000);
      fs.utimesSync(lock, longAgo, longAgo);
      waiting = await run(['auth', 'login', 'https://fast.test', '--with-token'], { env: shared, input: 'pk_fast' });
      meanwhile = profileNamesIn(shared.TASKLOG_CONFIG);
    } finally {
      fs.writeFileSync(go, '');
    }
    assert.equal(await other, 0);

    assert.equal(waiting.code, 2, waiting.err);
    assert.match(waiting.err, /保存中/);
    assert.deepEqual(meanwhile, ['old.test'], 'the waiting command changed nothing');
    assert.deepEqual(profileNamesIn(shared.TASKLOG_CONFIG), ['old.test', 'slow.test']);
    assert.equal(fs.existsSync(lock), false);
  }, 20_000);

  it('saves past a lock left by a command that died while saving', async () => {
    const crashed = fresh('dead-lock');
    assert.equal(await otherProcess(crashed.TASKLOG_CONFIG, 'process.exit(0);'), 0);
    const lock = `${crashed.TASKLOG_CONFIG}.lock`;
    assert.ok(fs.existsSync(lock), 'the command that died left its lock');
    assert.equal((await run(['auth', 'login', 'https://tasklog.test', '--with-token'], { env: crashed, input: 'pk_after' })).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(crashed.TASKLOG_CONFIG, 'utf8')).profiles['tasklog.test'].apiKey, 'pk_after');
    assert.equal(fs.existsSync(lock), false);
  }, 20_000);

  it('removes no file it did not make next to the settings file', async () => {
    const beside = fresh('neighbours');
    fs.mkdirSync(path.dirname(beside.TASKLOG_CONFIG), { recursive: true });
    const temporary = `${beside.TASKLOG_CONFIG}.tmp`;
    fs.writeFileSync(temporary, '{"version":2,"profiles":{"other":{"url":"https://other.test"}}}');
    assert.equal((await run(['auth', 'login', 'https://tasklog.test', '--with-token'], { env: beside, input: 'pk_a' })).code, 0);
    assert.equal(fs.readFileSync(temporary, 'utf8'), '{"version":2,"profiles":{"other":{"url":"https://other.test"}}}');

    // A file in the place of the lock that some other program made, however old, is not a lock to take over.
    const lock = `${beside.TASKLOG_CONFIG}.lock`;
    fs.writeFileSync(lock, 'not a tasklog lock');
    const longAgo = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lock, longAgo, longAgo);
    const blocked = await run(['auth', 'login', 'https://tasklog.test', '--with-token'], { env: beside, input: 'pk_b' });
    assert.equal(blocked.code, 2);
    assert.ok(blocked.err.includes(lock), blocked.err);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'not a tasklog lock');
    assert.equal(JSON.parse(fs.readFileSync(beside.TASKLOG_CONFIG, 'utf8')).profiles['tasklog.test'].apiKey, 'pk_a');
  }, 20_000);

  it('refuses, before contacting the server, a profile it could not find again', async () => {
    const names = fresh('names');
    const unknown = await run(['auth', 'login', 'https://tasklog.test', '--with-token'], {
      env: { ...names, TASKLOG_PROFILE: 'nope' },
      input: 'pk_unknown',
    });
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /TASKLOG_PROFILE の profile「nope」はありません/);
    assert.deepEqual(unknown.requests, []);
    assert.equal(fs.existsSync(names.TASKLOG_CONFIG), false);

    // Without its brackets, the host of an IPv6 URL cannot tell the address from the port: [::1]:1234 and [::1:1234]
    // would share one name, and the second login would take the place of the first. Such a URL needs --profile.
    const ported = await run(['auth', 'login', 'http://[::1]:1234', '--with-token'], { env: names, input: 'pk_ported' });
    const bare = await run(['auth', 'login', 'http://[::1:1234]', '--with-token'], { env: names, input: 'pk_bare' });
    assert.deepEqual([ported.code, bare.code], [2, 2]);
    assert.match(ported.err, /--profile/);
    assert.deepEqual([...ported.requests, ...bare.requests], []);
    for (const [url, name] of [
      ['http://[::1]:1234', 'v6-ported'],
      ['http://[::1:1234]', 'v6-bare'],
    ]) {
      const named = await run(['auth', 'login', url, '--with-token', '--profile', name], { env: names, input: `pk_${name}` });
      assert.equal(named.code, 0, named.err);
    }
    const saved = JSON.parse(fs.readFileSync(names.TASKLOG_CONFIG, 'utf8'));
    assert.deepEqual(saved.profiles['v6-ported'].url, 'http://[::1]:1234');
    assert.deepEqual(saved.profiles['v6-bare'].url, 'http://[::1:1234]');

    const longHost = await run(['auth', 'login', `https://${'a'.repeat(60)}.example.com`, '--with-token'], {
      env: names,
      input: 'pk_long',
    });
    assert.equal(longHost.code, 2);
    assert.match(longHost.err, /--profile/);
    assert.deepEqual(longHost.requests, []);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(names.TASKLOG_CONFIG, 'utf8')).profiles).sort(), ['v6-bare', 'v6-ported']);
  });

  it('saves a file that tasklog 2.2 and earlier still read as the profile in use', async () => {
    const shared = fresh('older-cli');
    // tasklog 2.2 reads the url, apiKey and project at the top level of the file, and nothing else.
    const asOlderCliReads = () => {
      const saved = JSON.parse(fs.readFileSync(shared.TASKLOG_CONFIG, 'utf8'));
      return { url: saved.url, apiKey: saved.apiKey, project: saved.project };
    };
    assert.equal((await run(['auth', 'login', 'https://one.test', '--with-token', '-p', 'ONE'], { env: shared, input: 'pk_one' })).code, 0);
    assert.equal((await run(['auth', 'login', 'https://two.test', '--with-token'], { env: shared, input: 'pk_two' })).code, 0);
    assert.deepEqual(asOlderCliReads(), { url: 'https://two.test', apiKey: 'pk_two', project: undefined });
    assert.equal((await run(['auth', 'switch', 'one.test'], { env: shared })).code, 0);
    assert.deepEqual(asOlderCliReads(), { url: 'https://one.test', apiKey: 'pk_one', project: 'ONE' });
    assert.equal((await run(['auth', 'logout'], { env: shared })).code, 0);
    assert.deepEqual(asOlderCliReads(), { url: 'https://two.test', apiKey: 'pk_two', project: undefined });
  });

  it('keeps a settings file that is a symbolic link a link, and saves through it', async () => {
    if (process.platform === 'win32') return;
    const dir = path.join(scratch, 'browser', 'linked');
    fs.mkdirSync(dir, { recursive: true });
    const real = path.join(dir, 'dotfiles-config.json');
    const link = path.join(dir, 'config.json');
    fs.writeFileSync(real, JSON.stringify({ url: 'https://old.test', apiKey: 'pk_old' }), { mode: 0o600 });
    fs.symlinkSync(real, link);
    const linked = { ...env, TASKLOG_CONFIG: link };
    assert.equal((await run(['auth', 'login', 'https://new.test', '--with-token'], { env: linked, input: 'pk_new' })).code, 0);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link is still a link');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(real, 'utf8')).profiles).sort(), ['new.test', 'old.test']);
  });

  it('removes the settings file on logout --all whatever it holds', async () => {
    for (const [name, text] of [
      ['broken', '{ not json'],
      ['empty-v2', '{"version":2,"profiles":{}}'],
    ]) {
      const file = fresh(`all-${name}`);
      fs.mkdirSync(path.dirname(file.TASKLOG_CONFIG), { recursive: true });
      fs.writeFileSync(file.TASKLOG_CONFIG, text, { mode: 0o600 });
      const logout = await run(['auth', 'logout', '--all'], { env: file });
      assert.equal(logout.code, 0, `${name}: ${logout.err}`);
      assert.equal(fs.existsSync(file.TASKLOG_CONFIG), false, name);
    }
    assert.equal((await run(['auth', 'logout', '--all'], { env: fresh('all-none') })).code, 0);
  });

  it('removes a settings file without profiles on logout, whatever it holds, as tasklog 2.2 did', async () => {
    for (const [name, text] of [
      ['broken', '{ not json'],
      ['not-an-object', '[]'],
      ['no-login', '{}'],
      ['legacy', JSON.stringify({ url: 'https://tasklog.test', apiKey: 'pk_old', project: 'TASK' })],
    ]) {
      const file = fresh(`plain-${name}`);
      fs.mkdirSync(path.dirname(file.TASKLOG_CONFIG), { recursive: true });
      fs.writeFileSync(file.TASKLOG_CONFIG, text, { mode: 0o600 });
      const logout = await run(['auth', 'logout'], { env: { ...file, TASKLOG_PROFILE: 'elsewhere' } });
      assert.deepEqual(
        [logout.code, logout.out, fs.existsSync(file.TASKLOG_CONFIG)],
        [0, '保存した接続先と API キーを削除しました', false],
        name
      );
    }
    const none = await run(['auth', 'logout'], { env: fresh('plain-none') });
    assert.deepEqual([none.code, none.out], [0, '保存した接続先と API キーを削除しました']);
  });

  it('reads a settings file written before profiles, and leaves it as it is', async () => {
    const legacy = fresh('legacy');
    fs.mkdirSync(path.dirname(legacy.TASKLOG_CONFIG), { recursive: true });
    const text = `${JSON.stringify({ url: 'https://tasklog.test', apiKey: 'pk_old', project: 'TASK' }, null, 2)}\n`;
    fs.writeFileSync(legacy.TASKLOG_CONFIG, text, { mode: 0o600 });

    const list = await run(['issue', 'list'], { env: legacy, respond: listIssues });
    assert.equal(list.code, 0, list.err);
    assert.deepEqual(list.connections, [{ url: 'https://tasklog.test', apiKey: 'pk_old' }]);
    assert.equal(list.requests.at(-1)!.path, '/api/projects/TASK/issues');

    const status = await run(['auth', 'status'], { env: legacy });
    assert.equal(status.code, 0);
    assert.ok(status.out.includes('URL: https://tasklog.test'));
    assert.ok(status.out.includes('既定のプロジェクト: TASK'));
    assert.equal(fs.readFileSync(legacy.TASKLOG_CONFIG, 'utf8'), text);

    // One for an IPv6 server, whose host makes no name, reads the same way under the name default.
    fs.writeFileSync(legacy.TASKLOG_CONFIG, JSON.stringify({ url: 'http://[::1]:8787', apiKey: 'pk_v6' }), { mode: 0o600 });
    const v6 = await run(['issue', 'list', '-p', 'TASK'], { env: { ...legacy, TASKLOG_PROFILE: 'default' }, respond: listIssues });
    assert.equal(v6.code, 0, v6.err);
    assert.deepEqual(v6.connections, [{ url: 'http://[::1]:8787', apiKey: 'pk_v6' }]);
  });

  it('handles auth help, rejects extra logout arguments, and validates malformed config files', async () => {
    const statusHelp = await run(['auth', 'status', '--help'], { env: fresh('help') });
    assert.equal(statusHelp.code, 0);
    assert.deepEqual(statusHelp.requests, []);
    assert.ok(statusHelp.out.includes('tasklog auth status'));

    const safe = fresh('logout-guard');
    assert.equal((await run(['auth', 'login', 'https://tasklog.test', '--with-token'], { env: safe, input: 'pk_keep' })).code, 0);
    const badLogout = await run(['auth', 'logout', 'tasklog.test'], { env: safe });
    assert.equal(badLogout.code, 2);
    assert.equal(fs.existsSync(safe.TASKLOG_CONFIG), true, 'an invalid logout call keeps the saved login');

    const badConfig = fresh('bad-profiles');
    fs.mkdirSync(path.dirname(badConfig.TASKLOG_CONFIG), { recursive: true });
    fs.writeFileSync(badConfig.TASKLOG_CONFIG, JSON.stringify({ version: 2, profiles: [] }), { mode: 0o600 });
    assert.equal((await run(['auth', 'status'], { env: badConfig })).code, 2);

    fs.writeFileSync(
      badConfig.TASKLOG_CONFIG,
      JSON.stringify({ version: 2, current: 'ok', profiles: { broken: null, ok: { url: 'https://tasklog.test', apiKey: 'pk_ok' } } }),
      { mode: 0o600 }
    );
    assert.equal((await run(['auth', 'status'], { env: badConfig })).code, 0);

    const protoEnv = fresh('proto');
    const protoLogin = await run(['auth', 'login', 'https://tasklog.test', '--with-token', '--profile', '__proto__'], {
      env: protoEnv,
      input: 'pk_proto',
    });
    assert.equal(protoLogin.code, 0, protoLogin.err);
    assert.equal(fs.existsSync(protoEnv.TASKLOG_CONFIG), true);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(protoEnv.TASKLOG_CONFIG, 'utf8')).profiles, '__proto__'), true);
  });
});

describe('tasklog CLI: HTTP', () => {
  interface Seen {
    method: string;
    url: string;
    headers: IncomingHttpHeaders;
    body: string;
  }

  /** A local server that records what reaches it and answers with `handle`, or never answers when it gives null. */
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
    const close = () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    return { url: `http://127.0.0.1:${port}`, seen, close };
  }

  it('takes a 201 that names what it created in Location as the answer it is, not as a redirect', async () => {
    const server = await listen(() => ({ status: 201, headers: { Location: '/api/things/7' }, body: JSON.stringify({ id: 7 }) }));
    try {
      const created = await httpTransport({ url: server.url, apiKey: 'pk_test' })({
        method: 'POST',
        path: '/api/things',
        query: {},
        body: { name: 'x' },
      });
      assert.deepEqual([created.status, created.data], [201, { id: 7 }]);
    } finally {
      await server.close();
    }
  });

  it('does not follow a redirect, so neither the key nor the device code reaches another server', async () => {
    const elsewhere = await listen(() => ({ status: 200, body: JSON.stringify({ user: { user_id: 'x', name: 'x', role: 'admin' } }) }));
    // Another port is another origin, as a proxy that sends the client to another host would be.
    const front = await listen((seen) => ({ status: 307, headers: { Location: `${elsewhere.url}${seen.url}` } }));
    try {
      const io: Io = {
        env: { TASKLOG_CONFIG: path.join(scratch, 'redirect', 'config.json'), TASKLOG_URL: '', TASKLOG_API_KEY: '' },
        out: () => {},
        err: () => {},
        interactive: false,
        readInput: () => Promise.resolve('pk_secret\n'),
        inputLines: async function* () {},
        ask: () => Promise.resolve(''),
        connect: httpTransport,
        fetch: fetchFrom,
        openBrowser: () => Promise.resolve(false),
        sleep: () => Promise.resolve(),
        now: () => performance.now(),
      };
      const errors: string[] = [];
      const login = await main(['auth', 'login', front.url, '--with-token'], { ...io, err: (text) => void errors.push(text) });
      assert.equal(login, 1);
      assert.match(errors.join('\n'), new RegExp(`${elsewhere.url}/api/auth/me`));

      const poll = httpTransport({ url: front.url })({
        method: 'POST',
        path: '/api/cli-auth/token',
        query: {},
        body: { device_code: DEVICE_CODE_FOR_REDIRECT },
      });
      await assert.rejects(poll);
      await assert.rejects(io.fetch({ url: front.url, apiKey: 'pk_secret' }, '/api/attachments/1/download'));

      assert.equal(front.seen.length, 3);
      assert.equal(front.seen[0].headers['x-api-key'], 'pk_secret');
      assert.deepEqual(elsewhere.seen, []);
    } finally {
      await Promise.all([front.close(), elsewhere.close()]);
    }
  });

  it('gives up on a poll the server does not answer once the sign-in lapses', async () => {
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
      const errors: string[] = [];
      const io: Io = {
        env: { TASKLOG_CONFIG: path.join(scratch, 'hang', 'config.json'), TASKLOG_URL: '', TASKLOG_API_KEY: '' },
        out: () => {},
        err: (text) => void errors.push(text),
        interactive: true,
        readInput: () => Promise.resolve(''),
        inputLines: async function* () {},
        ask: () => Promise.resolve(''),
        connect: httpTransport,
        fetch: fetchFrom,
        openBrowser: () => Promise.resolve(false),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => performance.now(),
      };
      const started = performance.now();
      assert.equal(await main(['auth', 'login', server.url, '--no-browser'], io), 1);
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
