import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importCommand } from '../../cli/src/import-jooto.ts';
import { fetchFrom, httpTransport } from '../../cli/src/http.ts';
import type { Io } from '../../cli/src/io.ts';
import { ImportClient } from '../../cli/src/jooto/client.ts';
import { sqliteLoader } from '../../cli/src/jooto/sqlite-source.ts';
import { sendAttachments } from '../../cli/src/jooto/upload.ts';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import type { AttachmentToSend } from '../../importers/jooto/to-bundle.ts';
import * as attachmentRoute from '../../routes/api/migration/imports/[id]/attachments/index.ts';
import * as completeRoute from '../../routes/api/migration/imports/[id]/attachments/multipart/[upload]/complete.ts';
import * as partRoute from '../../routes/api/migration/imports/[id]/attachments/multipart/[upload]/parts/[n].ts';
import * as multipartRoute from '../../routes/api/migration/imports/[id]/attachments/multipart/index.ts';
import * as finishRoute from '../../routes/api/migration/imports/[id]/finish.ts';
import * as importRoute from '../../routes/api/migration/imports/[id]/index.ts';
import * as issuesRoute from '../../routes/api/migration/imports/[id]/issues.ts';
import * as refsRoute from '../../routes/api/migration/imports/[id]/refs.ts';
import * as createRoute from '../../routes/api/migration/imports/index.ts';
import * as planRoute from '../../routes/api/migration/imports/plan.ts';
import { MAX_CHUNK_BYTES } from '../../server/import-api.ts';
import type { Env } from '../../server/types.ts';
import { FIXTURE_FILES, buildJootoExportZip } from '../helpers/jooto-export-fixture.ts';
import { createMemoryBucket, createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

/*
 * The CLI against the real import routes, over HTTP, so that a difference between what the CLI sends and what the
 * server takes fails here and not on a user's import.
 */

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-jooto-server-'));
const servers: { stop(force?: boolean): unknown }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
  fs.rmSync(scratch, { recursive: true, force: true });
});

const ROUTES = {
  '/api/migration/imports/plan': planRoute,
  '/api/migration/imports': createRoute,
  '/api/migration/imports/:id': importRoute,
  '/api/migration/imports/:id/refs': refsRoute,
  '/api/migration/imports/:id/issues': issuesRoute,
  '/api/migration/imports/:id/finish': finishRoute,
  '/api/migration/imports/:id/attachments': attachmentRoute,
  '/api/migration/imports/:id/attachments/multipart': multipartRoute,
  '/api/migration/imports/:id/attachments/multipart/:upload/parts/:n': partRoute,
  '/api/migration/imports/:id/attachments/multipart/:upload/complete': completeRoute,
};

/** Stands between the CLI and the routes: answers a request itself, or passes it on with `forward`. */
type Tap = (request: Request, forward: () => Promise<Response>) => Promise<Response>;

async function tasklog() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const STORAGE = createMemoryBucket();
  const app = createRouteApp({ DB, STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, ROUTES);
  const seen: { method: string; route: string; status: number; length: string | null }[] = [];
  let tap: Tap = (_request, forward) => forward();
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const response = await tap(request, () => app.fetch(request));
      seen.push({
        method: request.method,
        route: url.pathname.replace(/\/imports\/\d+/, '/imports/:id').replace(/multipart\/\d+/, 'multipart/:upload'),
        status: response.status,
        length: request.headers.get('Content-Length'),
      });
      return response;
    },
  });
  servers.push(server);
  const url = server.url.origin;
  const apiKey = seededApiKey(sqlite, 'admin');
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: { TASKLOG_CONFIG: path.join(scratch, 'none.json'), TASKLOG_URL: url, TASKLOG_API_KEY: apiKey },
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    interactive: false,
    readInput: () => Promise.resolve(''),
    inputLines: async function* () {},
    ask: () => Promise.resolve(''),
    connect: httpTransport,
    fetch: fetchFrom,
  };
  const deps = { sleep: () => Promise.resolve(), loadSqlite: sqliteLoader() };
  /** Runs `tasklog import` as the seeded user `handle`. */
  const run = async (argv: string[], handle = 'admin') => {
    out.length = 0;
    err.length = 0;
    const env = { ...io.env, TASKLOG_API_KEY: seededApiKey(sqlite, handle) };
    const code = await importCommand(argv, { ...io, env }, deps);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const count = (sql: string, ...params: (string | number)[]) => (sqlite.prepare(sql).get(...params) as { n: number }).n;
  const client = new ImportClient(io, { url, apiKey }, () => Promise.resolve());
  return { sqlite, STORAGE, seen, run, count, client, setTap: (next: Tap) => void (tap = next) };
}

const HEADER = 'リスト,タスク番号,タスク名,説明,ラベル,担当者,開始日,締切日,チェックリスト,チェックリスト項目,コメント';
const row = (cells: string[]) => cells.map((cell) => (/[",\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)).join(',');

function writeCsv(name: string, rows: string[][]): string {
  const file = path.join(scratch, name);
  fs.writeFileSync(file, `﻿${[HEADER, ...rows.map(row)].join('\r\n')}\r\n`);
  return file;
}

describe('tasklog import jooto against the import routes', () => {
  it('imports an old CSV with categories, checklists and comments, and adds nothing when run again', async () => {
    const { run, count, sqlite } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_合成ボード.csv', [
      ['未着手', '1', '準備', '説明 1', '赤, 青', '', '2026-03-01T09:30:00+09:00', '2026-03-02', '手順', '一', '利用者A: 了解'],
      ['', '', '', '', '', '', '', '', '', '二', '利用者B: 確認します'],
      ['完了', '2', '確認', '', '青', '', '2026-03-05', '2026-03-06', '', '', ''],
    ]);
    const plan = await run(['jooto', 'plan', csv, '--project-key', '合成ボード=SYNTH']);
    assert.equal(plan.code, 0, plan.err);
    assert.equal(count('SELECT COUNT(*) AS n FROM projects WHERE project_key = ?', 'SYNTH'), 0);

    const first = await run(['jooto', 'run', csv, '--yes', '--project-key', '合成ボード=SYNTH']);
    assert.equal(first.code, 0, first.err);
    const issues = sqlite
      .prepare(
        `SELECT i.key_id, i.start_date, i.due_date, s.name AS status,
           (SELECT group_concat(c.name, ',') FROM issue_categories ic JOIN categories c ON c.id = ic.category_id WHERE ic.issue_id = i.id) AS categories,
           (SELECT COUNT(*) FROM issue_comments m WHERE m.issue_id = i.id) AS comments,
           (SELECT COUNT(*) FROM issue_checklist_items ci JOIN issue_checklists cl ON cl.id = ci.checklist_id WHERE cl.issue_id = i.id) AS items
         FROM issues i JOIN projects p ON p.id = i.project_id JOIN statuses s ON s.id = i.status_id
         WHERE p.project_key = 'SYNTH' ORDER BY i.key_id`
      )
      .all();
    assert.deepEqual(
      issues.map((issue) => ({ ...issue })),
      [
        { key_id: 1, start_date: '2026-03-01', due_date: '2026-03-02', status: '未着手', categories: '赤,青', comments: 2, items: 2 },
        { key_id: 2, start_date: '2026-03-05', due_date: '2026-03-06', status: '完了', categories: '青', comments: 0, items: 0 },
      ]
    );

    const again = await run(['jooto', 'run', csv, '--yes', '--project-key', '合成ボード=SYNTH']);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /取り込み済みのため飛ばした/);
    assert.equal(count("SELECT COUNT(*) AS n FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'SYNTH'"), 2);
  });

  it("says another person's import of the same board was there, without naming it", async () => {
    const { run, count } = await tasklog();
    const csv = writeCsv('2026-12-08_130000_共有ボード.csv', [['未着手', '1', '準備', '', '', '', '', '', '', '', '']]);
    assert.equal((await run(['jooto', 'run', csv, '--yes', '--project-key', '共有ボード=SHARED'])).code, 0);

    const plan = await run(['jooto', 'plan', csv, '--project-key', '共有ボード=SHARED'], 'sato');
    assert.equal(plan.code, 0, plan.err);
    assert.match(plan.out, /共有ボード → SHARED_2（ほかの人が取り込み済み（飛ばす。別に作るなら --as-new））/);
    const skipped = await run(['jooto', 'run', csv, '--yes', '--project-key', '共有ボード=SHARED'], 'sato');
    assert.equal(skipped.code, 0, skipped.err);
    assert.match(skipped.out, /取り込み済みのため飛ばした（ほかの人の取り込み。別に作るなら --as-new）/);
    assert.match(skipped.err, /取り込み済みのため飛ばしました（ほかの人の取り込み）/);
    assert.doesNotMatch(skipped.out, /SHARED\b/);
    const anew = await run(['jooto', 'run', csv, '--yes', '--as-new', '--project-key', '共有ボード=SHARED'], 'sato');
    assert.equal(anew.code, 0, anew.err);
    assert.equal(count("SELECT COUNT(*) AS n FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'SHARED_2'"), 1);
  });

  it('fills each request close to the byte limit the server takes, and sends the rest of a long thread to the issue', async () => {
    const { run, count, seen } = await tasklog();
    // 100 issues of about 20KB: the limit in bytes, not the 50 issues, ends each request.
    const rows = Array.from({ length: 100 }, (_, i) => [
      '未着手',
      String(i + 1),
      `課題 ${i + 1}`,
      'あ'.repeat(6_600),
      '',
      '',
      '',
      '',
      '',
      '',
      '',
    ]);
    // 250 comments on one issue: more than one request takes, so its last 50 go to the issue the first request made.
    rows.push(['未着手', '101', '長いスレッド', '', '', '', '', '', '', '', '利用者A: 1']);
    for (let n = 2; n <= 250; n++) rows.push(['', '', '', '', '', '', '', '', '', '', `利用者A: ${n}`]);
    const csv = writeCsv('2026-12-08_120000_大きいボード.csv', rows);

    const result = await run(['jooto', 'run', csv, '--yes', '--project-key', '大きいボード=LARGE']);
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.err, /減らして送り直します/);
    const sent = seen.filter((request) => request.route === '/api/migration/imports/:id/issues');
    assert.ok(sent.every((request) => request.status === 200));
    const lengths = sent.map((request) => Number(request.length));
    assert.ok(Math.max(...lengths) <= MAX_CHUNK_BYTES);
    assert.ok(Math.max(...lengths) > MAX_CHUNK_BYTES - 25_000, lengths.join(', '));
    assert.equal(count("SELECT COUNT(*) AS n FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'LARGE'"), 101);
    assert.equal(
      count(
        "SELECT COUNT(*) AS n FROM issue_comments c JOIN issues i ON i.id = c.issue_id JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'LARGE' AND i.key_id = 101"
      ),
      250
    );
  });

  it('names an issue no request can carry and stops before it makes the project', async () => {
    const { run, count, seen } = await tasklog();
    const csv = writeCsv('2026-12-08_120000_重いボード.csv', [
      ['未着手', '1', '普通の課題', '', '', '', '', '', '', '', ''],
      ['未着手', '2', '長すぎる説明', 'あ'.repeat(320_000), '', '', '', '', '', '', ''],
    ]);
    const result = await run(['jooto', 'run', csv, '--yes', '--project-key', '重いボード=HEAVY']);
    assert.equal(result.code, 1);
    assert.match(result.err, /900,000 バイト.*#2$/m);
    assert.equal(count("SELECT COUNT(*) AS n FROM projects WHERE project_key = 'HEAVY'"), 0);
    assert.equal(seen.filter((request) => request.route === '/api/migration/imports').length, 0);
  });

  it('imports a ZIP with its attachments, each sent with its length, and adds nothing when run again', async () => {
    const { run, count, seen, STORAGE } = await tasklog();
    const zip = path.join(scratch, 'jooto-export.zip');
    fs.writeFileSync(zip, buildJootoExportZip());
    const first = await run(['jooto', 'run', zip, '--yes', '--only', '開発 Alpha']);
    assert.equal(first.code, 0, first.err);
    const totals = () => [
      count("SELECT COUNT(*) AS n FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'ALPHA'"),
      count(
        "SELECT COUNT(*) AS n FROM issue_comments c JOIN issues i ON i.id = c.issue_id JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'ALPHA'"
      ),
      count(
        "SELECT COUNT(*) AS n FROM attachments a JOIN issues i ON i.id = a.issue_id JOIN projects p ON p.id = i.project_id WHERE p.project_key = 'ALPHA'"
      ),
    ];
    assert.deepEqual(totals(), [12, 5, 3]);
    const puts = seen.filter((request) => request.route === '/api/migration/imports/:id/attachments');
    assert.deepEqual(
      puts.map((request) => Number(request.length)).sort((a, b) => a - b),
      [301, 302, 303].map((id) => FIXTURE_FILES[id].data.length).sort((a, b) => a - b)
    );
    assert.equal(STORAGE.objects.size, 3);

    seen.length = 0;
    const again = await run(['jooto', 'run', zip, '--yes', '--only', '開発 Alpha']);
    assert.equal(again.code, 0, again.err);
    assert.deepEqual(totals(), [12, 5, 3]);
    assert.ok(!seen.some((request) => request.method === 'PUT' || request.route.endsWith('/issues')));
  });
});

describe('large attachments against the import routes', () => {
  /** An import of the ZIP's first board without its files, and one of the files to send in parts. */
  const setup = async () => {
    const server = await tasklog();
    const zip = path.join(scratch, 'jooto-export-parts.zip');
    fs.writeFileSync(zip, buildJootoExportZip());
    const result = await server.run(['jooto', 'run', zip, '--yes', '--only', '開発 Alpha', '--skip-attachments']);
    assert.equal(result.code, 0, result.err);
    const importId = (server.sqlite.prepare("SELECT id FROM import_sources WHERE source_project_key = 'b1'").get() as { id: number }).id;
    const data = FIXTURE_FILES[303].data;
    const attachment: AttachmentToSend = {
      source_key: 'a303',
      issue: 't102',
      filename: FIXTURE_FILES[303].name,
      content_type: 'application/octet-stream',
      size: data.length,
      locator: 'a303',
    };
    const files = {
      read: () => Promise.resolve(data),
      async *pieces(_locator: string, size: number) {
        for (let start = 0; start < data.length; start += size) yield data.subarray(start, start + size);
      },
    };
    // A limit of 1 byte sends the file in parts; the server's part size makes it one part.
    const send = (list = [attachment]) => sendAttachments(server.client, importId, list, files, () => {}, { limit: 1 });
    const stored = () => server.count('SELECT COUNT(*) AS n FROM attachments WHERE filename = ?', FIXTURE_FILES[303].name);
    return { ...server, importId, attachment, send, stored };
  };

  it('starts again when the answer to a completed upload was lost', async () => {
    const { setTap, send, stored, seen } = await setup();
    let lost = false;
    setTap(async (request, forward) => {
      const response = await forward();
      if (!lost && request.url.endsWith('/complete')) {
        lost = true;
        return new Response('bad gateway', { status: 502 });
      }
      return response;
    });
    const result = await send();
    // The server holds the file from the first complete; the start again finds it there.
    assert.deepEqual(result, { sent: 0, skipped: 1, orphaned: [], tooLarge: [] });
    assert.equal(stored(), 1);
    assert.deepEqual(
      seen.filter((request) => request.route.includes('/complete')).map((request) => request.status),
      [502, 404]
    );
  });

  it('starts again and sends the part the server does not hold', async () => {
    const { setTap, send, stored, seen } = await setup();
    let dropped = false;
    setTap((request, forward) => {
      if (!dropped && request.url.includes('/parts/')) {
        dropped = true;
        return Promise.resolve(Response.json({ part: 1, etag: 'never-stored' }));
      }
      return forward();
    });
    assert.deepEqual(await send(), { sent: 1, skipped: 0, orphaned: [], tooLarge: [] });
    assert.equal(stored(), 1);
    assert.deepEqual(
      seen.filter((request) => request.route.includes('/complete')).map((request) => request.status),
      [400, 201]
    );
  });

  it('starts a new upload when the server dropped the one under way', async () => {
    const { setTap, send, stored, sqlite } = await setup();
    let gone = false;
    setTap((request, forward) => {
      if (!gone && request.url.endsWith('/complete')) {
        gone = true;
        sqlite.prepare('DELETE FROM import_uploads').run();
      }
      return forward();
    });
    assert.deepEqual(await send(), { sent: 1, skipped: 0, orphaned: [], tooLarge: [] });
    assert.equal(stored(), 1);
  });

  it('passes over a file larger than the server takes and goes on with the rest', async () => {
    const { send, attachment, stored } = await setup();
    const huge = { ...attachment, source_key: 'a-huge', filename: 'huge.bin', size: 5 * 1024 ** 3 + 1 };
    assert.deepEqual(await send([huge, attachment]), { sent: 1, skipped: 0, orphaned: [], tooLarge: ['huge.bin'] });
    assert.equal(stored(), 1);
  });
});
