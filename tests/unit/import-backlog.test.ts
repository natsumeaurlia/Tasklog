import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as meRoute from '../../routes/api/auth/me.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import type { Env } from '../../server/types.ts';
import { ConnectionError, fetchFrom } from '../../cli/src/http.ts';
import { importCommand } from '../../cli/src/import.ts';
import { normalizeBacklogOrigin, redactSecret, writeAtomicChunks } from '../../cli/src/import-backlog.ts';
import type { BacklogFetch, BacklogImportDeps } from '../../cli/src/import-backlog.ts';
import type { Connection, Io } from '../../cli/src/io.ts';
import { main } from '../../cli/src/main.ts';
import { writeStreamLine } from '../../cli/src/terminal.ts';
import { ApiError, UsageError } from '../../spec/client.ts';
import type { ApiRequest, Transport } from '../../spec/client.ts';
import { createMemoryDb, issueApiKey, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';
import type { RouteApp } from '../helpers/route-app.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-backlog-import-test-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

interface RunOpts {
  env?: Record<string, string | undefined>;
  input?: string;
  canPrompt?: boolean;
  answers?: string[];
  routeApp?: RouteApp;
  deps?: Partial<BacklogImportDeps>;
  writeLine?: (text: string) => Promise<void>;
}

async function runCli(argv: string[], options: RunOpts = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const tasklogRequests: ApiRequest[] = [];
  const connectOptions: Array<{ sameOriginOnly?: boolean } | undefined> = [];
  const answers = [...(options.answers ?? [])];
  const io: Io = {
    env: { TASKLOG_CONFIG: path.join(scratch, 'missing-config.json'), TMPDIR: scratch, ...options.env },
    out: (t) => void out.push(t),
    ...(options.writeLine
      ? {
          writeLine: async (t: string) => {
            await options.writeLine!(t);
            out.push(t);
          },
        }
      : undefined),
    err: (t) => void err.push(t),
    interactive: false,
    canPrompt: options.canPrompt ?? false,
    readInput: () => Promise.resolve(options.input ?? ''),
    async *inputLines() {
      yield* (options.input ?? '').split('\n');
    },
    ask: () => Promise.resolve(answers.shift() ?? ''),
    connect(connection: Connection, connectOpts?: { sameOriginOnly?: boolean }): Transport {
      connectOptions.push(connectOpts);
      return async (req) => {
        tasklogRequests.push(req);
        if (!options.routeApp) return { status: 200, data: { user: { id: 1, role: 'admin' } } };
        const qs = new URLSearchParams(req.query).toString();
        const r = await options.routeApp.request(qs ? `${req.path}?${qs}` : req.path, {
          method: req.method,
          headers: { 'X-API-Key': connection.apiKey ?? '' },
          body: req.body,
        });
        return { status: r.status, data: r.data };
      };
    },
    fetch: () => Promise.reject(new Error('unused')),
    run: () => {
      throw new Error('This test runs no program');
    },
    openBrowser: () => Promise.resolve(false),
    sleep: () => Promise.resolve(),
    now: () => 0,
  };
  const deps: BacklogImportDeps = {
    fetch: options.deps?.fetch ?? (() => Promise.reject(new Error('unexpected fetch'))),
    sleep: options.deps?.sleep ?? (() => Promise.resolve()),
    now: options.deps?.now ?? (() => Date.parse('2026-12-09T03:00:00Z')),
  };
  let code: number;
  if (options.deps && argv[0] === 'import') {
    try {
      code = await importCommand(argv.slice(1), io, deps);
    } catch (e) {
      if (e instanceof UsageError) {
        io.err(`エラー: ${e.message}`);
        code = 2;
      } else if (e instanceof ApiError) {
        io.err(`エラー: ${e.message}（${e.status} ${e.code}）`);
        code = 1;
      } else if (e instanceof ConnectionError) {
        io.err(`エラー: ${e.message}`);
        code = 1;
      } else {
        throw e;
      }
    }
  } else {
    code = await main(argv, io);
  }
  return { code, out: out.join('\n'), err: err.join('\n'), tasklogRequests, connectOptions };
}

async function setupWorkspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const routeApp = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/auth/me': meRoute,
    '/api/migration/json/import': jsonImportRoute,
    '/api/projects/:key/home': homeRoute,
    '/api/projects/:key/wikis': wikisRoute,
    '/api/issues/:key': issueRoute,
  });
  return { DB, sqlite, routeApp, adminApiKey: seededApiKey(sqlite, 'admin') };
}

function createRichBacklogFetch(opts: { wikiForbidden?: boolean } = {}) {
  const comments = Array.from({ length: 120 }, (_, i) => ({
    id: i + 1,
    content: i === 11 ? '' : i === 119 ? '最終確認完了' : `コメント ${i + 1}`,
    changeLog:
      i === 10
        ? [
            { field: 'status', originalValue: '10', newValue: '4' },
            { field: 'priority', originalValue: '3', newValue: '2' },
            { field: 'assigner', originalValue: '999', newValue: '901' },
          ]
        : i === 11
          ? [
              { field: 'version', originalValue: '21', newValue: '' },
              { field: 'attachment', originalValue: null, newValue: null, attachmentInfo: { id: 1, name: 'spec.png' } },
              { field: 'notification', originalValue: null, newValue: null, notificationInfo: { type: 'issue.comment' } },
              { field: 'customText', originalValue: '', newValue: '追跡値' },
              { field: 'status', originalValue: '10', newValue: '4', attributeInfo: { id: 11 } },
              { field: 'customField', originalValue: '', newValue: 'B', attributeInfo: { id: 12 } },
            ]
          : [],
    createdUser:
      i === 12
        ? { id: 999, userId: 'former', name: '田中 一郎', mailAddress: 'tanaka@example.com', roleType: 2 }
        : { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
    created: i === 10 ? '2026-03-11T09:00:00Z' : `2026-03-${String((i % 9) + 1).padStart(2, '0')}T03:04:05Z`,
  }));
  const routes: Record<string, unknown> = {
    '/projects': [
      { id: 7, projectKey: 'PROJ', name: '基幹刷新', archived: false },
      { id: 8, projectKey: 'OLD', name: '旧案件', archived: true },
    ],
    '/projects/PROJ': {
      id: 7,
      projectKey: 'PROJ',
      name: '基幹刷新',
      useWiki: true,
      useFileSharing: true,
      useGit: false,
      useResolvedForChart: true,
      textFormattingRule: 'backlog',
    },
    '/projects/OLD': { id: 8, projectKey: 'OLD', name: '旧案件', useWiki: false },
    '/projects/PROJ/issueTypes': [{ id: 1, name: 'タスク', color: '#7ea800', displayOrder: 0 }],
    '/projects/PROJ/statuses': [
      { id: 10, name: '未対応', color: '#ed8077', displayOrder: 1000 },
      { id: 4, name: '完了', color: '#2795ee', displayOrder: 4000 },
    ],
    '/projects/PROJ/categories': [
      { id: 11, name: 'API' },
      { id: 12, name: '認証' },
    ],
    '/projects/PROJ/versions': [
      {
        id: 21,
        name: 'v1.0',
        description: '初回',
        startDate: '2026-03-01T00:00:00Z',
        releaseDueDate: '2026-03-15T00:00:00Z',
        archived: true,
      },
    ],
    '/projects/PROJ/users': [
      { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
      { id: 902, userId: 'rep1', name: '既存 制限', mailAddress: 'rep@example.test', roleType: 3 },
      { id: 903, userId: 'view1', name: '閲覧 限定', mailAddress: 'viewer@example.test', roleType: 4 },
      { id: 904, userId: 'normal2', name: '新規 一般二号', mailAddress: 'normal2@example.test', roleType: 2 },
      { id: 905, userId: 'nomail', name: '佐藤 花子', mailAddress: '', roleType: 2 },
    ],
    '/projects/PROJ/administrators': [{ id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 }],
    '/projects/PROJ/customFields': [
      { id: 1, typeId: 1, name: '環境', items: [] },
      { id: 2, typeId: 3, name: '見積ポイント', items: [] },
      { id: 3, typeId: 4, name: '目標日', items: [] },
      { id: 4, typeId: 5, name: 'プラン', allowInput: false, items: [{ id: 1, name: '現行プラン' }] },
      { id: 5, typeId: 1, name: '環境', items: [] },
      { id: 6, typeId: 5, name: '自由OS互換', allowInput: false, items: [{ id: 1, name: 'その他' }] },
      { id: 7, typeId: 1, name: '限定必須', required: true, applicableIssueTypes: [1], items: [] },
    ],
    '/issues/101/comments': [],
    '/wikis': opts.wikiForbidden
      ? [
          { id: 1, name: 'Home' },
          { id: 2, name: 'Secret' },
        ]
      : [{ id: 1, name: 'Home' }],
    '/wikis/1': {
      id: 1,
      name: 'Home',
      content: '# Wiki',
      tags: [{ id: 1, name: 'guide' }],
      attachments: [{ id: 5, name: 'diagram.png' }],
      created: '2026-02-01T00:00:00Z',
      updated: '2026-02-02T00:00:00Z',
    },
  };
  const projIssues = [
    {
      id: 100,
      keyId: 1,
      issueKey: 'PROJ-1',
      summary: '子課題',
      description: '本文',
      issueType: { id: 1, name: 'タスク' },
      status: { id: 4, name: '完了' },
      priority: { id: 2, name: '高' },
      resolution: { id: 0, name: '対応済み' },
      category: [
        { id: 11, name: 'API' },
        { id: 12, name: '認証' },
      ],
      milestone: [{ id: 21, name: 'v1.0' }],
      startDate: '2026-03-02T00:00:00Z',
      dueDate: '2026-03-10T00:00:00Z',
      estimatedHours: 8,
      actualHours: 6.5,
      parentIssueId: 101,
      attachments: [{ id: 1, name: 'spec.png' }],
      sharedFiles: [{ id: 2, name: 'shared.pdf' }],
      customFields: [
        { id: 1, name: '環境', value: 'staging' },
        { id: 5, name: '環境', value: 'shadow' },
        { id: 2, name: '見積ポイント', value: 0 },
        { id: 3, name: '目標日', value: '2026-03-15T00:00:00Z' },
        { id: 4, name: 'プラン', value: { id: 99, name: '旧プラン' } },
        { id: 6, name: '自由OS互換', value: { id: 1, name: 'その他' }, otherValue: 'FreeBSD' },
      ],
      assignee: { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
      createdUser: { id: 999, userId: 'former', name: '田中 一郎', mailAddress: 'tanaka@example.com', roleType: 2 },
      created: '2026-03-01T01:02:03Z',
    },
    {
      id: 101,
      keyId: 2,
      issueKey: 'PROJ-2',
      summary: '親課題',
      description: '',
      issueType: { id: 1, name: 'タスク' },
      status: { id: 10, name: '未対応' },
      priority: { id: 3, name: '中' },
      milestone: [{ id: 21, name: 'v1.0' }],
      parentIssueId: null,
      assignee: { id: 902, userId: 'rep1', name: '既存 制限', mailAddress: 'rep@example.test', roleType: 3 },
      createdUser: { id: 901, userId: 'sato', name: '佐藤 花子', mailAddress: 'sato@example.com', roleType: 2 },
      created: '2026-03-01T02:00:00Z',
    },
  ];
  const fetchMock: BacklogFetch = async (input) => {
    const url = new URL(input);
    const p = url.pathname.replace('/api/v2', '');
    if (p in routes) return jsonRes(routes[p]);
    if (p === '/issues/count') return jsonRes({ count: url.searchParams.get('projectId[]') === '8' ? 0 : 2 });
    if (p === '/issues')
      return jsonRes(url.searchParams.get('projectId[]') === '8' || url.searchParams.get('offset') !== '0' ? [] : projIssues);
    if (p === '/issues/100/comments')
      return jsonRes(comments.filter((c) => c.id >= Number(url.searchParams.get('minId') ?? 0)).slice(0, 100));
    if (p === '/wikis/2') return jsonRes({ errors: [{ message: 'No permission' }] }, 403);
    if (p.startsWith('/projects/OLD/')) return jsonRes([]);
    return jsonRes({ errors: [{ message: `Unexpected path: ${p}` }] }, 404);
  };
  return { fetchMock };
}

describe('tasklog import backlog CLI', () => {
  it('prints help, validates flags/domains/out-path and checks Tasklog auth before touching Backlog', async () => {
    assert.equal((await runCli(['import', '--help'])).code, 0);
    assert.ok((await runCli(['import', 'backlog', '--help'])).out.includes('--invite-role'));
    assert.equal((await runCli(['import', 'jira'])).code, 2);
    assert.equal(normalizeBacklogOrigin('example.backlog.com').origin, 'https://example.backlog.com');
    assert.equal(normalizeBacklogOrigin('http://127.0.0.1:8765').origin, 'http://127.0.0.1:8765');
    assert.throws(() => normalizeBacklogOrigin('http://example.backlog.com'), /https:\/\//);
    assert.throws(() => normalizeBacklogOrigin('https://example.backlog.com/projects/A'), /パスやクエリを含めず/);

    const badDir = path.join(scratch, 'existing-dir');
    fs.mkdirSync(badDir, { recursive: true });
    for (const args of [
      ['--all-projects', '-p', 'PROJ'],
      ['-p', 'A,B', '--target-key', 'NEWKEY'],
      ['-p', 'A', '--target-key', 'bad-key'],
      ['-p', 'A', '--target-name', '--dry-run'],
      ['-p', 'A', '--dry-run=yes'],
      ['-p', 'A', '--invite-role', 'admin'],
      ['-p', 'A', '-o', badDir],
      ['-p', 'AA', '--no-push'],
      ['-p', 'AA', '--push=false'],
      ['--list-projects', '--invite-role', 'member'],
      ['--include-archived', '-p', 'A'],
      [],
    ]) {
      let called = false;
      const res = await runCli(['import', 'backlog', '-d', 'example.backlog.com', ...args], {
        env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: 'pk_test' },
        deps: { fetch: async () => ((called = true), jsonRes([])) },
      });
      assert.equal(res.code, 2, args.join(' '));
      assert.equal(called, false);
    }
    let envCalled = false;
    const envTargetErr = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--target-key', 'MOVED'], {
      env: {
        BACKLOG_API_KEY: 'bkey',
        BACKLOG_PROJECT_KEY: 'AA,BB',
        TASKLOG_URL: 'https://tasklog.test',
        TASKLOG_API_KEY: 'pk_test',
      },
      deps: { fetch: async () => ((envCalled = true), jsonRes([])) },
    });
    assert.equal(envTargetErr.code, 2);
    assert.equal(envCalled, false);

    const { sqlite, routeApp } = await setupWorkspace();
    let calls = 0;
    const countFetch: BacklogFetch = async () => (calls++, jsonRes([]));
    assert.equal(
      (
        await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ'], {
          env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: 'pk_bad' },
          routeApp,
          deps: { fetch: countFetch },
        })
      ).code,
      1
    );
    const gRow = sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('g_cli', 'g@example.test', 'G', '', 'guest', 'active')"
      )
      .run();
    assert.equal(
      (
        await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ'], {
          env: {
            BACKLOG_API_KEY: 'bkey',
            TASKLOG_URL: 'https://tasklog.test',
            TASKLOG_API_KEY: issueApiKey(sqlite, Number(gRow.lastInsertRowid)),
          },
          routeApp,
          deps: { fetch: countFetch },
        })
      ).code,
      2
    );
    assert.equal(calls, 0);
  });

  it('protects secrets and credentials on errors and redirects, prompts on stderr, and stops serially on fatal errors', async () => {
    const secret = 'secret_key+with/chars=1';
    assert.equal(
      redactSecret(`https://x.test?apiKey=${encodeURIComponent(secret)} (${secret})`, secret),
      'https://x.test?apiKey=*** (***)'
    );
    const realFetch = globalThis.fetch;
    const seenCalls: Array<{ url: string; redirect?: RequestInit['redirect'] }> = [];
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        seenCalls.push({ url: String(input), redirect: init?.redirect });
        if (String(input).endsWith('/api/auth/me')) {
          return new Response('', { status: 307, headers: { Location: 'https://attacker.example/steal' } });
        }
        return jsonRes({ ok: true });
      }) as typeof fetch;
      await assert.rejects(
        () =>
          fetchFrom(
            { url: 'https://tasklog.test', apiKey: 'pk_secret' },
            '/api/auth/me',
            { method: 'POST', body: '{}' },
            { sameOriginOnly: true }
          ),
        (e) => e instanceof ConnectionError && /別の origin への転送には従いません/.test(e.message)
      );
      assert.deepEqual(seenCalls, [{ url: 'https://tasklog.test/api/auth/me', redirect: 'manual' }]);

      seenCalls.length = 0;
      const compatRes = await fetchFrom({ url: 'https://tasklog.test', apiKey: 'pk_secret' }, '/api/issues/PROJ-1');
      assert.equal(compatRes.status, 200);
      // Every request follows redirects itself, so that none can carry the API key to another origin.
      assert.deepEqual(seenCalls, [{ url: 'https://tasklog.test/api/issues/PROJ-1', redirect: 'manual' }]);
    } finally {
      globalThis.fetch = realFetch;
    }

    let redirectCalls = 0;
    const redirectRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '--list-projects'], {
      env: { BACKLOG_API_KEY: '' },
      canPrompt: true,
      answers: [secret],
      deps: {
        fetch: async (_input, init) => {
          redirectCalls++;
          assert.equal(init?.redirect, 'manual');
          assert.equal(new Headers(init.headers).get('Backlog-API-Key'), secret);
          return new Response('', { status: 302, headers: { Location: 'https://evil.example/' } });
        },
      },
    });
    assert.equal(redirectRes.code, 1);
    assert.equal(redirectCalls, 1);

    const requested: string[] = [];
    const fatalCrawl = await runCli(['import', 'backlog', '-d', 'tracker.example.test', '-p', 'PROJ', '--allow-partial'], {
      env: { BACKLOG_API_KEY: secret, TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: 'pk_ok' },
      deps: {
        fetch: async (input) => {
          const p = new URL(input).pathname.replace('/api/v2', '');
          requested.push(p);
          if (p === '/issues/1/comments') return jsonRes({ errors: [{ message: `Invalid ${secret}` }] }, 401);
          if (p === '/projects/PROJ') return jsonRes({ id: 7, projectKey: 'PROJ', name: 'P', useWiki: false });
          if (p === '/issues/count') return jsonRes({ count: 2 });
          if (p === '/issues')
            return jsonRes([
              { id: 1, keyId: 1, summary: 'A' },
              { id: 2, keyId: 2, summary: 'B' },
            ]);
          return jsonRes([]);
        },
      },
    });
    assert.equal(fatalCrawl.code, 1);
    assert.ok(fatalCrawl.err.includes('標準の Backlog ドメイン以外のホスト'));
    assert.ok(!fatalCrawl.err.includes(secret));
    assert.equal(requested.includes('/issues/2/comments'), false);
  });

  it('handles 429 rate limits, mid-stream body retries, and >100 issue pagination', async () => {
    let nowMs = Date.parse('2026-12-09T03:00:00Z');
    const sleeps: number[] = [];
    let bodyDrops = 0;
    let rateLimits = 0;
    const manyIssues = Array.from({ length: 125 }, (_, i) => ({
      id: 1000 + i,
      keyId: i + 1,
      issueKey: `PAG-${i + 1}`,
      summary: `課題 ${i + 1}`,
      created: '2026-03-01T00:00:00Z',
    }));
    const outFile = path.join(scratch, 'paginated.json');
    const res = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PAG', '--no-comments', '-o', outFile], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: {
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
        fetch: async (input) => {
          const url = new URL(input);
          const p = url.pathname.replace('/api/v2', '');
          if (p === '/projects/PAG') return jsonRes({ id: 99, projectKey: 'PAG', name: 'Pagination', useWiki: false });
          if (p === '/projects/PAG/categories' && bodyDrops++ === 0)
            return {
              status: 200,
              ok: true,
              headers: new Headers(),
              text: () => Promise.reject(new TypeError('terminated')),
            } as unknown as Response;
          if (p === '/projects/PAG/statuses' && rateLimits++ === 0)
            return jsonRes({ errors: [{ message: 'Rate limit' }] }, 429, { 'X-RateLimit-Reset': String(Math.floor(nowMs / 1000) + 5) });
          if (p === '/issues/count') return jsonRes({ count: 125 });
          if (p === '/issues')
            return jsonRes(
              manyIssues.slice(Number(url.searchParams.get('offset') ?? 0), Number(url.searchParams.get('offset') ?? 0) + 100)
            );
          return jsonRes([]);
        },
      },
    });
    assert.equal(res.code, 0, res.err);
    assert.ok(sleeps.some((ms) => ms >= 5000));
    assert.ok(sleeps.includes(1000));
    assert.equal(JSON.parse(fs.readFileSync(outFile, 'utf8')).issues.length, 125);
  });

  it('round-trips to D1 with project_guest isolation, roleType 2 defaults, external author protection, and burndown', async () => {
    const { sqlite, routeApp, adminApiKey } = await setupWorkspace();
    const repRow = sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('existing_rep', 'rep@example.test', '既存 制限', '', 'member', 'active')"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('former_t', 'tanaka@example.com', '田中 一郎', '', 'member', 'active')"
      )
      .run();
    const { fetchMock } = createRichBacklogFetch();
    const outFile = path.join(scratch, 'proj-export.json');
    fs.writeFileSync(outFile, 'stale', { mode: 0o644 });

    const res = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '-o', outFile, '--push'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp,
      deps: { fetch: fetchMock },
    });
    assert.equal(res.code, 0, res.err);
    assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);
    assert.ok(res.err.includes('Backlog 記法のプロジェクトです'));
    assert.ok(res.err.includes('元の氏名を課題詳細の先頭に記録しました'));

    const bundle = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(bundle.issues[0].comments.length, 120);
    assert.ok(bundle.issues[0].description.startsWith('[元登録者: 田中 一郎]\n\n本文'));
    assert.equal(bundle.issues[0].comments[12].author, '');
    assert.equal(bundle.issues[0].comments[12].author_ref, null);
    assert.ok(bundle.issues[0].comments[12].content.startsWith('[投稿者: 田中 一郎]\n'));
    assert.equal(bundle.issues[0].comments[11].change_log[0].new, '未設定');
    assert.equal(bundle.issues[0].comments[11].change_log[1].new, 'spec.png');
    assert.equal(bundle.issues[0].comments[11].change_log[2].new, 'issue.comment');
    assert.deepEqual(bundle.issues[0].comments[11].change_log[4], {
      field: 'custom_fields_json',
      label: 'status (ID:11)',
      old: '10',
      new: '4',
    });
    assert.equal(bundle.issues[0].comments[11].change_log[5].label, 'customField (ID:12)');

    const proj = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'PROJ'").get() as { id: number };
    assert.equal(
      sqlite
        .prepare("SELECT 1 FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? AND u.user_id = 'former_t'")
        .get(proj.id),
      undefined
    );
    assert.equal((sqlite.prepare("SELECT role FROM users WHERE email = 'normal2@example.test'").get() as { role: string }).role, 'guest');

    const repId = Number(repRow.lastInsertRowid);
    assert.equal(
      (sqlite.prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?').get(proj.id, repId) as { role: string })
        .role,
      'guest'
    );
    const repKey = issueApiKey(sqlite, repId);
    await routeApp.request('/api/issues/PROJ-1/comments', {
      method: 'POST',
      headers: { 'X-API-Key': adminApiKey },
      body: { content: 'SECRET_NOTE', is_internal: true },
    });
    await routeApp.request('/api/projects/PROJ/wikis', {
      method: 'POST',
      headers: { 'X-API-Key': adminApiKey },
      body: { name: 'SecretWiki', content: 'INTERNAL', is_internal: true },
    });
    assert.equal(
      (await routeApp.request('/api/issues/PROJ-1', { headers: { 'X-API-Key': repKey } })).data.comments.some((c: { content: string }) =>
        c.content.includes('SECRET_NOTE')
      ),
      false
    );
    assert.equal(
      (await routeApp.request('/api/projects/PROJ/wikis', { headers: { 'X-API-Key': repKey } })).data.wikis.some(
        (w: { name: string }) => w.name === 'SecretWiki'
      ),
      false
    );

    const home = await routeApp.request('/api/projects/PROJ/home', { headers: { 'X-API-Key': adminApiKey } });
    assert.equal(home.data.burndown.series.find((s: { date: string }) => s.date === '2026-03-10').remaining, 2);
    assert.equal(home.data.burndown.series.find((s: { date: string }) => s.date === '2026-03-11').remaining, 1);

    const cfRows = sqlite.prepare('SELECT id, name FROM custom_fields WHERE project_id = ?').all(proj.id) as { id: number; name: string }[];
    const cfId = (name: string) => String(cfRows.find((r) => r.name === name)!.id);
    const patched = await routeApp.request('/api/issues/PROJ-1', {
      method: 'PATCH',
      headers: { 'X-API-Key': adminApiKey },
      body: { custom_fields: { [cfId('プラン')]: '旧プラン', [cfId('見積ポイント')]: 0, [cfId('目標日')]: '2026-04-01' } },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));

    const viewerRes = await runCli(
      [
        'import',
        'backlog',
        '-d',
        'example.backlog.com',
        '-p',
        'PROJ',
        '--include-viewers',
        '--invite-role',
        'member',
        '--no-comments',
        '--target-key',
        'PROJ_V',
        '--json',
      ],
      {
        env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
        routeApp,
        deps: {
          fetch: async (input, init) =>
            new URL(input).pathname.endsWith('/projects/PROJ/users')
              ? jsonRes([
                  { id: 903, userId: 'view1', name: '閲覧 限定', mailAddress: 'viewer@example.test', roleType: 4 },
                  { id: 906, userId: 'fresh2', name: '新規 一般', mailAddress: 'fresh2@example.test', roleType: 2 },
                ])
              : fetchMock(input, init),
        },
      }
    );
    assert.equal(viewerRes.code, 0, viewerRes.err);
    assert.equal((sqlite.prepare("SELECT role FROM users WHERE email = 'viewer@example.test'").get() as { role: string }).role, 'guest');
    assert.equal((sqlite.prepare("SELECT role FROM users WHERE email = 'fresh2@example.test'").get() as { role: string }).role, 'member');

    const adminId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'admin'").get() as { id: number }).id;
    const unlinkedRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--target-key', 'PROJ_C'], {
      env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey },
      routeApp,
      deps: {
        fetch: async (input, init) =>
          new URL(input).pathname.endsWith('/issues/100/comments')
            ? jsonRes([
                {
                  id: 1,
                  content: '名前一致テスト',
                  createdUser: { id: 905, userId: 'nomail', name: '佐藤 花子', mailAddress: '', roleType: 2 },
                  created: '2026-03-01T00:00:00Z',
                },
              ])
            : fetchMock(input, init),
      },
    });
    assert.equal(unlinkedRes.code, 0, unlinkedRes.err);
    const unlinkedRow = sqlite
      .prepare("SELECT c.created_by, c.content FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.issue_key = 'PROJ_C-1'")
      .get() as { created_by: number; content: string };
    assert.equal(unlinkedRow.created_by, adminId);
    assert.ok(unlinkedRow.content.startsWith('[投稿者: 佐藤 花子]\n名前一致テスト'));
    assert.ok(unlinkedRes.connectOptions.length > 0);
    assert.equal(
      unlinkedRes.connectOptions.every((o) => o?.sameOriginOnly === true),
      true
    );
  });

  it('aborts on partial fetches/bad responses/oversize and tracks per-project push failures with scoped recovery', async () => {
    const { routeApp, adminApiKey } = await setupWorkspace();
    const partialFetch = createRichBacklogFetch({ wikiForbidden: true }).fetchMock;
    const env = { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: adminApiKey };

    const blocked = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--json'], {
      env,
      routeApp,
      deps: { fetch: partialFetch, now: () => 11111 },
    });
    assert.equal(blocked.code, 1);
    assert.equal(JSON.parse(blocked.out).partial, true);
    assert.ok(fs.existsSync(path.join(scratch, 'tasklog-backlog-recovery-11111.json')));

    const allowed = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--allow-partial', '--json'], {
      env,
      routeApp,
      deps: { fetch: partialFetch },
    });
    assert.equal(allowed.code, 0, allowed.err);
    assert.equal(JSON.parse(allowed.out).partial, true);

    for (const badWiki of [{}, { id: 1, name: 'Home' }]) {
      assert.equal(
        (
          await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--allow-partial'], {
            env,
            routeApp,
            deps: { fetch: async (i, init) => (new URL(i).pathname.endsWith('/wikis/1') ? jsonRes(badWiki) : partialFetch(i, init)) },
          })
        ).code,
        1
      );
    }

    const badApp: RouteApp = {
      async request(p) {
        return p === '/api/auth/me'
          ? { status: 200, headers: new Headers(), data: { user: { id: 1, role: 'admin' } } }
          : { status: 201, headers: new Headers(), data: { ok: true, project: { id: 1, project_key: 'PROJ' }, counts: {} } };
      },
    };
    const badServerRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--no-comments'], {
      env,
      routeApp: badApp,
      deps: { fetch: createRichBacklogFetch().fetchMock },
    });
    assert.equal(badServerRes.code, 1);
    assert.ok(badServerRes.err.includes('不正な応答が返りました'));

    const makeProjFetch =
      (bigSize: number): BacklogFetch =>
      async (input) => {
        const p = new URL(input).pathname.replace('/api/v2', '');
        const m = /^\/projects\/([A-Z0-9_]+)$/.exec(p);
        if (m) return jsonRes({ id: m[1] === 'P1' ? 1 : m[1] === 'P2' ? 2 : 3, projectKey: m[1], name: m[1], useWiki: false });
        if (p === '/issues/count') return jsonRes({ count: 1 });
        if (p === '/issues') {
          const pid = Number(new URL(input).searchParams.get('projectId[]'));
          const key = pid === 1 ? 'P1' : pid === 2 ? 'P2' : 'P3';
          return jsonRes([
            {
              id: pid * 10,
              keyId: 1,
              issueKey: `${key}-1`,
              summary: 's',
              description: key === 'P2' && bigSize > 0 ? 'x'.repeat(bigSize) : 'ok',
            },
          ]);
        }
        return jsonRes([]);
      };
    const oversize = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'P1,P2', '--no-comments'], {
      env,
      routeApp,
      deps: { fetch: makeProjFetch(49 * 1024 * 1024), now: () => 33333 },
    });
    assert.equal(oversize.code, 2);
    assert.equal(oversize.tasklogRequests.filter((r) => r.method === 'POST').length, 0);
    assert.ok(fs.existsSync(path.join(scratch, 'tasklog-backlog-recovery-33333-P1.json')));
    assert.ok(fs.existsSync(path.join(scratch, 'tasklog-backlog-recovery-33333-P2.json')));

    let postCount = 0;
    const splitApp: RouteApp = {
      async request(p, opts) {
        if (p === '/api/auth/me') return routeApp.request(p, opts);
        return ++postCount === 1
          ? routeApp.request(p, opts)
          : { status: 500, headers: new Headers(), data: { error: { code: 'INTERNAL_ERROR', message: 'Boom' } } };
      },
    };
    const splitFail = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'P1,P2,P3', '--no-comments'], {
      env,
      routeApp: splitApp,
      deps: { fetch: makeProjFetch(0), now: () => 22222 },
    });
    assert.equal(splitFail.code, 1);
    assert.ok(splitFail.err.includes('取り込み完了済み: P1->P1'));
    assert.ok(splitFail.err.includes('送信中に失敗（成否不明・Tasklog 画面で確認してください）: P2'));
    assert.ok(splitFail.err.includes('未送信のプロジェクト（再実行時は -p P3 を指定）: P3'));
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(scratch, 'tasklog-backlog-recovery-22222.json'), 'utf8')).projects.map(
        (p: { project: { project_key: string } }) => p.project.project_key
      ),
      ['P2', 'P3']
    );

    // Fresh workspace for --dry-run and --all-projects --include-archived multi-project import.
    const fresh = await setupWorkspace();
    const { fetchMock } = createRichBacklogFetch();
    assert.equal(
      JSON.parse(
        (
          await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'PROJ', '--dry-run', '--json'], {
            env: { BACKLOG_API_KEY: 'bkey' },
            deps: { fetch: fetchMock },
          })
        ).out
      ).mode,
      'dry-run'
    );
    const spaceRes = await runCli(
      ['import', 'backlog', '-d', 'example.backlog.com', '--all-projects', '--include-archived', '--no-comments', '--json'],
      {
        env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: fresh.adminApiKey },
        routeApp: fresh.routeApp,
        deps: { fetch: fetchMock },
      }
    );
    assert.equal(spaceRes.code, 0, spaceRes.err);
    assert.deepEqual(
      JSON.parse(spaceRes.out).imported.projects.map((p: { project: { project_key: string } }) => p.project.project_key),
      ['PROJ', 'OLD']
    );

    // Streaming -o - awaits sequential writeLine backpressure and shares Search 1,000ms pacing; -o <file> --no-push writes without Tasklog requests.
    let nowMs = 0;
    const sleeps: number[] = [];
    let inFlightLines = 0;
    let maxInFlightLines = 0;
    const stdoutRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'P1,P2', '-o', '-', '--no-comments'], {
      env: { BACKLOG_API_KEY: 'bkey' },
      writeLine: async () => {
        inFlightLines++;
        maxInFlightLines = Math.max(maxInFlightLines, inFlightLines);
        await new Promise((r) => setTimeout(r, 1));
        inFlightLines--;
      },
      deps: {
        fetch: makeProjFetch(0),
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
        now: () => nowMs,
      },
    });
    assert.equal(stdoutRes.code, 0, stdoutRes.err);
    assert.equal(stdoutRes.tasklogRequests.length, 0);
    assert.equal(maxInFlightLines, 1);
    assert.deepEqual(
      JSON.parse(stdoutRes.out).projects.map((p: { project: { project_key: string } }) => p.project.project_key),
      ['P1', 'P2']
    );
    assert.deepEqual(sleeps, [1000, 1000, 1000]);

    const noPushFile = path.join(scratch, 'no-push.json');
    const noPushRes = await runCli(
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'P1', '-o', noPushFile, '--no-push', '--no-comments'],
      {
        env: { BACKLOG_API_KEY: 'bkey' },
        deps: { fetch: makeProjFetch(0) },
      }
    );
    assert.equal(noPushRes.code, 0, noPushRes.err);
    assert.equal(noPushRes.tasklogRequests.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(noPushFile, 'utf8')).project.project_key, 'P1');

    // Cross-project role reconciliation preserves member global role even under --invite-role guest when P1 comes first.
    const cross = await setupWorkspace();
    const aliceUser = { id: 950, userId: 'alice', name: 'Alice', mailAddress: 'alice@example.test', roleType: 2 };
    const crossFetch: BacklogFetch = async (input, init) => {
      const p = new URL(input).pathname.replace('/api/v2', '');
      if (p === '/projects/P1/users' || p === '/projects/P2/users') return jsonRes([aliceUser]);
      if (p === '/projects/P2/administrators') return jsonRes([aliceUser]);
      return makeProjFetch(0)(input, init);
    };
    const crossRes = await runCli(
      ['import', 'backlog', '-d', 'example.backlog.com', '-p', 'P1,P2', '--invite-role', 'guest', '--no-comments', '--json'],
      {
        env: { BACKLOG_API_KEY: 'bkey', TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: cross.adminApiKey },
        routeApp: cross.routeApp,
        deps: { fetch: crossFetch },
      }
    );
    assert.equal(crossRes.code, 0, crossRes.err);
    const aliceRow = cross.sqlite.prepare("SELECT id, role FROM users WHERE email = 'alice@example.test'").get() as {
      id: number;
      role: string;
    };
    assert.equal(aliceRow.role, 'member');
    assert.equal(
      (
        cross.sqlite
          .prepare(
            "SELECT pm.role FROM project_members pm JOIN projects p ON p.id = pm.project_id WHERE p.project_key = 'P2' AND pm.user_id = ?"
          )
          .get(aliceRow.id) as { role: string }
      ).role,
      'admin'
    );

    for (const pair of ['P1,P2', 'P2,P1']) {
      const dryJson = await runCli(
        ['import', 'backlog', '-d', 'example.backlog.com', '-p', pair, '--invite-role', 'guest', '--dry-run', '--no-comments', '--json'],
        {
          env: { BACKLOG_API_KEY: 'bkey' },
          deps: { fetch: crossFetch },
        }
      );
      assert.equal(dryJson.code, 0, dryJson.err);
      const parsedDry = JSON.parse(dryJson.out) as { notes: string[] };
      assert.equal(
        parsedDry.notes.some((n) => n.includes('guest として作成します')),
        false
      );
      assert.ok(parsedDry.notes.includes('P1: 他プロジェクトで管理者の roleType 2 ユーザー（1名）は新規招待時に member として作成します'));
    }

    // writeAtomicChunks completes multi-byte UTF-8 short writes and preserves existing output on write failure.
    const atomicDir = path.join(scratch, 'atomic-check');
    fs.mkdirSync(atomicDir, { recursive: true });
    const atomicOut = path.join(atomicDir, 'out.json');
    writeAtomicChunks(atomicOut, ['{"title":"日本語テスト","ok":true}'], (fd, buf, off, len) =>
      fs.writeSync(fd, buf, off, Math.min(5, len))
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(atomicOut, 'utf8')), { title: '日本語テスト', ok: true });

    const keepFile = path.join(atomicDir, 'keep.json');
    fs.writeFileSync(keepFile, '{"keep":true}\n', 'utf8');
    assert.throws(() =>
      writeAtomicChunks(keepFile, ['{"corrupt":"payload"}'], (fd, buf, off) => (off === 0 ? fs.writeSync(fd, buf, 0, 4) : 0))
    );
    assert.equal(fs.readFileSync(keepFile, 'utf8'), '{"keep":true}\n');
    assert.deepEqual(fs.readdirSync(atomicDir).sort(), ['keep.json', 'out.json']);

    // writeStreamLine drains and flushes every chunk on slow Writable streams.
    const slowChunks: Buffer[] = [];
    const slow = new Writable({
      highWaterMark: 32,
      write(chunk, _enc, cb) {
        setTimeout(() => {
          slowChunks.push(Buffer.from(chunk));
          cb();
        }, 2);
      },
    });
    for (let i = 0; i < 4; i++) await writeStreamLine(slow, 'a'.repeat(128));
    assert.equal(slow.writableLength, 0);
    assert.equal(Buffer.concat(slowChunks).length, 4 * 129);

    // Search 1,000ms pacing re-arms after transient 503 retries so subsequent Search calls still wait 1,000ms.
    let retryClock = 0;
    let countAttempts = 0;
    const countTimes: number[] = [];
    const issueTimes: number[] = [];
    const retryRes = await runCli(['import', 'backlog', '-d', 'example.backlog.com', '-p', 'P1', '-o', '-', '--no-comments'], {
      env: { BACKLOG_API_KEY: 'bkey' },
      deps: {
        fetch: async (input, init) => {
          const p = new URL(input).pathname.replace('/api/v2', '');
          if (p === '/issues/count') {
            countTimes.push(retryClock);
            if (++countAttempts === 1) return jsonRes({ errors: [{ message: 'busy' }] }, 503);
            return jsonRes({ count: 1 });
          }
          if (p === '/issues') issueTimes.push(retryClock);
          return makeProjFetch(0)(input, init);
        },
        sleep: async (ms) => {
          retryClock += ms;
        },
        now: () => retryClock,
      },
    });
    assert.equal(retryRes.code, 0, retryRes.err);
    assert.deepEqual(countTimes, [0, 1000]);
    assert.deepEqual(issueTimes, [2000]);
  });
});
