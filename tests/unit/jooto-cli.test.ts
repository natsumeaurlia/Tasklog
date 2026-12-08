import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importCommand } from '../../cli/src/import-jooto.ts';
import type { ImportDeps } from '../../cli/src/import-jooto.ts';
import type { Io } from '../../cli/src/io.ts';
import { ImportClient } from '../../cli/src/jooto/client.ts';
import { sqliteLoader } from '../../cli/src/jooto/sqlite-source.ts';
import { sendAttachments } from '../../cli/src/jooto/upload.ts';
import { ConnectionError } from '../../cli/src/http.ts';
import { main } from '../../cli/src/main.ts';
import type { BundleIssue, BundleUser, ImportCreateRequest, ImportPlanRequest } from '../../importers/bundle.ts';
import type { AttachmentToSend } from '../../importers/jooto/to-bundle.ts';
import type { ApiRequest, ApiResponse } from '../../spec/client.ts';
import { FIXTURE_FILES, buildJootoExportZip } from '../helpers/jooto-export-fixture.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-jooto-cli-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const HEADER = 'リスト,タスク番号,タスク名,説明,ラベル,担当者,開始日,締切日,チェックリスト,チェックリスト項目,コメント';
const CSV = `\uFEFF${[
  HEADER,
  '未着手,1,T-001 準備,,"優先度:高, 設計",山田 太郎,2026-03-01T09:30:00+09:00,2026-03-02,手順,一,山田 太郎: 了解',
  ',,,,,,,,"",二,佐藤 花子:  ',
  '未着手,2,T-002 実装,,指定なし,,,,,,',
  '完了,3,T-003 確認,,設計,佐藤 花子,2026-03-05,2026-03-05,,,',
  '完了,5,T-005 公開,,,,,,,,',
].join('\r\n')}\r\n`;
const csvFile = path.join(scratch, '2026-12-08_120000_サンプル.csv');
fs.writeFileSync(csvFile, CSV);

interface StoredImport {
  id: number;
  status: 'importing' | 'done';
  has_ids: boolean;
  fingerprint: string;
  project_key: string;
  header: ImportCreateRequest;
  issues: Map<string, BundleIssue>;
  comments: Set<string>;
  attachments: Map<string, { meta: Record<string, string>; bytes: Uint8Array }>;
  uploads: Map<number, { meta: Record<string, string>; parts: Map<number, Uint8Array> }>;
  finished: unknown[];
}

const concat = (parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts));

/** The chunked import API of a Tasklog server, held in memory, with failures a test can switch on. */
class FakeServer {
  readonly imports = new Map<string, StoredImport>();
  readonly requests: ApiRequest[] = [];
  /** Answers a request for issues with 500 when this says so. */
  failIssues: (issues: BundleIssue[], call: number) => boolean = () => false;
  /** Answers a request for issues with 413 when this says so. */
  tooLarge: (issues: BundleIssue[]) => boolean = () => false;
  /** The code of that 413: the import route's own, or the body limit's in front of every route. */
  tooLargeCode = 'IMPORT_CHUNK_TOO_LARGE';
  isAdmin = true;
  partSize = 33_554_432;
  /** Drops the connection on this many file requests before answering. */
  dropUploads = 0;
  private issueCalls = 0;
  private uploadIds = 0;

  private byId(path: string): StoredImport {
    const id = Number(/\/imports\/(\d+)\//.exec(path)?.[1]);
    return [...this.imports.values()].find((stored) => stored.id === id)!;
  }

  handle(request: ApiRequest): ApiResponse {
    this.requests.push(request);
    const route = `${request.method} ${request.path.replace(/\/imports\/\d+\//, '/imports/:id/')}`;
    if (route === 'POST /api/migration/imports/plan') {
      const body = request.body as unknown as ImportPlanRequest;
      return {
        status: 200,
        data: {
          users: body.users.map((user) => ({
            ref: user.ref,
            name: user.name,
            email: user.email,
            result: user.email ? 'linked' : 'none',
            user_id: user.email ? 7 : null,
            matched_by: user.email ? 'email' : null,
          })),
          projects: body.projects.map((project) => {
            const stored = this.imports.get(project.source_project_key);
            return {
              source_project_key: project.source_project_key,
              project_key: project.project_key,
              existing: stored
                ? { import_id: stored.id, project_key: stored.project_key, status: stored.status, has_ids: stored.has_ids }
                : null,
            };
          }),
          importer: { is_admin: this.isAdmin },
        },
      };
    }
    if (route === 'POST /api/migration/imports') {
      const body = request.body as unknown as ImportCreateRequest;
      const stored = this.imports.get(body.source_project_key);
      if (stored && !body.as_new) {
        if (stored.status === 'importing' && stored.fingerprint === body.fingerprint) return this.created(stored, 'resumed');
        if (stored.status === 'done' && stored.has_ids) return this.created(stored, 'incremental');
        return {
          status: 409,
          data: { error: { code: 'IMPORT_EXISTS', message: '取り込み済みです' }, import_id: stored.id, project_key: stored.project_key },
        };
      }
      const fresh: StoredImport = {
        id: this.imports.size + 1,
        status: 'importing',
        has_ids: body.has_ids,
        fingerprint: body.fingerprint,
        project_key: body.project.project_key,
        header: body,
        issues: new Map(),
        comments: new Set(),
        attachments: new Map(),
        uploads: new Map(),
        finished: [],
      };
      this.imports.set(body.as_new ? `${body.source_project_key}#${fresh.id}` : body.source_project_key, fresh);
      return this.created(fresh, 'created');
    }
    if (route === 'GET /api/migration/imports/:id/refs') {
      const stored = this.byId(request.path);
      const all = { issue: [...stored.issues.keys()], comment: [...stored.comments], attachment: [...stored.attachments.keys()] };
      const keys = all[request.query.kind as keyof typeof all];
      const sorted = keys.sort();
      const after = 'after' in request.query ? request.query.after : '';
      const page = sorted.filter((key) => key > after).slice(0, 2);
      return {
        status: 200,
        data: { refs: page.map((key) => ({ source_key: key, target_id: 1 })), next: page.length === 2 ? page[1] : null },
      };
    }
    if (route === 'POST /api/migration/imports/:id/issues') {
      const issues = (request.body as { issues: BundleIssue[] }).issues;
      this.issueCalls++;
      if (this.failIssues(issues, this.issueCalls)) return { status: 500, data: { error: { code: 'INTERNAL', message: 'boom' } } };
      if (this.tooLarge(issues)) return { status: 413, data: { error: { code: this.tooLargeCode, message: 'too large' } } };
      const stored = this.byId(request.path);
      const inserted = { issues: 0, comments: 0, checklists: 0, items: 0 };
      const skipped = { issues: 0, comments: 0 };
      for (const issue of issues) {
        if (stored.issues.has(issue.source_key!)) skipped.issues++;
        else {
          stored.issues.set(issue.source_key!, { ...issue, comments: [] });
          inserted.issues++;
          inserted.checklists += issue.checklists?.length ?? 0;
          inserted.items += issue.checklists?.reduce((sum, checklist) => sum + checklist.items.length, 0) ?? 0;
        }
        for (const comment of issue.comments) {
          if (stored.comments.has(comment.source_key!)) skipped.comments++;
          else {
            stored.comments.add(comment.source_key!);
            stored.issues.get(issue.source_key!)!.comments.push(comment);
            inserted.comments++;
          }
        }
      }
      return { status: 200, data: { inserted, skipped, warnings: [] } };
    }
    if (route === 'POST /api/migration/imports/:id/attachments/multipart') {
      const stored = this.byId(request.path);
      const meta = request.body as Record<string, string>;
      if (stored.attachments.has(meta.source_key)) return { status: 200, data: { skipped: true } };
      const open = [...stored.uploads].find(([, upload]) => upload.meta.source_key === meta.source_key);
      const id = open ? open[0] : ++this.uploadIds;
      if (!open) stored.uploads.set(id, { meta, parts: new Map() });
      const parts = [...stored.uploads.get(id)!.parts.keys()].sort((a, b) => a - b);
      return { status: 200, data: { upload_id: id, part_size: this.partSize, uploaded_parts: parts } };
    }
    if (/^POST \/api\/migration\/imports\/:id\/attachments\/multipart\/\d+\/complete$/.test(route)) {
      const stored = this.byId(request.path);
      const id = Number(/multipart\/(\d+)\//.exec(request.path)![1]);
      const upload = stored.uploads.get(id)!;
      const parts = [...upload.parts].sort(([a], [b]) => a - b).map(([, bytes]) => bytes);
      stored.uploads.delete(id);
      return this.attached(stored, upload.meta, concat(parts));
    }
    if (route === 'POST /api/migration/imports/:id/finish') {
      const stored = this.byId(request.path);
      stored.status = 'done';
      stored.finished.push(request.body);
      return { status: 200, data: { status: 'done' } };
    }
    return { status: 404, data: { error: { code: 'NOT_FOUND', message: route } } };
  }

  /** `PUT` of a file or a part of one, which the CLI sends through `io.fetch`. */
  handleBytes(method: string, target: string, bytes: Uint8Array): ApiResponse {
    const url = new URL(target, 'https://tasklog.test');
    this.requests.push({ method: method as ApiRequest['method'], path: url.pathname, query: Object.fromEntries(url.searchParams) });
    const stored = this.byId(url.pathname);
    const part = /multipart\/(\d+)\/parts\/(\d+)$/.exec(url.pathname);
    if (part) {
      stored.uploads.get(Number(part[1]))!.parts.set(Number(part[2]), bytes);
      return { status: 200, data: { part: Number(part[2]), etag: 'e' } };
    }
    const meta = Object.fromEntries(url.searchParams);
    if (stored.attachments.has(meta.source_key)) return { status: 200, data: { skipped: true } };
    if (!stored.issues.has(meta.issue)) return { status: 404, data: { error: { code: 'IMPORT_ISSUE_NOT_FOUND', message: 'no issue' } } };
    return this.attached(stored, meta, bytes);
  }

  private attached(stored: StoredImport, meta: Record<string, string>, bytes: Uint8Array): ApiResponse {
    stored.attachments.set(meta.source_key, { meta, bytes });
    const attachment = { id: stored.attachments.size, filename: meta.filename, content_type: meta.content_type, size_bytes: bytes.length };
    return { status: 201, data: { attachment, comment_linked: 'comment' in meta } };
  }

  private created(stored: StoredImport, state: string): ApiResponse {
    return {
      status: state === 'created' ? 201 : 200,
      data: {
        import_id: stored.id,
        state,
        project: { id: stored.id, project_key: stored.project_key, name: 'x' },
        users: { linked: 0, invited: 0 },
      },
    };
  }

  routes(): string[] {
    return this.requests.map((request) => `${request.method} ${request.path.replace(/\/imports\/\d+\//, '/imports/:id/')}`);
  }
}

interface Run {
  code: number;
  out: string;
  err: string;
  sleeps: number[];
}

function ioFor(server: FakeServer, out: string[], err: string[], options: { interactive?: boolean; answers?: string[] } = {}): Io {
  const answers = [...(options.answers ?? [])];
  return {
    env: { TASKLOG_CONFIG: path.join(scratch, 'none.json'), TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: 'pk_test' },
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    interactive: options.interactive ?? false,
    readInput: () => Promise.resolve(''),
    inputLines: async function* () {},
    ask: () => Promise.resolve(answers.shift() ?? ''),
    connect: () => (request) => Promise.resolve(server.handle(structuredClone(request))),
    fetch: async (_connection, target, init) => {
      if (server.dropUploads > 0) {
        server.dropUploads--;
        throw new ConnectionError('https://tasklog.test', new Error('connection reset'));
      }
      const bytes = new Uint8Array(init?.body as Uint8Array);
      const answer = server.handleBytes(init?.method ?? 'GET', target, bytes);
      return new Response(JSON.stringify(answer.data), { status: answer.status });
    },
  };
}

async function run(
  server: FakeServer,
  argv: string[],
  options: { interactive?: boolean; answers?: string[]; loadSqlite?: ImportDeps['loadSqlite'] } = {}
): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const code = await importCommand(argv, ioFor(server, out, err, options), {
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    loadSqlite: options.loadSqlite ?? sqliteLoader(),
  });
  return { code, out: out.join('\n'), err: err.join('\n'), sleeps };
}

describe('tasklog import jooto: plan', () => {
  it('shows the projects, lists, counts and people without writing', async () => {
    const server = new FakeServer();
    const result = await run(server, ['jooto', 'plan', csvFile, '--project-key', 'サンプル=SAMPLE']);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(server.routes(), ['POST /api/migration/imports/plan']);
    const plan = server.requests[0].body as unknown as ImportPlanRequest;
    assert.equal(plan.source, 'jooto:csv');
    assert.equal(plan.has_ids, false);
    // The file's fingerprint goes too, so the plan says whether this file would go on with an import under way.
    assert.match(plan.projects[0].fingerprint ?? '', /^[0-9a-f]{64}$/);
    assert.deepEqual(
      plan.projects.map((p) => [p.source_project_key, p.name, p.project_key]),
      [['サンプル', 'サンプル', 'SAMPLE']]
    );
    assert.deepEqual(
      plan.users.map((user: BundleUser) => user.ref),
      ['name:山田 太郎', 'name:佐藤 花子']
    );
    assert.match(result.out, /旧エクスポート CSV、時刻帯 Asia\/Tokyo/);
    assert.match(result.out, /\[1\/1\] サンプル → SAMPLE（新規）/);
    assert.match(result.out, /完了\s+完了\s+完了扱い（リスト名）\s+2 件/);
    assert.match(result.out, /課題 4、コメント 2、チェックリスト 1（アイテム 2）、添付 0 個/);
    assert.match(result.out, /山田 太郎\s+（なし）\s+結び付かない/);
    assert.match(result.out, /この入力に無いもの: 旧エクスポート CSV に無いため/);
    assert.match(result.out, /書き込み行数の見積もり: 約 \d+ 行/);
  });

  it('maps users with --user-map and prints JSON with --json', async () => {
    const server = new FakeServer();
    const map = path.join(scratch, 'map.json');
    fs.writeFileSync(map, JSON.stringify({ 'name:山田 太郎': 'Yamada@Example.com', 'name:佐藤 花子': 12, 'name:不在': null }));
    const result = await run(server, ['jooto', 'plan', csvFile, '--user-map', map, '--json']);
    assert.equal(result.code, 0, result.err);
    const plan = server.requests[0].body as unknown as ImportPlanRequest;
    assert.equal(plan.users[0].email, 'yamada@example.com');
    assert.deepEqual(plan.user_links, { 'name:佐藤 花子': 12 });
    const output = JSON.parse(result.out) as { warnings: string[]; projects: { project_key: string }[] };
    assert.equal(output.projects[0].project_key, 'JOOTO');
    assert.ok(output.warnings.some((warning) => warning.includes('name:不在')));
  });

  it('saves what it read with --out and warns that it holds names', async () => {
    const out = path.join(scratch, 'snapshot.json');
    const result = await run(new FakeServer(), ['jooto', 'plan', csvFile, '--out', out]);
    assert.equal(result.code, 0, result.err);
    const saved = JSON.parse(fs.readFileSync(out, 'utf8')) as { source: { kind: string }; boards: { tasks: unknown[] }[] };
    assert.equal(saved.source.kind, 'old_csv');
    assert.equal(saved.boards[0].tasks.length, 4);
    assert.match(result.err, /氏名とメールアドレス/);
  });

  it('refuses options it cannot use', async () => {
    const server = new FakeServer();
    await assert.rejects(run(server, ['jooto', 'plan', csvFile, '--timezone', 'Mars/Base']), /--timezone/);
    await assert.rejects(run(server, ['jooto', 'plan', csvFile, '--chunk-size', '51']), /--chunk-size/);
    await assert.rejects(run(server, ['jooto', 'plan', csvFile, '--project-key', 'サンプル=ア']), /英数字/);
    await assert.rejects(run(server, ['jooto', 'plan', csvFile, '--only', '無い']), /--only/);
    await assert.rejects(run(server, ['jooto', 'plan']), /ZIP か CSV を指定/);
    await assert.rejects(run(server, ['jooto', 'plan', path.join(scratch, 'none.zip')]), /ファイルが見つかりません/);
    await assert.rejects(run(server, ['backlog']), /jooto だけ/);
    assert.equal(server.requests.length, 0);
  });
});

describe('tasklog import jooto: run', () => {
  it('stops before writing without --yes when no one is at the terminal', async () => {
    const server = new FakeServer();
    await assert.rejects(run(server, ['jooto', 'run', csvFile]), /--yes/);
    assert.deepEqual(server.routes(), ['POST /api/migration/imports/plan']);
  });

  it('asks at the terminal and stops on no', async () => {
    const server = new FakeServer();
    const result = await run(server, ['jooto', 'run', csvFile], { interactive: true, answers: ['n'] });
    assert.equal(result.code, 1);
    assert.deepEqual(server.routes(), ['POST /api/migration/imports/plan']);
  });

  it('creates the project, sends issues in chunks and finishes; a second run skips it', async () => {
    const server = new FakeServer();
    const first = await run(server, ['jooto', 'run', csvFile, '--yes', '--chunk-size', '2']);
    assert.equal(first.code, 0, first.err);
    assert.deepEqual(server.routes(), [
      'POST /api/migration/imports/plan',
      'POST /api/migration/imports',
      'POST /api/migration/imports/:id/issues',
      'POST /api/migration/imports/:id/issues',
      'POST /api/migration/imports/:id/finish',
    ]);
    const stored = server.imports.get('サンプル')!;
    assert.equal(stored.status, 'done');
    assert.deepEqual([...stored.issues.keys()], ['#1', '#2', '#3', '#5']);
    assert.deepEqual(stored.header.statuses, [
      { name: '未着手', is_closed: 0, hidden_on_board: 0 },
      { name: '完了', is_closed: 1, hidden_on_board: 0 },
    ]);
    assert.deepEqual(
      stored.issues.get('#1')!.comments.map((comment) => comment.content),
      ['**山田 太郎**（Jooto での投稿者）\n\n了解', '**佐藤 花子**（Jooto での投稿者）\n\n（添付ファイルのみのコメント）']
    );
    assert.match((stored.finished[0] as { notes: string[] }).notes[0], /旧エクスポート CSV に無いため/);
    assert.match(first.out, /サンプル → JOOTO: 課題 4、コメント 2、チェックリスト 1/);
    assert.match(first.err, /\[1\/1\] JOOTO 課題 4\/4/);

    server.requests.length = 0;
    const again = await run(server, ['jooto', 'run', csvFile, '--yes']);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /取り込み済みのため飛ばした（既存のプロジェクト JOOTO/);
    assert.deepEqual(server.routes(), ['POST /api/migration/imports/plan', 'POST /api/migration/imports']);
    assert.equal(stored.issues.size, 4);
  });

  it('keeps the author of a linked comment in an administrator import', async () => {
    const server = new FakeServer();
    const map = path.join(scratch, 'map-email.json');
    fs.writeFileSync(map, JSON.stringify({ 'name:山田 太郎': 'yamada@example.com' }));
    const result = await run(server, ['jooto', 'run', csvFile, '--yes', '--user-map', map]);
    assert.equal(result.code, 0, result.err);
    const [kept, prefixed] = server.imports.get('サンプル')!.issues.get('#1')!.comments;
    assert.equal(kept.content, '了解');
    assert.equal(kept.author_ref, 'name:山田 太郎');
    assert.ok(prefixed.content.startsWith('**佐藤 花子**'));
  });

  it('stops after retries and goes on from where it stopped when run again', async () => {
    const server = new FakeServer();
    server.failIssues = (_issues, call) => call >= 2;
    const failed = await run(server, ['jooto', 'run', csvFile, '--yes', '--chunk-size', '1']);
    assert.equal(failed.code, 1);
    assert.deepEqual(failed.sleeps, [1000, 4000, 16000]);
    assert.match(failed.err, /同じコマンドをもう一度実行すると/);
    const stored = server.imports.get('サンプル')!;
    assert.equal(stored.status, 'importing');
    assert.deepEqual([...stored.issues.keys()], ['#1']);

    server.failIssues = () => false;
    server.requests.length = 0;
    const resumed = await run(server, ['jooto', 'run', csvFile, '--yes']);
    assert.equal(resumed.code, 0, resumed.err);
    assert.match(resumed.out, /再開/);
    assert.deepEqual(server.routes().slice(1), [
      'POST /api/migration/imports',
      'GET /api/migration/imports/:id/refs',
      'GET /api/migration/imports/:id/refs',
      'GET /api/migration/imports/:id/refs',
      'POST /api/migration/imports/:id/issues',
      'POST /api/migration/imports/:id/finish',
    ]);
    assert.deepEqual(
      server.requests.slice(2, 5).map((request) => request.query),
      [
        { kind: 'issue', limit: '5000' },
        { kind: 'comment', limit: '5000' },
        { kind: 'comment', limit: '5000', after: '#1/cm2' },
      ]
    );
    const sent = (server.requests[5].body as { issues: BundleIssue[] }).issues;
    assert.deepEqual(
      sent.map((issue) => issue.source_key),
      ['#2', '#3', '#5']
    );
    assert.deepEqual([...stored.issues.keys()], ['#1', '#2', '#3', '#5']);
    assert.equal(stored.comments.size, 2);
    assert.equal(stored.status, 'done');
  });

  it('halves the number of issues per request while the server keeps failing', async () => {
    const server = new FakeServer();
    server.failIssues = (issues) => issues.length > 1;
    const result = await run(server, ['jooto', 'run', csvFile, '--yes']);
    assert.equal(result.code, 0, result.err);
    assert.match(result.err, /2 件に減らして/);
    assert.match(result.err, /1 件に減らして/);
    const sizes = server.requests
      .filter((request) => request.path.endsWith('/issues'))
      .map((request) => (request.body as { issues: unknown[] }).issues.length);
    assert.deepEqual(sizes, [4, 4, 4, 4, 2, 2, 2, 2, 1, 1, 1, 1]);
    assert.equal(server.imports.get('サンプル')!.issues.size, 4);
  });
});

const zipFile = path.join(scratch, 'jooto-export.zip');
fs.writeFileSync(zipFile, buildJootoExportZip());
const otherShape = path.join(scratch, 'other-shape.zip');
fs.writeFileSync(otherShape, buildJootoExportZip({ dropColumn: { table: 'tasks', column: 'start_date_time' }, dropTable: 'activities' }));
const ATTACHMENT_ROUTE = 'PUT /api/migration/imports/:id/attachments';

describe('tasklog import jooto: organisation export ZIP', () => {
  it('plans every project with its lists, counts and the people', async () => {
    const server = new FakeServer();
    const result = await run(server, ['jooto', 'plan', zipFile]);
    assert.equal(result.code, 0, result.err);
    const plan = server.requests[0].body as unknown as ImportPlanRequest;
    assert.equal(plan.source, 'jooto:org:100');
    assert.equal(plan.has_ids, true);
    assert.deepEqual(
      plan.projects.map((project) => [project.source_project_key, project.project_key]),
      [
        ['b1', 'ALPHA'],
        ['b2', 'JOOTO'],
        ['b3', 'OLDARCHIVE'],
      ]
    );
    assert.deepEqual(Object.keys(plan.users[0]).sort(), ['email', 'name', 'ref', 'role']);
    assert.match(result.out, /組織情報のエクスポート ZIP、時刻帯 Asia\/Tokyo/);
    assert.match(result.out, /完了\s+完了\s+完了扱い（自動ステータス）\s+1 件/);
    assert.match(result.out, /旧リスト\s+状態「アーカイブ」（ボードに出さない）\s+2 件/);
    assert.match(result.out, /課題 12、コメント 5、チェックリスト 2（アイテム 3）、添付 3 個（52 B）/);
    assert.match(result.out, /完了・中止なのに未完了のリスト 1 件/);
    assert.match(result.out, /招待しない閲覧者: 1 人（閲覧 次郎）/);
    assert.match(result.out, /アクティビティ（履歴）/);
  });

  it('imports the issues and attachments, and adds nothing when run again', async () => {
    const server = new FakeServer();
    const first = await run(server, ['jooto', 'run', zipFile, '--yes', '--only', '開発 Alpha']);
    assert.equal(first.code, 0, first.err);
    const stored = server.imports.get('b1')!;
    assert.equal(stored.issues.size, 12);
    assert.equal(stored.comments.size, 5);
    assert.deepEqual([...stored.attachments.keys()].sort(), ['a301', 'a302', 'a303']);
    const screen = stored.attachments.get('a301')!;
    assert.deepEqual(screen.bytes, FIXTURE_FILES[301].data);
    assert.deepEqual(screen.meta, {
      source_key: 'a301',
      issue: 't106',
      comment: 'cm703',
      filename: 'screen.png',
      content_type: 'image/png',
      uploaded_at: '2026-03-02 03:00:00',
      owner_ref: 'u2',
    });
    assert.deepEqual(stored.attachments.get('a302')!.bytes, FIXTURE_FILES[302].data);
    assert.equal(stored.issues.get('t101')!.start_date, '2026-03-15');
    assert.match(first.out, /開発 Alpha → ALPHA: 課題 12、コメント 5、チェックリスト 2（アイテム 3）、添付 3 を追加/);
    assert.match((stored.finished[0] as { notes: string[] }).notes.join('\n'), /閲覧者 1 人は招待していない/);

    server.requests.length = 0;
    const again = await run(server, ['jooto', 'run', zipFile, '--yes', '--only', '開発 Alpha']);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /追い取り込み/);
    assert.match(again.out, /取り込み済みで飛ばしたもの: 課題 12、コメント 5、添付 3/);
    assert.match(again.out, /取り込み済みの課題の中身は変えていません/);
    const routes = server.routes();
    assert.ok(!routes.includes('POST /api/migration/imports/:id/issues'), routes.join('\n'));
    assert.ok(!routes.includes(ATTACHMENT_ROUTE), routes.join('\n'));
    assert.equal(stored.issues.size, 12);
  });

  it('leaves the attachments with --skip-attachments and the archived projects with --skip-archived-projects', async () => {
    const server = new FakeServer();
    const result = await run(server, ['jooto', 'run', zipFile, '--yes', '--skip-attachments', '--skip-archived-projects']);
    assert.equal(result.code, 0, result.err);
    assert.deepEqual([...server.imports.keys()], ['b1', 'b2']);
    assert.ok(!server.routes().includes(ATTACHMENT_ROUTE));
    assert.match((server.imports.get('b1')!.finished[0] as { notes: string[] }).notes.join('\n'), /添付ファイル 3 個は送っていない/);
  });

  it('stops on a database of another shape, lists its tables and writes nothing', async () => {
    const server = new FakeServer();
    const result = await run(server, ['jooto', 'plan', otherShape]);
    assert.equal(result.code, 1);
    assert.match(result.err, /どの形とも合いません。何も取り込んでいません/);
    assert.match(result.err, /テーブル: activities/);
    assert.match(result.err, /tasks の列: start_date_time/);
    assert.match(result.err, /export\.sqlite にあるテーブルと列:\n {2}attachments: id, board_id/);
    assert.match(result.err, /tasklog import jooto inspect/);
    assert.equal(server.requests.length, 0);
  });

  it('needs node:sqlite for a ZIP only; a CSV is read without it', async () => {
    const missing = sqliteLoader(() => Promise.reject(new Error('No such built-in module: node:sqlite')));
    const server = new FakeServer();
    const zip = await run(server, ['jooto', 'plan', zipFile], { loadSqlite: missing });
    assert.equal(zip.code, 1);
    assert.match(zip.err, /Node\.js 22\.13 以降が必要です/);
    assert.equal(server.requests.length, 0);
    const csv = await run(server, ['jooto', 'plan', csvFile], { loadSqlite: missing });
    assert.equal(csv.code, 0, csv.err);
  });

  it('halves the request when the server says it is too large', async () => {
    const server = new FakeServer();
    server.tooLarge = (issues) => issues.length > 2;
    const result = await run(server, ['jooto', 'run', csvFile, '--yes']);
    assert.equal(result.code, 0, result.err);
    const sizes = server.requests
      .filter((request) => request.path.endsWith('/issues'))
      .map((request) => (request.body as { issues: unknown[] }).issues.length);
    assert.deepEqual(sizes, [4, 2, 2]);
    assert.deepEqual(result.sleeps, []);
  });

  it('halves the request on the 413 of the body limit as well', async () => {
    const server = new FakeServer();
    server.tooLarge = (issues) => issues.length > 2;
    server.tooLargeCode = 'PAYLOAD_TOO_LARGE';
    const result = await run(server, ['jooto', 'run', csvFile, '--yes']);
    assert.equal(result.code, 0, result.err);
    assert.equal(server.imports.get('サンプル')!.issues.size, 4);
  });
});

describe('tasklog import jooto: inspect', () => {
  it('prints the files, tables, columns and the shape of dates, but no values', async () => {
    const server = new FakeServer();
    const result = await run(server, ['jooto', 'inspect', zipFile]);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /最上位: README\.txt、attachment\/、export\.sqlite/);
    assert.match(result.out, /tasks（15 行）/);
    assert.match(result.out, /start_date_time の値の形: 9999-99-99 99:99:99 \/ 9999-99-99/);
    assert.match(result.out, /合うプロファイル: assumed-v0/);
    for (const value of ['山田', 'example.com', '朝の打ち合わせ', 'サンプル組織', '確認しました', 'screen.png'])
      assert.ok(!result.out.includes(value), value);
    assert.equal(server.requests.length, 0);
  });

  it('names what is missing when no profile fits, and prints JSON with --json', async () => {
    const result = await run(new FakeServer(), ['jooto', 'inspect', otherShape, '--json']);
    assert.equal(result.code, 0, result.err);
    const report = JSON.parse(result.out) as {
      profile: string | null;
      missing: Record<string, { tables: string[]; columns: Record<string, string[]> }>;
    };
    assert.equal(report.profile, null);
    assert.deepEqual(report.missing['assumed-v0'], { tables: ['activities'], columns: { tasks: ['start_date_time'] } });
  });
});

describe('sending attachments', () => {
  const setup = async () => {
    const server = new FakeServer();
    const result = await run(server, ['jooto', 'run', zipFile, '--yes', '--only', '開発 Alpha', '--skip-attachments']);
    assert.equal(result.code, 0, result.err);
    const stored = server.imports.get('b1')!;
    const sleeps: number[] = [];
    const client = new ImportClient(ioFor(server, [], []), { url: 'https://tasklog.test', apiKey: 'pk_test' }, (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    });
    const files = {
      read: (locator: string) => Promise.resolve(FIXTURE_FILES[Number(locator.split('/')[1])].data),
      async *pieces(locator: string, size: number) {
        const data = FIXTURE_FILES[Number(locator.split('/')[1])].data;
        for (let start = 0; start < data.length; start += size) yield data.subarray(start, start + size);
      },
    };
    const attachment = (id: number, issue: string): AttachmentToSend => ({
      source_key: `a${id}`,
      issue,
      filename: FIXTURE_FILES[id].name,
      content_type: 'application/octet-stream',
      size: FIXTURE_FILES[id].data.length,
      locator: `attachment/${id}/${FIXTURE_FILES[id].name}`,
    });
    return { server, stored, client, files, attachment, sleeps };
  };

  it('sends a large file in parts and leaves out the parts the server holds', async () => {
    const { server, stored, client, files, attachment } = await setup();
    server.partSize = 4;
    stored.uploads.set(50, { meta: { source_key: 'a301' }, parts: new Map([[1, FIXTURE_FILES[301].data.subarray(0, 4)]]) });
    server.requests.length = 0;
    const progress: string[] = [];
    const result = await sendAttachments(
      client,
      stored.id,
      [attachment(301, 't106'), attachment(303, 't102')],
      files,
      (text) => void progress.push(text),
      {
        limit: 5,
      }
    );
    assert.deepEqual(result, { sent: 2, skipped: 0, orphaned: [], tooLarge: [] });
    assert.deepEqual(stored.attachments.get('a301')!.bytes, FIXTURE_FILES[301].data);
    assert.deepEqual(stored.attachments.get('a303')!.bytes, FIXTURE_FILES[303].data);
    const parts = server.requests
      .filter((request) => request.path.includes('/parts/'))
      .map((request) => request.path.replace(/.*multipart\//, ''));
    assert.deepEqual(
      parts.filter((part) => part.startsWith('50/')),
      ['50/parts/2', '50/parts/3']
    );
    assert.equal(parts.filter((part) => !part.startsWith('50/')).length, 5);
    assert.deepEqual(progress, ['添付 1/2', '添付 2/2']);

    const again = await sendAttachments(client, stored.id, [attachment(301, 't106')], files, () => {}, { limit: 5 });
    assert.deepEqual(again, { sent: 0, skipped: 1, orphaned: [], tooLarge: [] });
  });

  it('sends a file again after the connection drops', async () => {
    const { server, stored, client, files, attachment, sleeps } = await setup();
    server.dropUploads = 2;
    const result = await sendAttachments(client, stored.id, [attachment(303, 't102')], files, () => {});
    assert.deepEqual(result, { sent: 1, skipped: 0, orphaned: [], tooLarge: [] });
    assert.deepEqual(sleeps, [1000, 4000]);
    assert.deepEqual(stored.attachments.get('a303')!.bytes, FIXTURE_FILES[303].data);
  });

  it('passes over a file whose issue the import does not hold', async () => {
    const { stored, client, files, attachment } = await setup();
    const result = await sendAttachments(client, stored.id, [attachment(302, 't999'), attachment(303, 't102')], files, () => {});
    assert.deepEqual(result, { sent: 1, skipped: 0, orphaned: ['手順.txt'], tooLarge: [] });
  });

  it('reads an attachment with unknown size only once when it fits in a single request', async () => {
    const { stored, client, files, attachment } = await setup();
    let reads = 0;
    const countedFiles = {
      read: (locator: string) => {
        reads++;
        return files.read(locator);
      },
      pieces: (locator: string, size: number) => files.pieces(locator, size),
    };
    const unknownSize: AttachmentToSend = { ...attachment(303, 't102'), size: null };
    const result = await sendAttachments(client, stored.id, [unknownSize], countedFiles, () => {});
    assert.deepEqual(result, { sent: 1, skipped: 0, orphaned: [], tooLarge: [] });
    assert.equal(reads, 1);
    assert.deepEqual(stored.attachments.get('a303')!.bytes, FIXTURE_FILES[303].data);
  });
});

describe('tasklog import jooto: help', () => {
  it('is reachable from the main command and listed in the overview', async () => {
    const out: string[] = [];
    const io = { env: {}, out: (text: string) => void out.push(text), err: () => {} } as unknown as Io;
    assert.equal(await main(['import', '--help'], io), 0);
    assert.match(out.join('\n'), /tasklog import jooto plan/);
    out.length = 0;
    assert.equal(await main(['--help'], io), 0);
    assert.match(out.join('\n'), /import jooto\s+Jooto のエクスポートを取り込む/);
  });
});
