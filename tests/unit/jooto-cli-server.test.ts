import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchFrom, httpTransport } from '../../cli/src/http.ts';
import { importJooto } from '../../cli/src/import-jooto.ts';
import type { JootoImportDeps } from '../../cli/src/import-jooto.ts';
import type { Io } from '../../cli/src/io.ts';
import { serverKeys } from '../../cli/src/jooto/push.ts';
import { sqliteLoader } from '../../cli/src/jooto/sqlite-source.ts';
import { ImportRecord } from '../../cli/src/jooto/record.ts';
import { sendAttachments } from '../../cli/src/jooto/upload.ts';
import { decideUsers } from '../../cli/src/jooto/users.ts';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import { importReceipt } from '../../importers/receipt.ts';
import * as downloadRoute from '../../routes/api/attachments/[id]/download.ts';
import * as meRoute from '../../routes/api/auth/me.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as uploadRoute from '../../routes/api/projects/[key]/files/upload.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as wikiRoute from '../../routes/api/projects/[key]/wikis/[...wiki].ts';
import * as usersRoute from '../../routes/api/users/index.ts';
import { discardRejectedUpload, flushStorageDeletes } from '../../server/files.ts';
import type { Env } from '../../server/types.ts';
import { ApiError, UsageError } from '../../spec/client.ts';
import { jootoApiFixture } from '../helpers/jooto-api-fixture.ts';
import { buildJootoExportZip, FIXTURE_FILES, exportFiles } from '../helpers/jooto-export-fixture.ts';
import type { ExportFixtureOptions } from '../helpers/jooto-export-fixture.ts';
import { createMemoryBucket, createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

/*
 * `tasklog import jooto` against the real routes, over HTTP, so a difference between what the CLI sends and what the
 * server takes fails here and not on a user's import.
 */

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-jooto-server-'));
const servers: { stop(force?: boolean): unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
  fs.rmSync(scratch, { recursive: true, force: true });
});

const ROUTES = {
  '/api/auth/me': meRoute,
  '/api/users': usersRoute,
  '/api/projects/:key': projectRoute,
  '/api/projects/:key/wikis/:wiki{.+}': wikiRoute,
  '/api/projects/:key/files/upload': uploadRoute,
  '/api/issues/:key': issueRoute,
  '/api/attachments/:id/download': downloadRoute,
  '/api/migration/json/import': jsonImportRoute,
};

/** Stands between the CLI and the routes: answers a request itself, or passes it on with `forward`. */
export type Tap = (request: Request, forward: () => Promise<Response>) => Promise<Response>;

let cases = 0;

/** A Tasklog server on an empty port with the demo data, and a way to run the CLI against it as a seeded user. */
export async function tasklog(deps: Partial<JootoImportDeps> = {}) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const STORAGE = createMemoryBucket();
  const app = createRouteApp({ DB, STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, ROUTES);
  const seen: { method: string; path: string; status: number }[] = [];
  let tap: Tap = (_request, forward) => forward();
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const response = await tap(request, () => app.fetch(request));
      seen.push({ method: request.method, path: new URL(request.url).pathname, status: response.status });
      return response;
    },
  });
  servers.push(server);
  const home = path.join(scratch, `case-${++cases}`);
  fs.mkdirSync(home);
  const out: string[] = [];
  const err: string[] = [];
  /** Runs `tasklog import jooto` as the seeded user `handle`. */
  const run = async (argv: string[], handle = 'admin') => {
    out.length = 0;
    err.length = 0;
    seen.length = 0;
    const io: Io = {
      env: {
        TASKLOG_CONFIG: path.join(home, 'config.json'),
        ...(deps.jootoFetch ? { JOOTO_API_KEY: 'jooto-test-only' } : {}),
        TASKLOG_URL: server.url.origin,
        TASKLOG_API_KEY: seededApiKey(sqlite, handle),
      },
      out: (text) => void out.push(text),
      err: (text) => void err.push(text),
      interactive: false,
      readInput: () => Promise.resolve(''),
      inputLines: async function* () {},
      ask: () => Promise.resolve(''),
      connect: httpTransport,
      fetch: fetchFrom,
      run: () => {
        throw new Error('This test runs no program');
      },
      openBrowser: () => Promise.resolve(false),
      sleep: () => Promise.resolve(),
      now: () => 0,
    };
    const code = await importJooto(argv, io, { loadSqlite: sqliteLoader(), now: () => Date.now(), ...deps });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const count = (sql: string, ...params: (string | number)[]) => (sqlite.prepare(sql).get(...params) as { n: number }).n;
  const recordFiles = () => {
    const dir = path.join(home, 'imports');
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => path.join(dir, name)) : [];
  };
  /** A file as `handle` downloads it. */
  const download = async (id: number, handle = 'admin') => {
    const res = await fetch(new URL(`/api/attachments/${id}/download`, server.url), {
      headers: { 'X-API-Key': seededApiKey(sqlite, handle) },
    });
    assert.equal(res.status, 200);
    return new Uint8Array(await res.arrayBuffer());
  };
  return { sqlite, STORAGE, seen, run, count, home, recordFiles, download, url: server.url, setTap: (next: Tap) => void (tap = next) };
}

type Row = Record<string, unknown>;

const HEADER = 'リスト,タスク番号,タスク名,説明,ラベル,担当者,開始日,締切日,チェックリスト,チェックリスト項目,コメント';
const row = (cells: string[]) => cells.map((cell) => (/[",\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)).join(',');

export function writeCsv(name: string, rows: string[][]): string {
  const file = path.join(scratch, name);
  fs.writeFileSync(file, `﻿${[HEADER, ...rows.map(row)].join('\r\n')}\r\n`);
  return file;
}

const BOARD = [
  ['未着手', '1', '準備', '説明 1', '赤, 青', '山田 太郎', '2026-03-01T09:30:00+09:00', '2026-03-02', '手順', '一', '山田 太郎: 了解'],
  ['', '', '', '', '', '', '', '', '', '二', '利用者B: 確認します'],
  ['完了', '2', '確認', '', '青', '', '2026-03-05', '2026-03-06', '', '', ''],
];

const issuesOf = (count: (sql: string, ...params: string[]) => number, key: string) =>
  count('SELECT COUNT(*) AS n FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.project_key = ?', key);

describe('tasklog import jooto: public API v1', () => {
  it('pages through boards and imports the chosen board with dates, checklist, comments and a single attachment', async () => {
    const api = jootoApiFixture();
    const server = await tasklog({ jootoFetch: api.fetch });
    const list = await server.run(['--api', '--list-projects', '--json']);
    assert.deepEqual(JSON.parse(list.out).projects, [
      { name: '公開 API', archived: false },
      { name: '終了', archived: true },
    ]);
    assert.deepEqual(
      api.seen.map((url) => url.pathname),
      ['/v1/boards', '/v1/boards']
    );
    assert.equal(server.seen.length, 0);
    const cmd = ['--api', '-p', '公開 API', '--target-key', 'PUBLIC', '--json'];
    const dry = await server.run([...cmd, '--dry-run']);
    const report = JSON.parse(dry.out).exported[0];
    assert.deepEqual([report.issues, report.comments, report.items, report.attachments.send], [2, 1, 1, 1]);
    assert.ok(server.seen.every((r) => r.method === 'GET'));
    assert.ok(!api.seen.some((url) => url.pathname === '/v1/attachments/91'));
    const push = await server.run(cmd);
    assert.equal(push.code, 0);
    assert.doesNotMatch(push.out + push.err, /jooto-test-only/);
    const row = server.sqlite
      .prepare(
        "SELECT start_date, start_time, due_date, due_time, estimated_hours, actual_hours FROM issues WHERE issue_key = 'PUBLIC-102'"
      )
      .get();
    assert.deepEqual(
      { ...row },
      { start_date: '2026-05-03', start_time: '08:30', due_date: '2026-05-05', due_time: '15:15', estimated_hours: 2.5, actual_hours: 2 }
    );
    const file = server.sqlite
      .prepare("SELECT a.id FROM attachments a JOIN issues i ON i.id=a.issue_id WHERE i.issue_key='PUBLIC-102'")
      .get() as { id: number };
    assert.equal(new TextDecoder().decode(await server.download(file.id)), 'test');
    const again = await server.run(cmd);
    assert.equal(JSON.parse(again.out).imported.projects[0].state, 'skipped');
    assert.ok(server.seen.every((r) => r.method === 'GET'));
    assert.equal(api.seen.filter((url) => url.pathname === '/v1/attachments/91').length, 1);
    assert.ok(api.seen.every((url) => !url.pathname.startsWith('/v1/boards/8/')));
    for (const path of server.recordFiles()) assert.doesNotMatch(fs.readFileSync(path, 'utf8'), /jooto-test-only|sample@example/);
  });

  it('keeps the API destination stable when a board is renamed between --all-projects runs', async () => {
    const api = jootoApiFixture();
    let renamed = false;
    const server = await tasklog({
      jootoFetch: async (url, init) => {
        const res = await api.fetch(url, init);
        if (!renamed || url.pathname !== '/v1/boards') return res;
        const data = await res.json<{ boards: { title: string }[] }>();
        data.boards[0].title = 'Renamed board';
        return Response.json(data);
      },
    });
    const args = ['--api', '--all-projects', '--json'];
    const first = JSON.parse((await server.run(args)).out).imported.projects[0];
    renamed = true;
    const again = JSON.parse((await server.run(args)).out).imported.projects[0];
    assert.equal(again.state, 'skipped');
    assert.deepEqual(again.project, first.project);
    assert.equal(first.project.project_key, 'JT_7');
    assert.ok(server.seen.every((r) => r.method === 'GET'));
    await assert.rejects(server.run([...args, '--project-key', '公開 API=CHOSEN']), /--project-key.*対象にありません/);
    assert.ok(server.seen.every((r) => r.method === 'GET'));
    const override = await server.run([...args, '--project-key', 'Renamed board=CHOSEN', '--dry-run']);
    assert.equal(JSON.parse(override.out).exported[0].project_key, 'CHOSEN');
  });

  it('checks API destination key collisions before loading any tasks', async () => {
    const api = jootoApiFixture();
    const server = await tasklog({ jootoFetch: api.fetch });
    await assert.rejects(
      server.run(['--api', '--all-projects', '--include-archived', '--project-key', '公開 API=JT_8']),
      /移行先キーが重複/
    );
    assert.ok(api.seen.every((url) => url.pathname === '/v1/boards'));
    assert.ok(server.seen.every((r) => r.method === 'GET'));
  });

  it('uses the unchanged snapshot for retries when the optional organization ID is absent', async () => {
    const api = jootoApiFixture((url) => (url.pathname === '/v1/organization' ? Response.json({ name: '名称のみ' }) : undefined));
    const server = await tasklog({ jootoFetch: api.fetch });
    const cmd = ['--api', '-p', '公開 API', '--target-key', 'NOORG', '--json'];
    const result = await server.run(cmd);
    assert.match(result.err, /組織 ID/);
    assert.equal(JSON.parse((await server.run(cmd)).out).imported.projects[0].state, 'skipped');
    assert.ok(server.seen.every((r) => r.method === 'GET'));
  });

  it('resumes the same API board after edits, without sending a changed attachment plan or crossing organizations', async () => {
    const api = jootoApiFixture();
    let version = 0;
    let organization = 1;
    const server = await tasklog({
      jootoFetch: async (url, init) => {
        const res = await api.fetch(url, init);
        if (url.pathname === '/v1/organization') return Response.json({ id: organization });
        if (url.pathname === '/v1/attachments/91' && version === 0) return new Response('tes');
        if (url.pathname.endsWith('/tasks') && version > 0) {
          const data = await res.json<{ tasks: { name: string; task_number: number }[] }>();
          data.tasks[0].name = '更新後';
          if (version === 1) data.tasks[0].task_number += 100;
          return Response.json(data);
        }
        return res;
      },
    });
    const cmd = ['--api', '-p', '公開 API', '--target-key', 'APICONT', '--json'];
    await assert.rejects(server.run(cmd), /attachments\/91/);
    assert.equal(issuesOf(server.count, 'APICONT'), 2);
    version = 1;
    await assert.rejects(server.run(cmd), /添付.*変わ/);
    assert.ok(server.seen.every((r) => r.method === 'GET'));
    version = 2;
    organization = 2;
    await assert.rejects(server.run(cmd), /既に使われています/);
    assert.ok(server.seen.every((r) => r.method === 'GET'));
    organization = 1;
    const result = await server.run(cmd);
    assert.equal(JSON.parse(result.out).imported.projects[0].state, 'resumed');
    assert.equal(
      server.count("SELECT COUNT(*) AS n FROM attachments a JOIN issues i ON i.id=a.issue_id WHERE i.issue_key='APICONT-102'"),
      1
    );
    assert.equal(server.count("SELECT COUNT(*) AS n FROM issues WHERE issue_key='APICONT-102' AND summary='見積もり'"), 1);
    assert.equal(server.count("SELECT COUNT(*) AS n FROM projects WHERE project_key LIKE 'APICONT%'"), 1);
    assert.equal(JSON.parse((await server.run(cmd)).out).imported.projects[0].state, 'skipped');
  });

  it('retries an upload normally after the server definitively rejected it before saving', async () => {
    for (const status of [400, 401, 403, 404, 413, 429]) {
      const server = await tasklog({ jootoFetch: jootoApiFixture().fetch });
      const cmd = ['--api', '-p', '公開 API', '--target-key', `REFUSED${status}`, '--json'];
      server.setTap((request, forward) =>
        new URL(request.url).pathname.endsWith('/files/upload') ? Promise.resolve(new Response(null, { status })) : forward()
      );
      await assert.rejects(server.run(cmd), (err) => err instanceof ApiError && err.status === status);
      server.setTap((_request, forward) => forward());
      const done = await server.run(cmd);
      assert.equal(JSON.parse(done.out).imported.projects[0].attachments.sent, 1);
      assert.deepEqual(
        server.seen.filter((r) => r.method === 'POST').map((r) => r.path),
        [`/api/projects/REFUSED${status}/files/upload`]
      );
    }
  });

  it('distinguishes a D1 SQLite rejection from a transport error while the upload may still commit', async () => {
    const { DB } = createMemoryDb();
    const STORAGE = createMemoryBucket();
    const key = 'JOOTO/document.txt';
    await STORAGE.put(key, 'body');
    const env = { DB, STORAGE } as unknown as Env;
    await discardRejectedUpload(env, key, new Error('D1_ERROR: Network connection lost'));
    assert.ok(await STORAGE.head(key));
    await discardRejectedUpload(env, key, new Error('D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT'));
    assert.equal(await STORAGE.head(key), null);
  });

  it('leaves the rejected upload queued until file storage accepts the deletion', async () => {
    const { DB, sqlite } = createMemoryDb();
    const STORAGE = createMemoryBucket();
    const key = 'JOOTO/pending.txt';
    await STORAGE.put(key, 'body');
    const env = { DB, STORAGE } as unknown as Env;
    const unavailable = {
      ...STORAGE,
      delete: async () => {
        throw new Error('unavailable');
      },
    };
    await discardRejectedUpload({ DB, STORAGE: unavailable } as unknown as Env, key, new Error('D1_ERROR: rejected: SQLITE_CONSTRAINT'));
    assert.ok(await STORAGE.head(key));
    assert.equal(sqlite.prepare('SELECT r2_key FROM pending_storage_deletes').get()?.r2_key, key);
    await flushStorageDeletes(env);
    assert.equal(await STORAGE.head(key), null);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM pending_storage_deletes').get()?.n, 0);
  });

  it('discards unreferenced file bytes when SQLite rejects the attachment and sends them once on confirmed retry', async () => {
    const { run, count, sqlite, STORAGE, seen } = await tasklog({ jootoFetch: jootoApiFixture().fetch });
    const cmd = ['--api', '-p', '公開 API', '--target-key', 'REJECTEDFILE', '--json'];
    const keys = () => [...STORAGE.objects.keys()].filter((key) => key.startsWith('REJECTEDFILE/'));
    const rows = () => count("SELECT count(*) AS n FROM attachments WHERE r2_key LIKE 'REJECTEDFILE/%'");
    sqlite.exec("CREATE TRIGGER reject_file BEFORE INSERT ON attachments BEGIN SELECT RAISE(ABORT, 'attachment refused'); END");
    await assert.rejects(run(cmd), (err) => err instanceof ApiError && err.status === 500);
    assert.equal(rows(), 0);
    assert.deepEqual(keys(), []);
    sqlite.exec('DROP TRIGGER reject_file');
    await assert.rejects(run(cmd), /--resend/);
    assert.ok(seen.every((r) => r.method === 'GET'));
    await run([...cmd, '--resend']);
    assert.equal(rows(), 1);
    assert.equal(keys().length, 1);
    assert.equal(new TextDecoder().decode(STORAGE.objects.get(keys()[0])), 'test');
  });

  it('retains a stored attachment when SQLite reports an error after the row was inserted', async () => {
    const { run, sqlite, seen, download } = await tasklog({ jootoFetch: jootoApiFixture().fetch });
    const cmd = ['--api', '-p', '公開 API', '--target-key', 'STORED', '--json'];
    // RAISE(FAIL) preserves the row that caused this AFTER trigger to fire.
    sqlite.exec("CREATE TRIGGER late_error AFTER INSERT ON attachments BEGIN SELECT RAISE(FAIL, 'late error'); END");
    await assert.rejects(run(cmd), (err) => err instanceof ApiError && err.status === 500);
    const file = sqlite.prepare("SELECT id FROM attachments WHERE r2_key LIKE 'STORED/%'").get() as { id: number };
    assert.equal(new TextDecoder().decode(await download(file.id)), 'test');
    const done = await run(cmd);
    assert.equal(JSON.parse(done.out).imported.projects[0].attachments.found, 1);
    assert.ok(seen.every((r) => r.method === 'GET'));
  });

  it('does not repeat an upload that may still be in flight, and reconciles a late success', async () => {
    const server = await tasklog({ jootoFetch: jootoApiFixture().fetch });
    const cmd = ['--api', '-p', '公開 API', '--target-key', 'SLOW', '--json'];
    let finish: (() => Promise<Response>) | undefined;
    server.setTap(async (request, forward) => {
      if (!new URL(request.url).pathname.endsWith('/files/upload')) return forward();
      const delayed = new Request(request.url, { method: 'POST', headers: request.headers, body: await request.arrayBuffer() });
      finish = () => fetch(delayed);
      return new Response('still processing', { status: 504 });
    });
    await assert.rejects(server.run(cmd), /HTTP 504/);
    assert.ok(finish);
    server.setTap((_request, forward) => forward());
    await assert.rejects(server.run(cmd), /資料\.txt.*--resend/);
    assert.ok(server.seen.every((r) => r.method === 'GET'));
    assert.equal((await finish()).status, 201);
    const done = await server.run(cmd);
    assert.equal(JSON.parse(done.out).imported.projects[0].attachments.found, 1);
    assert.ok(server.seen.every((r) => r.method === 'GET'));
    assert.equal(server.count("SELECT COUNT(*) AS n FROM attachments a JOIN issues i ON i.id=a.issue_id WHERE i.issue_key='SLOW-102'"), 1);
  });

  it('allows an explicit resend if the ambiguous upload never arrived', async () => {
    const server = await tasklog({ jootoFetch: jootoApiFixture().fetch });
    const cmd = ['--api', '-p', '公開 API', '--target-key', 'RESENT', '--json'];
    server.setTap((request, forward) =>
      new URL(request.url).pathname.endsWith('/files/upload') ? Promise.resolve(new Response(null, { status: 502 })) : forward()
    );
    await assert.rejects(server.run(cmd), /HTTP 502/);
    server.setTap((_request, forward) => forward());
    await assert.rejects(server.run(cmd), /--resend/);
    const done = await server.run([...cmd, '--resend']);
    assert.equal(JSON.parse(done.out).imported.projects[0].attachments.sent, 1);
    assert.equal(server.count("SELECT COUNT(*) AS n FROM projects WHERE project_key LIKE 'RESENT%'"), 1);
  });

  it('writes portable JSON without contacting Tasklog or requesting omitted details', async () => {
    const api = jootoApiFixture();
    const server = await tasklog({ jootoFetch: api.fetch });
    const result = await server.run(['--api', '--all-projects', '--no-comments', '--no-attachments', '-o', '-']);
    const data = JSON.parse(result.out);
    assert.equal(data.issues.length, 2);
    assert.ok(data.issues.every((issue: { comments: unknown[] }) => issue.comments.length === 0));
    assert.equal(data.issues[0].checklists[0].items[0].checked, 1);
    assert.equal(data.issues[0].checklists[0].items[0].due_time, '15:00');
    assert.deepEqual(data.issues[0].assignee_refs, ['u11']);
    assert.deepEqual(data.issues[0].category_names, ['確認']);
    assert.ok(api.seen.every((url) => !/(comments|attachments)/.test(url.pathname)));
    assert.equal(server.seen.length, 0);
    assert.doesNotMatch(result.out + result.err, /jooto-test-only/);
  });

  it('stops before posting when a page is missing or the API refuses access, and keeps error bodies private', async () => {
    for (const response of [
      () => Response.json({ boards: [], page: 2, per_page: 1, total: 2, total_pages: 2 }),
      () => new Response('jooto-test-only', { status: 403 }),
    ]) {
      const api = jootoApiFixture((url) => (url.searchParams.get('page') === '2' ? response() : undefined));
      const server = await tasklog({ jootoFetch: api.fetch });
      await assert.rejects(server.run(['--api', '--all-projects']), (error: Error) => {
        assert.match(error.message, /Jooto API/);
        assert.doesNotMatch(error.message, /jooto-test-only/);
        return true;
      });
      assert.ok(server.seen.every((r) => r.method === 'GET'));
    }
  });
});

describe('tasklog import jooto: sending', () => {
  it('imports an old CSV in one request, preserves names without assuming identity, and keeps a private record', async () => {
    const { run, count, seen, sqlite, recordFiles } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_合成ボード.csv', BOARD);
    const result = await run([csv, '--target-key', 'SYNTH']);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(
      seen.filter((request) => request.method !== 'GET').map((request) => `${request.method} ${request.path} ${request.status}`),
      ['POST /api/migration/json/import 201']
    );
    assert.match(result.out, /取り込みました: SYNTH \(合成ボード\) \[課題 2件 \/ コメント 2件 \/ 紐付け 0名/);
    assert.equal(issuesOf(count, 'SYNTH'), 2);
    const comments = sqlite
      .prepare(
        `SELECT u.user_id AS author, c.content FROM issue_comments c JOIN issues i ON i.id = c.issue_id
           JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = c.created_by WHERE p.project_key = 'SYNTH' ORDER BY c.id`
      )
      .all();
    assert.deepEqual(
      comments.map((comment) => ({ ...comment })),
      [
        { author: 'admin', content: '**山田 太郎**（Jooto での投稿者）\n\n了解' },
        { author: 'admin', content: '**利用者B**（Jooto での投稿者）\n\n確認します' },
      ]
    );
    const home = sqlite
      .prepare("SELECT w.content FROM wikis w JOIN projects p ON p.id = w.project_id WHERE p.project_key = 'SYNTH' AND w.name = 'Home'")
      .get() as { content: string };
    assert.match(home.content, /Jooto（旧エクスポート CSV） から移行したプロジェクトです。/);

    const [file] = recordFiles();
    const fd = fs.openSync(file, 'r');
    try {
      assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
      const text = fs.readFileSync(fd, 'utf8');
      assert.doesNotMatch(text, /合成ボード|山田|利用者B|@|pk_/);
      assert.equal(Object.values(JSON.parse(text).imports as Record<string, { status: string }>)[0].status, 'done');
    } finally {
      fs.closeSync(fd);
    }
  });

  it('never grants membership to a namesake unless the importer explicitly maps them', async () => {
    const { run, sqlite, home, count } = await tasklog();
    const person = sqlite.prepare("SELECT id,name FROM users WHERE user_id='sato'").get() as { id: number; name: string };
    const csv = writeCsv(
      'name-only.csv',
      BOARD.map((row) => row.map((cell) => cell.replace('山田 太郎', person.name)))
    );
    const membership = (key: string) =>
      count(
        'SELECT count(*) AS n FROM project_members pm JOIN projects p ON p.id=pm.project_id WHERE p.project_key=? AND pm.user_id=?',
        key,
        person.id
      );
    await run([csv, '--target-key', 'UNMAPPED']);
    assert.equal(membership('UNMAPPED'), 0);
    assert.equal(count("SELECT count(*) AS n FROM issues WHERE issue_key='UNMAPPED-1' AND assignee_id IS NULL"), 1);
    const map = path.join(home, 'user-map.json');
    fs.writeFileSync(map, JSON.stringify({ [`name:${person.name}`]: person.id }));
    await run([csv, '--target-key', 'EXPLICIT', '--user-map', map]);
    assert.equal(membership('EXPLICIT'), 1);
    assert.equal(count("SELECT count(*) AS n FROM issues WHERE issue_key='EXPLICIT-1' AND assignee_id=?", person.id), 1);
  });

  it('stops before sending if the server returns an invalid user list or a different project', async () => {
    const { run, setTap, seen } = await tasklog();
    const csv = writeCsv('unexpected-response.csv', BOARD);
    for (const [url, body] of [
      ['/api/users', { ok: true }],
      ['/api/users', { users: [{ id: 1 }] }],
      ['/api/projects/CHECK', { project: { id: 1, project_key: 'OTHER' } }],
    ] as const) {
      setTap((request, forward) => (new URL(request.url).pathname === url ? Promise.resolve(Response.json(body)) : forward()));
      await assert.rejects(run([csv, '--target-key', 'CHECK']), /不正な応答/);
      assert.ok(seen.every((request) => request.method === 'GET'));
    }
  });

  it('does not accept a project unrelated to the requested key as the result of a push', async () => {
    const { run, setTap } = await tasklog();
    const csv = writeCsv('wrong-project.csv', BOARD);
    setTap((request, forward) =>
      request.method === 'POST'
        ? Promise.resolve(
            Response.json(
              { ok: true, project: { id: 11, project_key: 'OTHER' }, counts: { issues: 2, comments: 2, wikis: 1 } },
              { status: 201 }
            )
          )
        : forward()
    );
    await assert.rejects(run([csv, '--target-key', 'EXPECTED']), /不正な応答/);
  });

  it('does not record success when the import response omits the issues it was sent', async () => {
    const { run, setTap, recordFiles, seen } = await tasklog();
    const csv = writeCsv('truncated.csv', BOARD);
    setTap((request, forward) =>
      request.method === 'POST'
        ? Promise.resolve(
            Response.json(
              { ok: true, project: { id: 11, project_key: 'SHORT' }, counts: { issues: 0, comments: 0, wikis: 0 } },
              { status: 201 }
            )
          )
        : forward()
    );
    await assert.rejects(run([csv, '--target-key', 'SHORT']), /件数/);
    const [file] = recordFiles();
    const records = JSON.parse(fs.readFileSync(file, 'utf8')).imports as Record<string, { status: string }>;
    assert.deepEqual(
      Object.values(records).map((record) => record.status),
      ['sending']
    );
    await assert.rejects(run([csv, '--target-key', 'SHORT']), /--resend/);
    assert.ok(seen.every((request) => request.method === 'GET'));
  });

  it('skips a recorded project and requires explicit confirmation when it is no longer visible', async () => {
    const { run, count, seen, sqlite } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_再実行.csv', BOARD);
    assert.equal((await run([csv, '--target-key', 'AGAIN'])).code, 0);
    const projects = count('SELECT COUNT(*) AS n FROM projects');

    const again = await run([csv, '--target-key', 'AGAIN']);
    assert.equal(again.code, 0, again.err);
    assert.match(again.err, /取り込み済みのため飛ばしました（AGAIN。もう一度作るには --target-key で別のキーを指定してください）/);
    assert.equal(count('SELECT COUNT(*) AS n FROM projects'), projects);
    assert.ok(seen.every((request) => request.method === 'GET'));

    await assert.rejects(run([csv, '--target-key', 'AGAIN'], 'tanaka'), /前回の.*確認できません.*--resend/);
    assert.ok(seen.every((r) => r.method === 'GET'));
    assert.equal(count('SELECT COUNT(*) AS n FROM projects'), projects);
    sqlite.prepare("DELETE FROM projects WHERE project_key = 'AGAIN'").run();
    await assert.rejects(run([csv, '--target-key', 'AGAIN']), /--resend/);
    const after = await run([csv, '--target-key', 'AGAIN', '--resend']);
    assert.equal(after.code, 0, after.err);
    assert.equal(issuesOf(count, 'AGAIN'), 2);
  });

  it('stops before sending when the key is taken and the record knows nothing of it', async () => {
    const { run, count, seen } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_使用中.csv', BOARD);
    const preview = await run([csv, '--target-key', 'WEB', '--dry-run', '--json']);
    assert.equal(JSON.parse(preview.out).ok, false);
    const taken = await run([csv, '--target-key', 'WEB']).catch((e: Error) => e);
    assert.ok(taken instanceof UsageError);
    assert.match(taken.message, /プロジェクトキー WEB は既に使われています。--target-key で別のキーを指定してください/);
    assert.ok(seen.every((request) => request.method === 'GET'));
    assert.equal(count("SELECT COUNT(*) AS n FROM projects WHERE project_key LIKE 'WEB_%'"), 0);
  });

  it('warns when the server gives another key than the one asked for, and goes on with it', async () => {
    const { run, count, sqlite } = await tasklog();
    // A project sato is not in is a 404 to sato, so the key looks free; the server then takes the next one.
    sqlite.prepare("INSERT INTO projects (project_key, name, created_by) VALUES ('HIDDEN', '見えない', 1)").run();
    const csv = writeCsv('2026-12-08_120000_見えない.csv', BOARD);
    const result = await run([csv, '--target-key', 'HIDDEN'], 'sato');
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /警告: プロジェクトキー HIDDEN は使われていたため、HIDDEN_2 として取り込みました/);
    assert.equal(issuesOf(count, 'HIDDEN_2'), 2);
    const again = await run([csv, '--target-key', 'HIDDEN'], 'sato');
    assert.match(again.err, /取り込み済みのため飛ばしました（HIDDEN_2。/);
  });

  it('asks for a key the server keeps as it is when two boards are given one key of 19 letters', async () => {
    const { run, count } = await tasklog();
    const zip = path.join(scratch, 'two-boards-19-letters.zip');
    fs.writeFileSync(zip, buildJootoExportZip());
    const key = 'ABCDEFGHIJKLMNOPQRS';
    const result = await run([zip, '--all-projects', '--project-key', `開発 Alpha=${key}`, '--project-key', `営業チーム=${key}`]);
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.err, /使われていたため/);
    assert.match(
      result.out,
      new RegExp(`取り込みました: ${key} \\(開発 Alpha\\)[^\\n]*\\n取り込みました: ABCDEFGHIJKLMNOPQR_2 \\(営業チーム\\)`)
    );
    assert.equal(count("SELECT COUNT(*) AS n FROM projects WHERE project_key LIKE 'ABCDEFGHIJKLMNOPQR%'"), 2);
  });

  it('puts every author name on top and links no one by name when the importer is not an administrator', async () => {
    const { run, sqlite } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_一般.csv', BOARD);
    const result = await run([csv, '--target-key', 'MEMBER'], 'sato');
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /スペース管理者でないため/);
    const contents = sqlite
      .prepare(
        "SELECT c.content FROM issue_comments c JOIN issues i ON i.id = c.issue_id JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'MEMBER' ORDER BY c.id"
      )
      .all()
      .map((comment) => (comment as { content: string }).content);
    assert.deepEqual(contents, ['**山田 太郎**（Jooto での投稿者）\n\n了解', '**利用者B**（Jooto での投稿者）\n\n確認します']);
  });

  it('rejects an empty mapping key and excludes comment-only users when comments are omitted', async () => {
    const { run, seen } = await tasklog();
    const csv = writeCsv('comment-only.csv', BOARD);
    const map = path.join(scratch, 'blank-key.json');
    fs.writeFileSync(map, JSON.stringify({ '': 'someone@example.com' }));
    await assert.rejects(run([csv, '--user-map', map, '--dry-run']), /キー/);
    assert.equal(seen.length, 0);
    const preview = await run([csv, '--no-comments', '--dry-run', '--json']);
    const summary = JSON.parse(preview.out).exported[0];
    assert.equal(summary.comments, 0);
    assert.deepEqual(
      summary.users.map((user: { name: string }) => user.name),
      ['山田 太郎']
    );
  });

  it('follows the user map: null links no one, an id links that user, an email links by it', async () => {
    const { run, sqlite } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_対応表.csv', BOARD);
    const map = path.join(scratch, 'map.json');
    const satoId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
    fs.writeFileSync(map, JSON.stringify({ 'name:山田 太郎': null, 'name:利用者B': satoId }));
    const dry = await run([csv, '--target-key', 'MAPPED', '--user-map', map, '--dry-run']);
    assert.match(dry.out, /山田 太郎\s+結び付けなし\s+対応表/);
    assert.match(dry.out, new RegExp(`利用者B\\s+既存のユーザー（ID ${satoId}）\\s+対応表`));
    assert.match(dry.out, /Tasklog: 新しいプロジェクトとして作る/);

    assert.equal((await run([csv, '--target-key', 'MAPPED', '--user-map', map])).code, 0);
    // A past author is linked to their comment without joining the project.
    assert.equal(
      sqlite
        .prepare("SELECT 1 FROM project_members pm JOIN projects p ON pm.project_id=p.id WHERE p.project_key='MAPPED' AND pm.user_id=?")
        .get(satoId),
      undefined
    );
    const authors = sqlite
      .prepare(
        "SELECT u.user_id AS author FROM issue_comments c JOIN issues i ON i.id = c.issue_id JOIN projects p ON p.id = i.project_id JOIN users u ON u.id = c.created_by WHERE p.project_key = 'MAPPED' ORDER BY c.id"
      )
      .all()
      .map((comment) => (comment as { author: string }).author);
    assert.deepEqual(authors, ['admin', 'sato']);

    fs.writeFileSync(map, JSON.stringify({ 'name:利用者B': 'tanaka@tasklog.example' }));
    const byEmail = await run([csv, '--target-key', 'BYMAIL', '--user-map', map, '--dry-run']);
    assert.match(byEmail.out, /利用者B\s+既存のユーザー（ID \d+）\s+対応表/);
  });

  it('links no one for a user map id the server does not have, and keeps the author name in the comment', async () => {
    const { run, sqlite } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_無いID.csv', BOARD);
    const map = path.join(scratch, 'unknown-id.json');
    fs.writeFileSync(map, JSON.stringify({ 'name:山田 太郎': 99999 }));
    const dry = await run([csv, '--target-key', 'NOID', '--user-map', map, '--dry-run']);
    assert.match(dry.out, /山田 太郎\s+結び付けなし\s+対応表/);
    assert.match(dry.err, /--user-map の「name:山田 太郎」のユーザー ID 99999 は Tasklog にいないため、結び付けません/);

    const result = await run([csv, '--target-key', 'NOID', '--user-map', map]);
    assert.equal(result.code, 0, result.err);
    const first = sqlite
      .prepare(
        "SELECT c.content FROM issue_comments c JOIN issues i ON i.id = c.issue_id JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'NOID' ORDER BY c.id LIMIT 1"
      )
      .get() as { content: string };
    assert.equal(first.content, '**山田 太郎**（Jooto での投稿者）\n\n了解');

    for (const bad of [0, -1, 1.5, 'someone@', 'a b@example.com']) {
      fs.writeFileSync(map, JSON.stringify({ 'name:山田 太郎': bad }));
      await assert.rejects(
        run([csv, '--target-key', 'NOID2', '--user-map', map, '--dry-run']),
        /メールアドレス、ユーザー ID（数値）、null のどれか/
      );
    }
  });

  it('uses an exact display name in a name: override, including trailing spaces', async () => {
    const api = jootoApiFixture();
    const server = await tasklog({
      jootoFetch: async (url, init) => {
        const result = await api.fetch(url, init);
        if (!url.pathname.endsWith('/users')) return result;
        const data = await result.json<{ users: { display_name: string }[] }>();
        data.users[0].display_name = 'Alice ';
        return Response.json(data);
      },
    });
    const map = path.join(server.home, 'map.json');
    fs.writeFileSync(map, JSON.stringify({ 'name:Alice': 1, 'name:Alice ': null }));
    const cmd = ['--api', '-p', '公開 API', '--target-key', 'EXACT', '--user-map', map];
    assert.match((await server.run([...cmd, '--dry-run'])).out, /結び付けなし/);
    await server.run(cmd);
    assert.equal(server.count("SELECT COUNT(*) AS n FROM users WHERE email='sample@example.com'"), 0);
    assert.equal(server.count("SELECT COUNT(*) AS n FROM issues WHERE issue_key='EXACT-102' AND assignee_id IS NULL"), 1);
  });

  it('protects email matches against changes after preflight and distinguishes undisclosed accounts', async () => {
    const server = await tasklog({ jootoFetch: jootoApiFixture().fetch });
    const cmd = ['--api', '-p', '公開 API', '--target-key', 'EXPECTED'];
    const id = Number(
      server.sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES ('waiting', 'sample@example.com', '招待中', '', 'member', 'invited', '#4655C4')"
        )
        .run().lastInsertRowid
    );
    const preview = await server.run([...cmd, '--dry-run']);
    assert.ok(preview.out.includes(`既存のユーザー（ID ${id}）`));
    assert.match((await server.run([...cmd, '--dry-run'], 'sato')).out, /サーバーで照合（未確認）/);
    const map = path.join(server.home, 'map.json');
    fs.writeFileSync(map, JSON.stringify({ ' SAMPLE@example.COM ': null }));
    assert.match((await server.run([...cmd, '--dry-run', '--user-map', map])).out, /結び付けなし/);
    fs.writeFileSync(map, JSON.stringify({ 'SAMPLE@example.com': null, 'sample@example.com': id }));
    await assert.rejects(server.run([...cmd, '--dry-run', '--user-map', map]), /重複/);
    let matched = false;
    server.setTap(async (request, forward) => {
      if (request.method === 'POST' && new URL(request.url).pathname === '/api/migration/json/import') {
        const body = await request.clone().json<{ expected_user_links?: Record<string, number> }>();
        matched = body.expected_user_links?.u11 === id;
        server.sqlite.prepare("UPDATE users SET email='changed@example.com' WHERE id=?").run(id);
      }
      return forward();
    });
    await assert.rejects(server.run(cmd), /一致先が変更/);
    assert.equal(matched, true);
    assert.equal(issuesOf(server.count, 'EXPECTED'), 0);
  });

  it('links a user map id of an invited account for an administrator, and sends it as it is for a member', async () => {
    const { run, sqlite } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_招待中.csv', BOARD);
    const invited = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES ('waiting', 'waiting@example.com', '招待中', '', 'member', 'invited', '#4655C4')"
        )
        .run().lastInsertRowid
    );
    const map = path.join(scratch, 'invited.json');
    fs.writeFileSync(map, JSON.stringify({ 'name:山田 太郎': invited }));
    const people = (key: string) => ({
      ...(sqlite
        .prepare(
          'SELECT u.user_id AS assignee FROM issues i JOIN projects p ON p.id = i.project_id LEFT JOIN users u ON u.id = i.assignee_id WHERE p.project_key = ? AND i.key_id = 1'
        )
        .get(key) as Row),
      ...(sqlite
        .prepare(
          `SELECT u.user_id AS author, c.content FROM issue_comments c JOIN issues i ON i.id = c.issue_id JOIN projects p ON p.id = i.project_id
             JOIN users u ON u.id = c.created_by WHERE p.project_key = ? ORDER BY c.id LIMIT 1`
        )
        .get(key) as Row),
    });

    const dry = await run([csv, '--target-key', 'INVADM', '--user-map', map, '--dry-run']);
    assert.match(dry.out, new RegExp(`山田 太郎\\s+既存のユーザー（ID ${invited}）\\s+対応表`));
    assert.equal((await run([csv, '--target-key', 'INVADM', '--user-map', map])).code, 0);
    assert.deepEqual(people('INVADM'), { assignee: 'waiting', author: 'waiting', content: '了解' });

    const member = await run([csv, '--target-key', 'INVMEM', '--user-map', map], 'sato');
    assert.equal(member.code, 0, member.err);
    assert.match(
      member.err,
      new RegExp(
        `「name:山田 太郎」のユーザー ID ${invited} は Tasklog の有効なユーザーにいません。スペース管理者でないため招待中などのアカウントか確かめられず、ID のまま送ります`
      )
    );
    assert.deepEqual(people('INVMEM'), { assignee: 'waiting', author: 'sato', content: '**山田 太郎**（Jooto での投稿者）\n\n了解' });
  });

  it('stops a guest before anything is read or sent', async () => {
    const { run, sqlite, seen } = await tasklog();
    sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = 'tanaka'").run();
    const csv = writeCsv('2026-12-08_120000_ゲスト.csv', BOARD);
    await assert.rejects(run([csv], 'tanaka'), /ゲストアカウントではプロジェクトをインポートできません/);
    assert.deepEqual(
      seen.map((request) => request.path),
      ['/api/auth/me']
    );
  });

  it('sends nothing when a project is over the body limit', async () => {
    const { run, seen } = await tasklog({ limits: { body: 2_000, attachment: 25 * 1024 * 1024 } });
    const csv = writeCsv('2026-12-08_120000_大きい.csv', [['未着手', '1', '大きい', 'あ'.repeat(1_000), '', '', '', '', '', '', '']]);
    await assert.rejects(run([csv, '--target-key', 'LARGE']), /JSON が上限（48MB）を超えるため送れません: 大きい。--no-comments/);
    assert.ok(seen.every((request) => request.method === 'GET'));
  });
});

describe('tasklog import jooto: when a send was cut off', () => {
  /**
   * A run by `handle` asking for `key` whose POST gets no answer: it reaches the server first when `reached`, as when
   * the connection drops on the way back, and is turned away before it does otherwise.
   */
  async function cutOff(key: string, options: { handle?: string; reached?: boolean; csv?: string } = {}) {
    const { handle = 'admin', reached = true } = options;
    const server = await tasklog();
    const csv = options.csv ?? writeCsv(`2026-12-08_120000_${key}.csv`, BOARD);
    return { ...server, csv, ...(await cutOffOn(server, csv, key, handle, reached)) };
  }

  async function cutOffOn(server: Awaited<ReturnType<typeof tasklog>>, csv: string, key: string, handle: string, reached: boolean) {
    let drop = true;
    server.setTap(async (request, forward) => {
      if (!drop || request.method !== 'POST') return forward();
      drop = false;
      if (reached) await forward();
      return new Response('upstream went away', { status: 502 });
    });
    await assert.rejects(server.run([csv, '--target-key', key], handle));
    server.setTap((_request, forward) => forward());
    const file = server.recordFiles().find((name) => name.endsWith('.json'))!;
    const recorded = () =>
      Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).imports as Record<string, { status: string; import_id: string }>);
    assert.deepEqual(
      recorded().map((entry) => entry.status),
      ['sending']
    );
    return { status: () => recorded()[0].status, importId: recorded()[0].import_id };
  }

  /** A project with `key` that the member `tanaka` cannot see. */
  const hide = (sqlite: Awaited<ReturnType<typeof tasklog>>['sqlite'], key: string) =>
    sqlite
      .prepare(
        "INSERT INTO projects (project_key, name, created_by) VALUES (?, '見えない', (SELECT id FROM users WHERE user_id = 'admin'))"
      )
      .run(key);

  const homeContent = (sqlite: Awaited<ReturnType<typeof tasklog>>['sqlite'], key: string) =>
    (
      sqlite
        .prepare("SELECT w.content FROM wikis w JOIN projects p ON p.id = w.project_id WHERE p.project_key = ? AND w.name = 'Home'")
        .get(key) as { content: string }
    ).content;

  /** A run of two boards of a ZIP both given `key` by `tanaka`, whose second POST reaches the server but gets no answer. */
  async function cutOffSecondBoard(server: Awaited<ReturnType<typeof tasklog>>, key: string, name: string) {
    const zip = path.join(scratch, name);
    fs.writeFileSync(zip, buildJootoExportZip());
    const argv = [zip, '--all-projects', '--project-key', `開発 Alpha=${key}`, '--project-key', `営業チーム=${key}`, '--no-attachments'];
    let posts = 0;
    server.setTap(async (request, forward) => {
      const response = await forward();
      if (request.method === 'POST' && ++posts === 2) return new Response('upstream went away', { status: 502 });
      return response;
    });
    await assert.rejects(server.run(argv, 'tanaka'));
    server.setTap((_request, forward) => forward());
    return argv;
  }

  it('resumes from a receipt bound to the assigned project ID without publishing the request UUID', async () => {
    const { run, csv, count, seen, sqlite, status, importId } = await cutOff('CUT');
    assert.match(importId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const receipt = await importReceipt(importId, count("SELECT id AS n FROM projects WHERE project_key = 'CUT'"));
    assert.ok(homeContent(sqlite, 'CUT').endsWith(`\n\n---\n\n${receipt}`));
    assert.ok(!homeContent(sqlite, 'CUT').includes(importId));
    const result = await run([csv, '--target-key', 'CUT']);
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /CUT: 前回の送信で作られていたプロジェクトを使います/);
    assert.ok(seen.every((request) => request.method === 'GET'));
    assert.equal(count("SELECT COUNT(*) AS n FROM projects WHERE project_key LIKE 'CUT%'"), 1);
    assert.equal(status(), 'done');
  });

  it('finds the import ID on a Home page saved again with CRLF line ends', async () => {
    const { run, csv, count, seen, sqlite, status, url } = await cutOff('CRLF');
    const content = `${homeContent(sqlite, 'CRLF').replaceAll('\n', '\r\n')}\r\n`;
    const saved = await fetch(new URL('/api/projects/CRLF/wikis/Home', url), {
      method: 'PATCH',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    assert.equal(saved.status, 200, await saved.text());
    assert.equal(homeContent(sqlite, 'CRLF'), content);
    const result = await run([csv, '--target-key', 'CRLF']);
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /CRLF: 前回の送信で作られていたプロジェクトを使います/);
    assert.ok(seen.every((request) => request.method === 'GET'));
    assert.equal(count("SELECT COUNT(*) AS n FROM projects WHERE project_key LIKE 'CRLF%'"), 1);
    assert.equal(status(), 'done');
  });

  it('resumes after the first revision has fallen outside the 30 most recent Home revisions', async () => {
    const { run, csv, seen, sqlite, url, status } = await cutOff('NOREV');
    const home = homeContent(sqlite, 'NOREV');
    const endpoint = new URL('/api/projects/NOREV/wikis/Home', url);
    const headers = { 'X-API-Key': seededApiKey(sqlite, 'admin'), 'Content-Type': 'application/json' };
    for (let i = 0; i < 30; i++) {
      const saved = await fetch(endpoint, { method: 'PATCH', headers, body: JSON.stringify({ content: `${home}\n編集 ${i}` }) });
      assert.equal(saved.status, 200, await saved.text());
    }
    const { revisions } = await (await fetch(endpoint, { headers })).json<{ revisions: { version: number }[] }>();
    assert.equal(revisions.length, 30);
    assert.ok(revisions.every(({ version }) => version > 1));
    const again = await run([csv, '--target-key', 'NOREV']);
    assert.equal(again.code, 0, again.err);
    assert.ok(seen.every((request) => request.method === 'GET'));
    assert.equal(status(), 'done');
  });

  it('does not claim a copy of the imported Home under the original key', async () => {
    const { run, csv, seen, sqlite, url, status } = await cutOff('COPY');
    const content = homeContent(sqlite, 'COPY');
    sqlite.prepare("UPDATE projects SET project_key = 'ORIGINAL' WHERE project_key = 'COPY'").run();
    const copy = await fetch(new URL('/api/migration/json/import', url), {
      method: 'POST',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin'), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: 'tasklog-export-v1',
        project: { project_key: 'COPY', name: '複製' },
        wikis: [{ name: 'Home', content }],
      }),
    });
    assert.equal(copy.status, 201, await copy.text());
    assert.equal(homeContent(sqlite, 'COPY'), content);
    await assert.rejects(run([csv, '--target-key', 'COPY']), /前回の送信の結果を確かめられません.*--resend/);
    assert.ok(seen.every((request) => request.method === 'GET'));
    assert.equal(status(), 'sending');
  });

  it('rejects malformed request IDs before making a project', async () => {
    const { sqlite, url, count } = await tasklog();
    const response = await fetch(new URL('/api/migration/json/import', url), {
      method: 'POST',
      headers: { 'X-API-Key': seededApiKey(sqlite, 'admin'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: { project_key: 'BADID' }, import_request_id: 'invalid' }),
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /import_request_id/);
    assert.equal(count("SELECT COUNT(*) AS n FROM projects WHERE project_key = 'BADID'"), 0);
  });

  it('does not mark a rolled-back Wiki write as done and allows an explicit retry', async () => {
    const { run, sqlite, seen, recordFiles, count } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_NOWIKI.csv', BOARD);
    const args = [csv, '--target-key', 'NOWIKI'];
    sqlite.exec("CREATE TRIGGER wiki_down BEFORE INSERT ON wikis BEGIN SELECT RAISE(ABORT, 'wiki down'); END");
    await assert.rejects(run(args), (e) => e instanceof ApiError && e.status === 400);
    sqlite.exec('DROP TRIGGER wiki_down');
    assert.equal(count("SELECT COUNT(*) AS n FROM projects WHERE project_key = 'NOWIKI'"), 0);
    const [file] = recordFiles();
    const status = () => Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).imports as Record<string, { status: string }>)[0].status;
    await assert.rejects(run(args), /前回の送信の結果を確かめられません.*--resend/);
    assert.ok(seen.every((request) => request.method === 'GET'));
    assert.equal(status(), 'sending');
    assert.equal((await run([...args, '--resend'])).code, 0);
    assert.equal(issuesOf(count, 'NOWIKI'), 2);
    assert.equal(status(), 'done');
  });

  it('does not mark a project whose Home cannot be read as done', async () => {
    const { run, csv, seen, status, setTap } = await cutOff('NOHOME');
    setTap((request, forward) =>
      new URL(request.url).pathname.endsWith('/wikis/Home') ? Promise.resolve(new Response(null, { status: 403 })) : forward()
    );
    await assert.rejects(run([csv, '--target-key', 'NOHOME']), /NOHOME は Wiki の Home を読めない/);
    assert.ok(seen.every((request) => request.method === 'GET'));
    assert.equal(status(), 'sending');
  });

  it('stops an administrator who finds no project the send made though a key is free, and sends again with --resend', async () => {
    const { run, csv, count, seen, sqlite } = await cutOff('GONE');
    sqlite.prepare("DELETE FROM projects WHERE project_key = 'GONE'").run();
    await assert.rejects(
      run([csv, '--target-key', 'GONE']),
      /前回の送信の結果を確かめられません（GONE から 20 個のキーのどのプロジェクトにも、前回の送信の移行 ID がありません）。前回の送信がまだ処理中でないことを確かめ、Tasklog で GONE で始まるキーのプロジェクト（20 個より後のキーや、取り込む人に見えないものも含みます）を確かめ、前回の送信で作られていない場合のみ、--resend を付けて同じコマンドを実行してください/
    );
    assert.ok(seen.every((request) => request.method === 'GET'));
    assert.equal((await run([csv, '--target-key', 'GONE', '--resend'])).code, 0);
    assert.equal(issuesOf(count, 'GONE'), 2);
  });

  it('does not send again for an administrator when the send made its project under a key past the twenty it looks at', async () => {
    const server = await tasklog();
    for (const key of serverKeys('PAST')) {
      hide(server.sqlite, key);
      server.sqlite
        .prepare("INSERT INTO wikis (project_id, name, content) SELECT id, 'Home', '別の取り込み' FROM projects WHERE project_key = ?")
        .run(key);
    }
    const csv = writeCsv('2026-12-08_120000_PAST.csv', BOARD);
    await cutOffOn(server, csv, 'PAST', 'tanaka', true);
    assert.equal(issuesOf(server.count, 'PAST_21'), 2);
    server.sqlite.prepare("DELETE FROM projects WHERE project_key = 'PAST'").run();
    server.sqlite.prepare("UPDATE users SET role = 'admin' WHERE user_id = 'tanaka'").run();
    const projects = server.count('SELECT COUNT(*) AS n FROM projects');
    await assert.rejects(
      server.run([csv, '--target-key', 'PAST'], 'tanaka'),
      /前回の送信の結果を確かめられません（PAST から 20 個のキーの/
    );
    assert.ok(server.seen.every((request) => request.method === 'GET'));
    assert.equal(server.count('SELECT COUNT(*) AS n FROM projects'), projects);
  });

  it('does not take as its own a project another input made with the same name, issues and key', async () => {
    for (const handle of ['tanaka', 'admin']) {
      const key = `NOTB_${handle.toUpperCase()}`;
      const server = await tasklog();
      const { run, count, seen } = server;
      const b = writeCsv(`2026-12-08_120000_同じ名前_${handle}.csv`, BOARD);
      const { status } = await cutOffOn(server, b, key, handle, false);
      const a = writeCsv(
        `2026-12-08_120000_同じ名前_${handle}_A.csv`,
        BOARD.map((cells) => cells.map((cell) => cell.replace('説明 1', '別の説明')))
      );
      assert.equal((await run([a, '--target-key', key], handle)).code, 0);
      const projects = count('SELECT COUNT(*) AS n FROM projects');

      await assert.rejects(
        run([b, '--target-key', key], handle),
        new RegExp(`前回の送信の結果を確かめられません（${key} から 20 個のキーのどのプロジェクトにも、前回の送信の移行 ID がありません）`)
      );
      assert.ok(seen.every((request) => request.method === 'GET'));
      assert.equal(status(), 'sending');
      assert.equal(count('SELECT COUNT(*) AS n FROM projects'), projects);
    }
  });

  it('finds the project a cut-off send made under the next key when the key asked for is one it cannot see', async () => {
    const server = await tasklog();
    hide(server.sqlite, 'SECRET');
    const csv = writeCsv('2026-12-08_120000_SECRET.csv', BOARD);
    await cutOffOn(server, csv, 'SECRET', 'tanaka', true);
    const { run, count, seen } = server;
    const result = await run([csv, '--target-key', 'SECRET'], 'tanaka');
    assert.equal(result.code, 0, result.err);
    assert.match(
      result.err,
      /SECRET_2: 前回の送信で作られていたプロジェクトを使います\n警告: プロジェクトキー SECRET は使われていたため、SECRET_2 として取り込みました/
    );
    assert.ok(seen.every((request) => request.method === 'GET'));
    assert.equal(count("SELECT COUNT(*) AS n FROM projects WHERE project_key LIKE 'SECRET%'"), 2);
    assert.equal(issuesOf(count, 'SECRET_2'), 2);
  });

  it('finds an archived project, and a project under a key of 20 letters the server numbered, that a cut-off send made', async () => {
    const long = 'ABCDEFGHIJKLMNOPQRST';
    for (const [key, hidden, made, archive] of [
      ['ARCH', ['ARCH'], 'ARCH_2', true],
      [long, [long, `${long}_2`], `${long}_3`, false],
    ] as const) {
      const server = await tasklog();
      for (const taken of hidden) hide(server.sqlite, taken);
      const csv = writeCsv(`2026-12-08_120000_${key}.csv`, BOARD);
      await cutOffOn(server, csv, key, 'tanaka', true);
      if (archive) server.sqlite.prepare('UPDATE projects SET archived = 1 WHERE project_key = ?').run(made);
      const projects = server.count('SELECT COUNT(*) AS n FROM projects');
      const result = await server.run([csv, '--target-key', key], 'tanaka');
      assert.equal(result.code, 0, result.err);
      assert.match(result.err, new RegExp(`${made}: 前回の送信で作られていたプロジェクトを使います`));
      assert.ok(server.seen.every((request) => request.method === 'GET'));
      assert.equal(server.count('SELECT COUNT(*) AS n FROM projects'), projects);
    }
  });

  it('finds the second of two boards given one key of 20 letters, which the CLI asks for cut to make room for _2 and the server numbers on', async () => {
    const key = 'ABCDEFGHIJKLMNOPQRST';
    const second = 'ABCDEFGHIJKLMNOPQR_2';
    const server = await tasklog();
    for (const taken of [key, second]) hide(server.sqlite, taken);
    const argv = await cutOffSecondBoard(server, key, 'two-boards-one-key.zip');
    assert.equal(issuesOf(server.count, `${second}_2`) > 0, true);
    const projects = server.count('SELECT COUNT(*) AS n FROM projects');

    const result = await server.run(argv, 'tanaka');
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, new RegExp(`開発 Alpha: 取り込み済みのため飛ばしました（${key}_2。`));
    assert.match(result.err, new RegExp(`${second}_2: 前回の送信で作られていたプロジェクトを使います`));
    assert.ok(server.seen.every((request) => request.method === 'GET'));
    assert.equal(server.count('SELECT COUNT(*) AS n FROM projects'), projects);
  });

  it('names the key it asked for when it stops for the second of two boards given one key of 20 letters', async () => {
    const key = 'ABCDEFGHIJKLMNOPQRST';
    const second = 'ABCDEFGHIJKLMNOPQR_2';
    const server = await tasklog();
    for (const taken of serverKeys(second, 28)) hide(server.sqlite, taken);
    const argv = await cutOffSecondBoard(server, key, 'two-boards-past-the-keys.zip');
    assert.equal(issuesOf(server.count, `${second}_29`) > 0, true);
    const projects = server.count('SELECT COUNT(*) AS n FROM projects');

    await assert.rejects(
      server.run(argv, 'tanaka'),
      new RegExp(
        `（${second} から 20 個のキーのどのプロジェクトにも、前回の送信の移行 ID がありません）。前回の送信がまだ処理中でないことを確かめ、Tasklog で ${second} で始まるキーのプロジェクト（`
      )
    );
    assert.ok(server.seen.every((request) => request.method === 'GET'));
    assert.equal(server.count('SELECT COUNT(*) AS n FROM projects'), projects);
  });

  it('stops a member who finds nothing the send made, and sends again with --resend', async () => {
    const server = await tasklog();
    hide(server.sqlite, 'TWO');
    const csv = writeCsv('2026-12-08_120000_TWO.csv', BOARD);
    await cutOffOn(server, csv, 'TWO', 'tanaka', false);
    const { run, count, seen } = server;
    await assert.rejects(
      run([csv, '--target-key', 'TWO'], 'tanaka'),
      /前回の送信の結果を確かめられません（TWO から 20 個のキーのどのプロジェクトにも、前回の送信の移行 ID がありません）。/
    );
    assert.ok(seen.every((request) => request.method === 'GET'));
    const result = await run([csv, '--target-key', 'TWO', '--resend'], 'tanaka');
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /警告: プロジェクトキー TWO は使われていたため、TWO_2 として取り込みました/);
    assert.equal(issuesOf(count, 'TWO_2'), 2);
  });

  it('forgets a send the server turned down with 401 or 403, so the same command sends it again without --resend', async () => {
    for (const status of [401, 403]) {
      const server = await tasklog();
      const csv = writeCsv(`2026-12-08_120000_DENIED${status}.csv`, BOARD);
      const message = `断られました ${status}`;
      server.setTap((request, forward) =>
        request.method === 'POST' ? Promise.resolve(Response.json({ error: { code: 'DENIED', message } }, { status })) : forward()
      );
      await assert.rejects(server.run([csv, '--target-key', 'DENIED']), (e: Error) => e instanceof ApiError && e.message === message);
      assert.equal(server.count("SELECT COUNT(*) AS n FROM projects WHERE project_key LIKE 'DENIED%'"), 0);
      server.setTap((_request, forward) => forward());
      const result = await server.run([csv, '--target-key', 'DENIED']);
      assert.equal(result.code, 0, result.err);
      assert.doesNotMatch(result.err, /送信の結果が分かりません/);
      assert.equal(issuesOf(server.count, 'DENIED'), 2);
    }
  });

  it('counts the import request ID against the body limit, and leaves it out of the JSON written with -o', async () => {
    const csv = writeCsv('2026-12-08_120000_上限.csv', BOARD);
    const probe = await tasklog();
    const dry = await probe.run([csv, '--target-key', 'LIMIT', '--dry-run', '--json']);
    const sent = (JSON.parse(dry.out) as { exported: { bytes: number }[] }).exported[0].bytes;

    const tight = await tasklog({ limits: { body: sent - 1, attachment: 25 * 1024 * 1024 } });
    await assert.rejects(tight.run([csv, '--target-key', 'LIMIT']), /JSON が上限（48MB）を超えるため送れません/);
    assert.ok(tight.seen.every((request) => request.method === 'GET'));

    const exact = await tasklog({ limits: { body: sent, attachment: 25 * 1024 * 1024 } });
    const out = path.join(scratch, 'limit-push.json');
    assert.equal((await exact.run([csv, '--target-key', 'LIMIT', '-o', out, '--push'])).code, 0);
    assert.equal(issuesOf(exact.count, 'LIMIT'), 2);
    const written = JSON.parse(fs.readFileSync(out, 'utf8')) as { wikis: { content: string }[] };
    const [record] = exact.recordFiles().filter((name) => name.endsWith('.json'));
    const importId = (Object.values(JSON.parse(fs.readFileSync(record, 'utf8')).imports)[0] as { import_id: string }).import_id;
    assert.doesNotMatch(written.wikis[0].content, /移行 ID/);
    assert.ok(!Object.hasOwn(written, 'import_request_id'));
    const receipt = await importReceipt(importId, exact.count("SELECT id AS n FROM projects WHERE project_key = 'LIMIT'"));
    assert.equal(homeContent(exact.sqlite, 'LIMIT'), `${written.wikis[0].content}\n\n---\n\n${receipt}`);
  });
});

describe('tasklog import jooto: attachments', () => {
  const writeZip = (name: string, options: ExportFixtureOptions = {}) => {
    const file = path.join(scratch, name);
    fs.writeFileSync(file, buildJootoExportZip(options));
    return file;
  };
  const filesOf = (sqlite: { prepare(sql: string): { all(...params: string[]): unknown[] } }, key: string) =>
    sqlite
      .prepare(
        `SELECT a.id, a.filename, a.size_bytes AS size, i.key_id AS issue FROM attachments a JOIN issues i ON i.id = a.issue_id
           JOIN projects p ON p.id = a.project_id WHERE p.project_key = ? ORDER BY a.filename`
      )
      .all(key) as { id: number; filename: string; size: number; issue: number }[];
  const homeOf = (sqlite: { prepare(sql: string): { get(...params: string[]): unknown } }, key: string) =>
    (
      sqlite
        .prepare("SELECT w.content FROM wikis w JOIN projects p ON p.id = w.project_id WHERE p.project_key = ? AND w.name = 'Home'")
        .get(key) as { content: string }
    ).content;
  const uploads = (seen: { method: string; path: string; status: number }[]) =>
    seen.filter((request) => request.method === 'POST' && request.path.endsWith('/files/upload')).map((request) => request.status);

  it('keeps viewers as project guests and stops if the destination cannot preserve this role', async () => {
    const { run, count, seen, setTap } = await tasklog();
    const zip = writeZip('viewers.zip');
    const cmd = [zip, '-p', '開発 Alpha', '--include-viewers', '--target-key', 'VIEWERS', '--no-attachments'];
    setTap(async (request, forward) => {
      const response = await forward();
      if (new URL(request.url).pathname !== '/api/auth/me') return response;
      const data = await response.json<Record<string, unknown>>();
      delete data.importProjectGuest;
      return Response.json(data);
    });
    await assert.rejects(run(cmd), /プロジェクトゲスト/);
    assert.ok(seen.every((request) => request.method === 'GET'));
    setTap((_request, forward) => forward());
    assert.equal((await run(cmd)).code, 0);
    assert.equal(
      count(`SELECT COUNT(*) AS n FROM project_members pm JOIN users u ON u.id = pm.user_id
          JOIN projects p ON p.id = pm.project_id WHERE p.project_key = 'VIEWERS'
          AND u.email = 'viewer@example.com' AND u.role = 'guest' AND pm.role = 'guest'`),
      1
    );
  });

  it('sends each file to its issue, and the downloads are the bytes of the export', async () => {
    const { run, seen, sqlite, download, recordFiles } = await tasklog();
    const zip = writeZip('files.zip');
    const result = await run([zip, '-p', '開発 Alpha', '--target-key', 'FILES']);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(uploads(seen), [201, 201, 201]);
    assert.match(result.out, /取り込みました: FILES \(開発 Alpha\) \[.*添付 3 件\]/);

    const files = filesOf(sqlite, 'FILES');
    assert.deepEqual(
      files.map(({ filename, size, issue }) => ({ filename, size, issue })),
      [
        { filename: 'screen.png', size: 12, issue: 6 },
        { filename: 'デザイン仕様.pdf', size: 17, issue: 2 },
        { filename: '手順.txt', size: 23, issue: 3 },
      ]
    );
    const byName = new Map(Object.values(FIXTURE_FILES).map((file) => [file.name, file.data]));
    for (const file of files) assert.deepEqual(await download(file.id), byName.get(file.filename));

    const record = JSON.parse(fs.readFileSync(recordFiles()[0], 'utf8')) as {
      imports: Record<string, { status: string; attachments: Record<string, { id: number }> }>;
    };
    const entry = Object.values(record.imports)[0];
    assert.equal(entry.status, 'done');
    assert.deepEqual(new Set(Object.values(entry.attachments).map((a) => a.id)), new Set(files.map((file) => file.id)));
    assert.doesNotMatch(JSON.stringify(record), /screen|手順|仕様/);

    const again = await run([zip, '-p', '開発 Alpha', '--target-key', 'FILES']);
    assert.equal(again.code, 0, again.err);
    assert.deepEqual(uploads(seen), []);
    assert.equal(filesOf(sqlite, 'FILES').length, 3);
  });

  it('stops before sending a file over the limit unless --allow-partial, and then lists it on the Home page', async () => {
    const { run, seen, sqlite } = await tasklog({ limits: { body: 48 * 1024 * 1024, attachment: 16 } });
    const zip = writeZip('large.zip');
    await assert.rejects(
      run([zip, '-p', '開発 Alpha', '--target-key', 'BIG']),
      /移せない添付ファイルが 2 個あります（開発 Alpha）。添付を除いて取り込むには --allow-partial/
    );
    assert.ok(seen.every((request) => request.method === 'GET'));

    const result = await run([zip, '-p', '開発 Alpha', '--target-key', 'BIG', '--allow-partial', '--json']);
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /警告: BIG: 25MB を超えるため送らなかった添付 2 個（.*手順\.txt.*）。Home の Wiki にも書きました/);
    assert.deepEqual(uploads(seen), [201]);
    assert.deepEqual(
      filesOf(sqlite, 'BIG').map((file) => file.filename),
      ['screen.png']
    );
    assert.match(
      homeOf(sqlite, 'BIG'),
      /25MB を超えるため送らなかった添付 2 個: (手順\.txt、デザイン仕様\.pdf|デザイン仕様\.pdf、手順\.txt)/
    );
    const report = JSON.parse(result.out) as {
      partial: boolean;
      exported: { attachments: { skipped: { filename: string; reason: string }[] } }[];
      imported: { projects: { warnings: string[] }[] };
    };
    assert.equal(report.partial, true);
    assert.deepEqual(report.exported[0].attachments.skipped.map((skip) => `${skip.filename}:${skip.reason}`).sort(), [
      'デザイン仕様.pdf:too_large',
      '手順.txt:too_large',
    ]);
    assert.equal(report.imported.projects[0].warnings.length, 1);
    assert.match(
      report.imported.projects[0].warnings[0],
      /^BIG: 25MB を超えるため送らなかった添付 2 個（.*手順\.txt.*）。Home の Wiki にも書きました$/
    );
  });

  it('does not block on missing or oversized attachments when the user explicitly omits them', async () => {
    const { run, seen, sqlite } = await tasklog({ limits: { body: 48 * 1024 * 1024, attachment: 16 } });
    const zip = writeZip('no-files.zip', { omitFiles: [303] });
    const result = await run([zip, '-p', '開発 Alpha', '--target-key', 'NOFILES', '--no-attachments', '--json']);
    assert.equal(result.code, 0, result.err);
    assert.equal(JSON.parse(result.out).partial, false);
    assert.deepEqual(uploads(seen), []);
    assert.match(homeOf(sqlite, 'NOFILES'), /--no-attachments/);
  });

  it('takes an attachment whose file the export lacks as lost, and notes it on the Home page', async () => {
    const { run, seen, sqlite } = await tasklog();
    const zip = writeZip('missing.zip', { omitFiles: [303] });
    await assert.rejects(run([zip, '-p', '開発 Alpha', '--target-key', 'LACK']), /移せない添付ファイルが 1 個あります/);
    const result = await run([zip, '-p', '開発 Alpha', '--target-key', 'LACK', '--allow-partial']);
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /警告: LACK: エクスポートにファイルが無い添付 1 個（デザイン仕様\.pdf）/);
    assert.deepEqual(uploads(seen), [201, 201]);
    assert.match(homeOf(sqlite, 'LACK'), /エクスポートにファイルが無い添付 1 個: デザイン仕様\.pdf/);
    const restored = writeZip('complete.zip');
    const retry = await run([restored, '-p', '開発 Alpha', '--target-key', 'LACK', '--json']);
    assert.equal(JSON.parse(retry.out).imported.projects[0].state, 'resumed');
    assert.deepEqual(uploads(seen), [201]);
    assert.equal(filesOf(sqlite, 'LACK').length, 3);
    assert.equal(seen.filter((r) => r.path === '/api/migration/json/import').length, 0);
  });

  it('does not send files if the issue belongs to a different project ID', async () => {
    const server = await tasklog();
    const zip = writeZip('wrong-project.zip');
    server.setTap(async (request, forward) => {
      const res = await forward();
      if (!new URL(request.url).pathname.startsWith('/api/issues/')) return res;
      const data = await res.json<{ issue: { project_id: number } }>();
      data.issue.project_id++;
      return Response.json(data);
    });
    const cmd = [zip, '-p', '開発 Alpha', '--target-key', 'WRONGPROJ'];
    await assert.rejects(server.run(cmd), /送信先のプロジェクト/);
    assert.deepEqual(uploads(server.seen), []);
    server.setTap((_request, forward) => forward());
    assert.equal((await server.run(cmd)).code, 0);
    assert.deepEqual(uploads(server.seen), [201, 201, 201]);
  });

  it('reports a file that grows past the limit while sending and resumes once restored', async () => {
    const server = await tasklog({ limits: { body: 48 * 1024 * 1024, attachment: 32 } });
    const folder = path.join(server.home, 'export');
    fs.mkdirSync(folder);
    for (const file of exportFiles()) {
      if (typeof file.name !== 'string' || file.data === undefined) continue;
      const filePath = path.join(folder, file.name);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, file.data);
    }
    const upload = path.join(folder, 'attachment/301/screen.png');
    server.setTap(async (request, forward) => {
      const res = await forward();
      if (new URL(request.url).pathname === '/api/migration/json/import') fs.writeFileSync(upload, Buffer.alloc(33));
      return res;
    });
    const args = [folder, '--all-projects', '--project-key', '開発 Alpha=GREW', '--project-key', '営業チーム=WORK', '--json'];
    const result = JSON.parse((await server.run(args)).out);
    assert.equal(result.partial, true);
    assert.deepEqual(result.exported[0].attachments, { send: 2, skipped: [{ filename: 'screen.png', issue: 6, reason: 'too_large' }] });
    fs.writeFileSync(upload, FIXTURE_FILES[301].data);
    const again = JSON.parse((await server.run(args)).out);
    assert.equal(again.partial, false);
    assert.deepEqual(uploads(server.seen), [201]);
  });

  it('carries on after an upload whose answer was lost, and finds the files already on the issue instead of sending them again', async () => {
    const server = await tasklog();
    const { run, sqlite, seen, recordFiles } = server;
    const zip = writeZip('resume.zip');
    let uploaded = 0;
    server.setTap(async (request, forward) => {
      const response = await forward();
      if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/files/upload') && ++uploaded === 2)
        return new Response('upstream went away', { status: 502 });
      return response;
    });
    await assert.rejects(run([zip, '-p', '開発 Alpha', '--target-key', 'RESUME']), /HTTP 502/);
    const file = recordFiles()[0];
    const read = () =>
      Object.values(
        (JSON.parse(fs.readFileSync(file, 'utf8')) as { imports: Record<string, { status: string; attachments: Record<string, unknown> }> })
          .imports
      )[0];
    assert.equal(read().status, 'imported');
    const arrived = filesOf(sqlite, 'RESUME');
    assert.ok(arrived.length >= 2 && arrived.length > Object.keys(read().attachments).length);

    // The record also loses the files that did get an answer, and the server keeps a name in decomposed form.
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { imports: Record<string, { attachments: object }> };
    for (const entry of Object.values(raw.imports)) entry.attachments = {};
    fs.writeFileSync(file, JSON.stringify(raw));
    for (const { id, filename } of arrived)
      sqlite.prepare('UPDATE attachments SET filename = ? WHERE id = ?').run(filename.normalize('NFD'), id);

    server.setTap((_request, forward) => forward());
    const result = await run([zip, '-p', '開発 Alpha', '--target-key', 'RESUME']);
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, new RegExp(`RESUME: 前回送り終えていた添付ファイル ${arrived.length} 件は送り直しませんでした`));
    assert.equal(uploads(seen).length, 3 - arrived.length);
    assert.deepEqual(
      filesOf(sqlite, 'RESUME').map((f) => f.filename.normalize('NFC')),
      ['screen.png', 'デザイン仕様.pdf', '手順.txt']
    );
    assert.equal(read().status, 'done');
    assert.equal(Object.keys(read().attachments).length, 3);
  });

  /**
   * Imports through a proxy that answers the first upload the server saved with `status` and `location`, and checks
   * that the file was sent once and saved once. The run stops with `stop`.
   */
  const sendsOnceAfter = async (status: number, location: string, key: string, stop: RegExp) => {
    const server = await tasklog();
    const zip = writeZip(`${key.toLowerCase()}.zip`);
    const posts: string[] = [];
    let first: string | undefined;
    server.setTap(async (request, forward) => {
      if (request.method !== 'POST' || !new URL(request.url).pathname.endsWith('/files/upload')) return forward();
      const name = ((await request.clone().formData()).get('file') as File).name;
      posts.push(name);
      const response = await forward();
      if (first !== undefined || response.status !== 201) return response;
      first = name;
      return new Response(null, { status, headers: { Location: location } });
    });
    await assert.rejects(server.run([zip, '-p', '開発 Alpha', '--target-key', key]), stop);
    assert.ok(first !== undefined);
    assert.deepEqual(
      posts.filter((name) => name === first),
      [first],
      `POSTs of the file after ${status}`
    );
    assert.equal(filesOf(server.sqlite, key).filter((file) => file.filename === first).length, 1, `rows of the file after ${status}`);
  };

  it('takes a 307 or 308 with an empty Location after an upload as the answer, and does not send the file again', async () => {
    // A proxy that answers once the server saved the file, with a Location that names nothing.
    for (const status of [307, 308]) await sendsOnceAfter(status, '', `EMPTY${status}`, new RegExp(`HTTP ${status}`));
  });

  it('does not repeat a POST when a redirect only changes the fragment', async () => {
    for (const status of [307, 308]) await sendsOnceAfter(status, '#saved', `SAME${status}`, new RegExp(`HTTP ${status}`));
  });

  it('does not send a file again after a 307 or 308 whose Location is only a BOM', async () => {
    // The three bytes of a UTF-8 BOM and nothing else, one byte to a character as a header holds them. Read as fetch
    // reads it, that is U+FEFF, a path of its own: the upload goes on to it and finds nothing there, as with main's CLI.
    for (const status of [307, 308]) await sendsOnceAfter(status, '\xef\xbb\xbf', `BOM${status}`, /HTTP 404/);
  });

  it('follows a same-origin 300 when looking up the issue for an attachment', async () => {
    const server = await tasklog();
    const zip = writeZip('choices.zip');
    server.setTap((request, forward) => {
      const url = new URL(request.url);
      if (request.method !== 'GET' || !url.pathname.startsWith('/api/issues/') || url.search) return forward();
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'CHOICES', message: 'どれか' } }), {
          status: 300,
          headers: { Location: `${url.pathname}?chosen=1`, 'Content-Type': 'application/json' },
        })
      );
    });
    const result = await server.run([zip, '-p', '開発 Alpha', '--target-key', 'CHOICES']);
    assert.equal(result.code, 0, result.err);
    assert.ok(server.seen.some((request) => request.method === 'GET' && request.status === 300));
    assert.deepEqual(uploads(server.seen), [201, 201, 201]);
    assert.equal(filesOf(server.sqlite, 'CHOICES').length, 3);
  });

  it('counts files of the same name and size one by one when it carries on', async () => {
    const { run, sqlite, seen, recordFiles } = await tasklog();
    const zip = writeZip('copies.zip', { copies: [{ id: 305, of: 301 }] });
    assert.equal((await run([zip, '-p', '開発 Alpha', '--target-key', 'TWICE'])).code, 0);
    const screens = () => filesOf(sqlite, 'TWICE').filter((file) => file.filename === 'screen.png');
    assert.equal(screens().length, 2);
    assert.equal(screens()[0].issue, screens()[1].issue);

    // As if the run had stopped with no answer recorded, and one of the two files had not arrived.
    const file = recordFiles()[0];
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { imports: Record<string, object> };
    for (const entry of Object.values(raw.imports)) Object.assign(entry, { status: 'imported', attachments: {} });
    fs.writeFileSync(file, JSON.stringify(raw));
    sqlite.prepare('DELETE FROM attachments WHERE id = ?').run(screens()[1].id);

    const result = await run([zip, '-p', '開発 Alpha', '--target-key', 'TWICE']);
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /TWICE: 前回送り終えていた添付ファイル 3 件は送り直しませんでした/);
    assert.equal(uploads(seen).length, 1);
    assert.equal(screens().length, 2);
    assert.equal(filesOf(sqlite, 'TWICE').length, 4);
  });

  it('sends the file whose bytes are not on the issue when two files share a name and a size', async () => {
    const { run, sqlite, seen, recordFiles, download } = await tasklog();
    const other = Uint8Array.from(FIXTURE_FILES[301].data, (byte) => byte ^ 0xff);
    const zip = writeZip('same-name.zip', { copies: [{ id: 305, of: 301, data: other }] });
    assert.equal((await run([zip, '-p', '開発 Alpha', '--target-key', 'SAMEN'])).code, 0);
    const screens = () => filesOf(sqlite, 'SAMEN').filter((file) => file.filename === 'screen.png');
    const original = screens().find((file) => file.id === Math.min(...screens().map((f) => f.id)))!;

    // As if the answer for both files was lost and only the copy with other bytes had arrived.
    const file = recordFiles()[0];
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { imports: Record<string, object> };
    for (const entry of Object.values(raw.imports)) Object.assign(entry, { status: 'imported', attachments: {} });
    fs.writeFileSync(file, JSON.stringify(raw));
    sqlite.prepare('DELETE FROM attachments WHERE id = ?').run(original.id);

    const result = await run([zip, '-p', '開発 Alpha', '--target-key', 'SAMEN']);
    assert.equal(result.code, 0, result.err);
    assert.equal(uploads(seen).length, 1);
    const contents = await Promise.all(screens().map((f) => download(f.id)));
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
    assert.equal(contents.length, 2);
    assert.deepEqual(new Set(contents.map(hex)), new Set([FIXTURE_FILES[301].data, other].map(hex)));
  });

  it('compares the bytes of the one file left to send with the one file of its name and size on the issue', async () => {
    const { run, sqlite, seen, recordFiles, download, STORAGE } = await tasklog();
    const other = Uint8Array.from(FIXTURE_FILES[301].data, (byte) => byte ^ 0xff);
    const zip = writeZip('one-left.zip', { copies: [{ id: 305, of: 301, data: other }] });
    assert.equal((await run([zip, '-p', '開発 Alpha', '--target-key', 'ONELEFT'])).code, 0);
    const screens = () => filesOf(sqlite, 'ONELEFT').filter((file) => file.filename === 'screen.png');
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
    const [a, b] = screens();
    const bytesOf = async (id: number) => hex(await download(id));
    const original = (await bytesOf(a.id)) === hex(FIXTURE_FILES[301].data) ? a : b;
    const copy = original === a ? b : a;

    // The record keeps only the original. Under the copy's name and size, the issue now holds a third file's bytes.
    const file = recordFiles().find((name) => name.endsWith('.json'))!;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { imports: Record<string, { attachments: Record<string, { id: number }> }> };
    for (const entry of Object.values(raw.imports)) {
      Object.assign(entry, { status: 'imported' });
      entry.attachments = Object.fromEntries(Object.entries(entry.attachments).filter(([, { id }]) => id !== copy.id));
    }
    fs.writeFileSync(file, JSON.stringify(raw));
    const third = Uint8Array.from(FIXTURE_FILES[301].data, (byte) => byte ^ 0x0f);
    const { r2_key: key } = sqlite.prepare('SELECT r2_key FROM attachments WHERE id = ?').get(copy.id) as { r2_key: string };
    await STORAGE.put(key, third);

    const result = await run([zip, '-p', '開発 Alpha', '--target-key', 'ONELEFT']);
    assert.equal(result.code, 0, result.err);
    assert.equal(uploads(seen).length, 1);
    const contents = new Set(await Promise.all(screens().map((f) => bytesOf(f.id))));
    assert.deepEqual(contents, new Set([FIXTURE_FILES[301].data, other, third].map(hex)));
  });

  it('lets one run of an input to a server send at a time, and takes over a lock left by a run that stopped', async () => {
    const server = await tasklog();
    const { run, count } = server;
    const csv = writeCsv('2026-12-08_120000_同時.csv', BOARD);
    const dir = path.join(server.home, 'imports');
    const locks = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.lock')) : []);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let parked = () => {};
    const waiting = new Promise<void>((resolve) => (parked = resolve));
    server.setTap(async (request, forward) => {
      if (request.method === 'GET' && new URL(request.url).pathname === '/api/projects/BOTH') {
        parked();
        await held;
      }
      return forward();
    });
    const first = run([csv, '--target-key', 'BOTH']);
    await waiting;
    const [lock] = locks();
    assert.ok(lock, 'the first run holds a lock next to its record');
    await assert.rejects(run([csv, '--target-key', 'BOTH']), /同じ入力を同じ Tasklog へ取り込む別の実行が動いています（プロセス \d+）/);
    release();
    assert.equal((await first).code, 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM projects WHERE project_key LIKE 'BOTH%'"), 1);
    assert.deepEqual(locks(), []);

    const ended = Bun.spawn(['true']);
    await ended.exited;
    fs.writeFileSync(path.join(dir, lock), `${ended.pid} ${'0'.repeat(24)}\n`);
    server.setTap((_request, forward) => forward());
    const again = await run([csv, '--target-key', 'BOTH']);
    assert.equal(again.code, 0, again.err);
    assert.match(again.err, /取り込み済みのため飛ばしました（BOTH。/);
    assert.deepEqual(locks(), []);
  });

  it('recovers an abandoned reclamation claim while protecting a live one', async () => {
    const home = fs.mkdtempSync(path.join(scratch, 'old-claim-'));
    const open = () =>
      ImportRecord.open(
        { TASKLOG_CONFIG: path.join(home, 'config.json') },
        'https://example.test',
        { kind: 'jooto:old_csv', fingerprint: 'reap' },
        { lock: true }
      );
    const first = open();
    const lock = `${first.file}.lock`;
    first.release();
    const ended = Bun.spawn(['true']);
    await ended.exited;
    const owner = `${ended.pid} ${'0'.repeat(24)}\n`;
    fs.writeFileSync(lock, owner);
    const claim = `${lock}.reap-${createHash('sha256').update(owner).digest('hex').slice(0, 24)}`;
    fs.writeFileSync(claim, `${process.pid} ${'1'.repeat(24)}\n`);
    assert.throws(open, /別の実行/);
    assert.equal(fs.readFileSync(lock, 'utf8'), owner);
    fs.writeFileSync(claim, `${ended.pid} ${'1'.repeat(24)}\n`);
    const next = open();
    assert.throws(open, /別の実行/);
    next.release();
    assert.deepEqual(fs.readdirSync(path.dirname(lock)), []);
  });

  it('rejects malformed saved attachment IDs without replacing the record or leaving it locked', () => {
    const home = fs.mkdtempSync(path.join(scratch, 'record-'));
    const env = { TASKLOG_CONFIG: path.join(home, 'config.json') };
    const source = { kind: 'jooto:old_csv', fingerprint: 'record' };
    const open = () => ImportRecord.open(env, 'http://example.test', source, { lock: true });
    const record = open();
    record.release();
    const imports = { demo: { status: 'imported', import_id: 'run', attachments: { file: { id: 'bad' } } } };
    const text = JSON.stringify({ version: 1, server: 'http://example.test', source, imports });
    fs.writeFileSync(record.file, text);
    assert.throws(open, /記録ファイルを読み込めません/);
    assert.equal(fs.readFileSync(record.file, 'utf8'), text);
    assert.equal(fs.existsSync(record.file + '.lock'), false);
  });

  it('takes a lock that cannot be read as held, and lets go only of the lock it took', async () => {
    const home = fs.mkdtempSync(path.join(scratch, 'lock-'));
    const env = { TASKLOG_CONFIG: path.join(home, 'config.json') };
    const open = () => ImportRecord.open(env, 'http://example.test', { kind: 'jooto:old_csv', fingerprint: 'lock' }, { lock: true });
    const first = open();
    const lock = `${first.file}.lock`;
    assert.match(fs.readFileSync(lock, 'utf8'), /^\d+ [0-9a-f]{24}\n$/);
    assert.throws(open, /別の実行が動いています（プロセス \d+）/);
    first.release();
    assert.throws(() => fs.readFileSync(lock), { code: 'ENOENT' });

    for (const text of ['', '12', `${process.pid}`]) {
      fs.writeFileSync(lock, text, { flag: 'wx' });
      assert.throws(open, /別の実行が動いています（ロックの持ち主を読めません）/);
      assert.equal(fs.readFileSync(lock, 'utf8'), text);
      fs.rmSync(lock);
    }

    const held = open();
    const other = `${process.pid} ${'f'.repeat(24)}\n`;
    fs.writeFileSync(`${lock}.replacement`, other, { flag: 'wx' });
    fs.renameSync(`${lock}.replacement`, lock);
    held.release();
    assert.equal(fs.readFileSync(lock, 'utf8'), other);
    assert.deepEqual(
      fs.readdirSync(path.dirname(lock)).filter((name) => name !== path.basename(lock)),
      []
    );
  });

  it('imports multiple projects in one run without holding every bundle at once, and skips already-imported ones on re-run', async () => {
    const { run, count, seen } = await tasklog();
    const zip = writeZip('multi.zip');
    const first = await run([zip, '--all-projects', '--project-key', '開発 Alpha=MONE', '--project-key', '営業チーム=MTWO']);
    assert.equal(first.code, 0, first.err);
    assert.equal(issuesOf(count, 'MONE'), 12);
    assert.equal(issuesOf(count, 'MTWO'), 2);
    assert.deepEqual(
      seen.filter((r) => r.method === 'POST' && r.path === '/api/migration/json/import').map((r) => r.status),
      [201, 201]
    );
    assert.equal(uploads(seen).length, 3);

    const second = await run([zip, '--all-projects', '--project-key', '開発 Alpha=MONE', '--project-key', '営業チーム=MTWO']);
    assert.equal(second.code, 0, second.err);
    assert.ok(seen.every((r) => r.method === 'GET'));
    assert.match(second.err, /開発 Alpha: 取り込み済みのため飛ばしました（MONE/);
    assert.match(second.err, /営業チーム: 取り込み済みのため飛ばしました（MTWO/);
  });

  it('bounds reads to maxBytes + 1 for unknown-size attachments', async () => {
    const readArgs: [string, number | undefined, number | undefined][] = [];
    const recHome = path.join(scratch, 'bounded-rec');
    fs.mkdirSync(recHome, { recursive: true });
    const record = ImportRecord.open({ TASKLOG_CONFIG: path.join(recHome, 'config.json') }, 'http://example.test', {
      kind: 'jooto:org_zip',
      fingerprint: 'bounded',
    });
    const entry = ImportRecord.entryKey('b1', 'BND');
    record.set(entry, {
      status: 'imported',
      import_id: '00000000-0000-4000-8000-000000000000',
      project: { id: 1, project_key: 'BND' },
      attachments: {},
    });
    const sent = await sendAttachments(
      {
        io: {
          env: {},
          out: () => {},
          err: () => {},
          interactive: false,
          readInput: () => Promise.resolve(''),
          inputLines: async function* () {},
          ask: () => Promise.resolve(''),
          connect: httpTransport,
          fetch: () => Promise.reject(new Error('must not upload oversized attachment')),
          run: () => {
            throw new Error('This test runs no program');
          },
          openBrowser: () => Promise.resolve(false),
          sleep: () => Promise.resolve(),
          now: () => 0,
        },
        connection: { url: 'http://example.test', apiKey: 'k' },
        transport: () => Promise.resolve({ status: 200, data: { issue: { id: 42, project_id: 1, key_id: 1 }, attachments: [] } }),
        project: { id: 1, project_key: 'BND' },
        files: {
          read: (locator, start, end) => {
            readArgs.push([locator, start, end]);
            return Promise.resolve(new Uint8Array((end ?? 100) - (start ?? 0)));
          },
        },
        record,
        entry,
        maxBytes: 16,
      },
      [
        {
          source_key: 'a1',
          key_id: 1,
          filename: 'huge.bin',
          content_type: 'application/octet-stream',
          size: null,
          locator: 'att/huge.bin',
        },
      ],
      () => {}
    );
    assert.deepEqual(readArgs, [['att/huge.bin', 0, 17]]);
    assert.deepEqual({ ...sent, tooLarge: sent.tooLarge.map((file) => file.filename) }, { sent: 0, found: 0, tooLarge: ['huge.bin'] });
  });

  it('does not infer accounts from unique or shared names', () => {
    const decisions = decideUsers(
      [
        { ref: 'u1', name: '一意 太郎', email: '' },
        { ref: 'u2', name: '同名 花子', email: '' },
      ],
      {},
      { id: 1, isAdmin: true },
      [
        { id: 10, email: 'a@example.com', name: '一意 太郎' },
        { id: 11, email: 'b@example.com', name: '同名 花子' },
        { id: 12, email: 'c@example.com', name: '同名 花子' },
      ],
      new Set([10, 11, 12])
    );
    assert.deepEqual(
      decisions.map((d) => [d.ref, d.result, d.user_id]),
      [
        ['u1', 'none', null],
        ['u2', 'none', null],
      ]
    );
  });
});
