import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importCommand } from '../../cli/src/import-jooto.ts';
import type { Io } from '../../cli/src/io.ts';
import { main } from '../../cli/src/main.ts';
import type { BundleIssue, BundleUser, ImportCreateRequest, ImportPlanRequest } from '../../importers/bundle.ts';
import type { ApiRequest, ApiResponse } from '../../spec/client.ts';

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
  finished: unknown[];
}

/** The chunked import API of a Tasklog server, held in memory, with failures a test can switch on. */
class FakeServer {
  readonly imports = new Map<string, StoredImport>();
  readonly requests: ApiRequest[] = [];
  /** Answers a request for issues with 500 when this says so. */
  failIssues: (issues: BundleIssue[], call: number) => boolean = () => false;
  isAdmin = true;
  private issueCalls = 0;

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
        return { status: 409, data: { error: { code: 'IMPORT_EXISTS', message: '取り込み済みです' }, project_key: stored.project_key } };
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
        finished: [],
      };
      this.imports.set(body.as_new ? `${body.source_project_key}#${fresh.id}` : body.source_project_key, fresh);
      return this.created(fresh, 'created');
    }
    if (route === 'GET /api/migration/imports/:id/refs') {
      const stored = this.byId(request.path);
      const keys =
        request.query.kind === 'issue' ? [...stored.issues.keys()] : request.query.kind === 'comment' ? [...stored.comments] : [];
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
      const stored = this.byId(request.path);
      const inserted = { issues: 0, comments: 0, checklists: 0, items: 0 };
      const skipped = { issues: 0, comments: 0 };
      for (const issue of issues) {
        if (stored.issues.has(issue.source_key!)) skipped.issues++;
        else {
          stored.issues.set(issue.source_key!, { ...issue, comments: [] });
          inserted.issues++;
          inserted.checklists += issue.checklists?.length ?? 0;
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
    if (route === 'POST /api/migration/imports/:id/finish') {
      const stored = this.byId(request.path);
      stored.status = 'done';
      stored.finished.push(request.body);
      return { status: 200, data: { status: 'done' } };
    }
    return { status: 404, data: { error: { code: 'NOT_FOUND', message: route } } };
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

async function run(server: FakeServer, argv: string[], options: { interactive?: boolean; answers?: string[] } = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const answers = [...(options.answers ?? [])];
  const io: Io = {
    env: { TASKLOG_CONFIG: path.join(scratch, 'none.json'), TASKLOG_URL: 'https://tasklog.test', TASKLOG_API_KEY: 'pk_test' },
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    interactive: options.interactive ?? false,
    readInput: () => Promise.resolve(''),
    inputLines: async function* () {},
    ask: () => Promise.resolve(answers.shift() ?? ''),
    connect: () => (request) => Promise.resolve(server.handle(structuredClone(request))),
    fetch: () => Promise.reject(new Error('This test sends no files')),
  };
  const code = await importCommand(argv, io, {
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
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
    assert.deepEqual(plan.projects, [{ source_project_key: 'サンプル', name: 'サンプル', project_key: 'SAMPLE' }]);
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
    await assert.rejects(run(server, ['jooto', 'plan']), /CSV を指定/);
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
