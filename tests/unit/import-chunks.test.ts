import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as projectIssuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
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
import { PART_SIZE } from '../../server/import-api.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, failNextQuery, holdNextWrite, issueApiKey, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

type Row = Record<string, unknown>;

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const STORAGE = createMemoryBucket();
  const app = createRouteApp({ DB, STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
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
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/issues': projectIssuesRoute,
  });
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const userId = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const all = (sql: string, ...params: (string | number)[]) => sqlite.prepare(sql).all(...params) as Row[];
  const count = (table: string) => (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const queries = () => (DB as unknown as { _queries: () => number })._queries();
  const admin = as('admin');
  /** Starts an import as `headers` and returns its id. */
  const start = async (overrides: Row = {}, headers = admin) => {
    const res = await app.request('/api/migration/imports', { method: 'POST', headers, body: header(overrides) });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.import_id as number;
  };
  const sendIssues = (id: number, issues: Row[], headers = admin) =>
    app.request(`/api/migration/imports/${id}/issues`, { method: 'POST', headers, body: { issues } });
  return { app, DB, sqlite, STORAGE, as, admin, userId, all, count, queries, start, sendIssues };
}

/** The header of a synthetic board export. */
function header(overrides: Row = {}): Row {
  return {
    source: 'jooto',
    source_project_key: 'board-1',
    fingerprint: 'fp-1',
    has_ids: true,
    project: { project_key: 'BOARD', name: '合成ボード' },
    users: [
      { ref: 'u-a', name: '利用者A', email: 'person-a@example.com', role: 'member', project_role: 'admin' },
      { ref: 'u-b', name: '利用者B', email: 'person-b@example.com', role: 'member' },
    ],
    user_links: {},
    issueTypes: [{ name: 'タスク', color: '#1C7ED6' }],
    statuses: [
      { name: '未着手', color: '#E5484D', is_closed: 0 },
      { name: 'アーカイブ', color: '#9E9E9E', is_closed: 1, hidden_on_board: 1 },
    ],
    categories: [
      { name: '赤', color: '#E5484D', display_order: 1 },
      { name: '青', color: '#3E63DD', display_order: 2 },
    ],
    customFields: [{ name: '元のリスト', field_type: 'text' }],
    ...overrides,
  };
}

/** Issue `n` of the synthetic export, with two categories and assignees, a watcher, a checklist and a comment. */
function issue(n: number, overrides: Row = {}): Row {
  return {
    source_key: `t-${n}`,
    key_id: n,
    summary: `タスク ${n}`,
    description: `説明 ${n}`,
    issue_type_name: 'タスク',
    status_name: '未着手',
    category_names: ['赤', '青'],
    assignee_refs: ['u-a', 'u-b'],
    watcher_refs: ['u-b'],
    created_by_ref: 'u-a',
    created_at: '2026-01-02 03:04:05',
    updated_at: '2026-01-03 03:04:05',
    custom_fields: { 元のリスト: '未着手' },
    checklists: [
      {
        title: '準備',
        items: [
          { content: '項目 1', checked: 1, assignee_ref: 'u-a', start_date: '2026-01-01', due_date: '2026-01-05' },
          { content: '項目 2', checked: 0 },
        ],
      },
    ],
    comments: [
      { source_key: `c-${n}-1`, content: `コメント ${n}`, author_ref: 'u-b', author: '利用者B', created_at: '2026-01-02 04:00:00' },
    ],
    ...overrides,
  };
}

describe('import API: plan and start', () => {
  it('plans links, existing imports and project keys without writing', async () => {
    const { app, admin, as, userId, count, start } = await workspace();
    const existing = await start();
    const before = ['users', 'projects', 'import_sources'].map(count);
    const body = {
      source: 'jooto',
      users: [
        { ref: 'u-s', name: '佐藤', email: 'SATO@tasklog.example' },
        { ref: 'u-n', name: '新しい人', email: 'person-c@example.com' },
        { ref: 'u-x', name: '結び付けない人', email: 'person-d@example.com' },
        { ref: 'u-t', name: '選んだ人', email: '' },
      ],
      user_links: { 'u-x': null, 'u-t': userId('tanaka') },
      projects: [
        { source_project_key: 'board-1', project_key: 'BOARD' },
        { source_project_key: 'board-2', project_key: 'TASK' },
        { source_project_key: 'board-3', project_key: 'new' },
        { source_project_key: 'board-4', project_key: 'NEW' },
      ],
    };
    const res = await app.request('/api/migration/imports/plan', { method: 'POST', headers: admin, body });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(
      res.data.users.map((u: Row) => [u.ref, u.result, u.user_id, u.matched_by]),
      [
        ['u-s', 'linked', userId('sato'), 'email'],
        ['u-n', 'invite', null, null],
        ['u-x', 'none', null, null],
        ['u-t', 'linked', userId('tanaka'), 'choice'],
      ]
    );
    assert.deepEqual(
      res.data.projects.map((p: Row) => [p.source_project_key, p.project_key, p.existing]),
      [
        ['board-1', 'BOARD', { import_id: existing, project_key: 'BOARD', status: 'importing', has_ids: true }],
        ['board-2', 'TASK_2', null],
        ['board-3', 'NEW', null],
        ['board-4', 'NEW_2', null],
      ]
    );
    assert.deepEqual(res.data.importer, { is_admin: true });
    assert.deepEqual(['users', 'projects', 'import_sources'].map(count), before);

    // Only a space admin's import invites people.
    const member = await app.request('/api/migration/imports/plan', { method: 'POST', headers: as('sato'), body });
    assert.equal(member.data.users[1].result, 'none');
    assert.deepEqual(member.data.importer, { is_admin: false });
  });

  it('tells in the plan whether the file sent would go on with the import under way', async () => {
    const { app, admin, start } = await workspace();
    await start({ has_ids: false, users: [] });
    const plan = async (fingerprint?: string) => {
      const project = { source_project_key: 'board-1', project_key: 'BOARD', ...(fingerprint ? { fingerprint } : {}) };
      const res = await app.request('/api/migration/imports/plan', {
        method: 'POST',
        headers: admin,
        body: { source: 'jooto', users: [], projects: [project] },
      });
      return res.data.projects[0].existing as Row;
    };
    assert.deepEqual([(await plan('fp-1')).resumable, (await plan('fp-2')).resumable], [true, false]);
    assert.equal('resumable' in (await plan()), false);
    const started = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: admin,
      body: header({ has_ids: false, users: [], fingerprint: 'fp-2' }),
    });
    assert.equal(started.status, 409);
  });

  it("links a person without an email to the one user of that name, for a space admin's import only", async () => {
    const { app, admin, as, sqlite, all, userId } = await workspace();
    const addUser = (handle: string, name: string, role: string, status: string) =>
      sqlite
        .prepare("INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES (?, ?, ?, '', ?, ?)")
        .run(handle, `${handle}@example.com`, name, role, status);
    addUser('suzuki-2', '鈴木 健太', 'member', 'active');
    addUser('gone', 'もういない人', 'member', 'suspended');
    addUser('partner', '外部 協力者', 'guest', 'active');
    const users = [
      { ref: 'u-1', name: '鈴木 健太', email: '', role: 'member' },
      { ref: 'u-2', name: '佐藤 美咲', email: '', role: 'member' },
      { ref: 'u-3', name: '佐藤 美咲', email: '', role: 'member' },
      { ref: 'u-4', name: 'もういない人', email: '', role: 'member' },
      { ref: 'u-5', name: '外部 協力者', email: '', role: 'member', project_role: 'admin' },
    ];
    const body = {
      source: 'jooto',
      users,
      user_links: { 'u-3': null },
      projects: [{ source_project_key: 'board-1', project_key: 'BOARD' }],
    };
    const plan = await app.request('/api/migration/imports/plan', { method: 'POST', headers: admin, body });
    assert.deepEqual(
      plan.data.users.map((u: Row) => [u.ref, u.result, u.user_id, u.matched_by]),
      [
        ['u-1', 'none', null, null],
        ['u-2', 'linked', userId('sato'), 'name'],
        ['u-3', 'none', null, null],
        ['u-4', 'none', null, null],
        ['u-5', 'linked', userId('partner'), 'name'],
      ]
    );
    const member = await app.request('/api/migration/imports/plan', { method: 'POST', headers: as('sato'), body });
    assert.deepEqual(
      member.data.users.map((u: Row) => u.result),
      ['none', 'none', 'none', 'none', 'none']
    );

    const created = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: admin,
      body: header({ users, user_links: { 'u-3': null } }),
    });
    assert.deepEqual([created.status, created.data.users], [201, { linked: 2, invited: 0 }]);
    assert.deepEqual(
      all(
        'SELECT u.user_id, m.role FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ? ORDER BY u.user_id',
        created.data.project.id as number
      ).map((r) => [r.user_id, r.role]),
      [
        ['admin', 'admin'],
        ['partner', 'member'],
        ['sato', 'member'],
      ]
    );
  });

  it('creates the project with its lists, then resumes, refuses or starts anew', async () => {
    const { app, admin, all, count, start } = await workspace();
    const res = await app.request('/api/migration/imports', { method: 'POST', headers: admin, body: header() });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.state, 'created');
    assert.equal(res.data.project.project_key, 'BOARD');
    assert.deepEqual(res.data.users, { linked: 2, invited: 2 });
    const id = res.data.import_id as number;
    const projectId = res.data.project.id as number;
    assert.deepEqual(
      all('SELECT name, is_closed, hidden_on_board FROM statuses WHERE project_id = ? ORDER BY display_order', projectId).map((r) => [
        r.name,
        r.is_closed,
        r.hidden_on_board,
      ]),
      [
        ['未着手', 0, 0],
        ['アーカイブ', 1, 1],
      ]
    );
    assert.deepEqual(
      all('SELECT name, color, display_order FROM categories WHERE project_id = ? ORDER BY display_order', projectId).map((r) => [
        r.name,
        r.color,
        r.display_order,
      ]),
      [
        ['赤', '#E5484D', 1],
        ['青', '#3E63DD', 2],
      ]
    );
    const projects = count('projects');

    const again = await app.request('/api/migration/imports', { method: 'POST', headers: admin, body: header() });
    assert.equal(again.status, 200);
    assert.deepEqual([again.data.import_id, again.data.state, again.data.users], [id, 'resumed', { linked: 2, invited: 0 }]);

    // A newer export of a source with ids resumes and adds the lists it names that the project lacks.
    const newer = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: admin,
      body: header({ fingerprint: 'fp-2', categories: [{ name: '赤' }, { name: '緑', color: '#30A46C' }] }),
    });
    assert.equal(newer.data.state, 'resumed');
    assert.deepEqual(
      all('SELECT name FROM categories WHERE project_id = ? ORDER BY id', projectId).map((r) => r.name),
      ['赤', '青', '緑']
    );
    assert.equal(count('projects'), projects);

    // A different file of a source without ids is refused; `as_new` imports it as another project.
    const other = header({ source_project_key: 'board-9', has_ids: false });
    const first = await start(other);
    const refused = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: admin,
      body: { ...other, fingerprint: 'fp-9' },
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.data.error.code, 'IMPORT_EXISTS');
    assert.deepEqual([refused.data.import_id, refused.data.project_key], [first, 'BOARD_2']);
    const anew = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: admin,
      body: { ...other, fingerprint: 'fp-9', as_new: true },
    });
    assert.equal(anew.status, 201);
    assert.equal(anew.data.project.project_key, 'BOARD_3');
    assert.deepEqual(
      all("SELECT source_project_key FROM import_sources WHERE source_project_key LIKE 'board-9%' ORDER BY id").map(
        (r) => r.source_project_key
      ),
      ['board-9', 'board-9#2']
    );

    // After finishing, a source with ids takes a later export as an addition; one without ids refuses it.
    await app.request(`/api/migration/imports/${id}/finish`, { method: 'POST', headers: admin, body: {} });
    const incremental = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: admin,
      body: header({ fingerprint: 'fp-3' }),
    });
    assert.deepEqual([incremental.status, incremental.data.state], [200, 'incremental']);
    await app.request(`/api/migration/imports/${first}/finish`, { method: 'POST', headers: admin, body: {} });
    const done = await app.request('/api/migration/imports', { method: 'POST', headers: admin, body: other });
    assert.equal(done.status, 409);
  });
});

describe('import API: a later piece of an issue', () => {
  it('adds the comments of a piece that carries only the keys of an issue it has', async () => {
    const { all, start, sendIssues } = await workspace();
    const id = await start({ users: [] });
    assert.equal((await sendIssues(id, [issue(1, { comments: [] })])).status, 200);
    const later = await sendIssues(id, [{ source_key: 't-1', key_id: 1, comments: [{ source_key: 'c-1-9', content: '続き' }] }]);
    assert.deepEqual(later.data.inserted, { issues: 0, comments: 1, checklists: 0, items: 0 });
    assert.deepEqual(
      all("SELECT i.summary, c.content FROM issues i JOIN issue_comments c ON c.issue_id = i.id WHERE i.issue_key = 'BOARD-1'").map((r) => [
        r.summary,
        r.content,
      ]),
      [['タスク 1', '続き']]
    );
  });
});

describe('import API: writes against finishing, failures and limits', () => {
  it('lets finishing and a last request of issues end one way: counted, or refused', async () => {
    const { app, DB, admin, start, sendIssues, STORAGE, count } = await workspace();
    const id = await start({ has_ids: false, users: [] });
    const hold = holdNextWrite(DB, /INSERT INTO issues/);
    const late = sendIssues(id, [issue(1, { assignee_refs: [], watcher_refs: [] })]);
    await hold.parked;
    const finished = await app.request(`/api/migration/imports/${id}/finish`, { method: 'POST', headers: admin, body: {} });
    assert.equal(finished.status, 200);
    hold.release();
    const refused = await late;
    assert.deepEqual([refused.status, refused.data.error?.code], [409, 'IMPORT_FINISHED']);
    const status = await app.request(`/api/migration/imports/${id}`, { headers: admin });
    assert.deepEqual(status.data.counts, finished.data.summary);
    assert.deepEqual(status.data.import.summary, status.data.counts);

    // An attachment racing the finish of another import is refused the same way, and its file is not kept.
    const other = await start({ source_project_key: 'board-2', has_ids: false, users: [] });
    await sendIssues(other, [issue(1, { assignee_refs: [], watcher_refs: [] })]);
    const attachments = count('attachments');
    const holdFile = holdNextWrite(DB, /INSERT INTO attachments/);
    const file = app.request(`/api/migration/imports/${other}/attachments?source_key=a-1&issue=t-1&filename=a.txt`, {
      method: 'PUT',
      headers: admin,
      raw: 'hello',
    });
    await holdFile.parked;
    assert.equal((await app.request(`/api/migration/imports/${other}/finish`, { method: 'POST', headers: admin, body: {} })).status, 200);
    holdFile.release();
    const refusedFile = await file;
    assert.deepEqual([refusedFile.status, refusedFile.data.error?.code], [409, 'IMPORT_FINISHED']);
    assert.equal(count('attachments'), attachments);
    assert.equal(STORAGE.objects.size, 0);
  });

  it('takes the same number again when a request with a renumbered issue fails and is sent again', async () => {
    const { app, admin, sqlite, all, start, sendIssues } = await workspace();
    const id = await start({ users: [] });
    await app.request('/api/projects/BOARD/issues', { method: 'POST', headers: admin, body: { summary: '先にある課題' } });
    const seq = () => all("SELECT issue_seq FROM projects WHERE project_key = 'BOARD'")[0].issue_seq;
    const before = seq();
    sqlite.exec(
      "CREATE TRIGGER fail_comment_ref BEFORE INSERT ON import_refs WHEN NEW.kind = 'comment' BEGIN SELECT RAISE(ABORT, 'injected'); END"
    );
    const failed = await sendIssues(id, [issue(1, { assignee_refs: [], watcher_refs: [] })]);
    assert.ok(failed.status >= 400);
    assert.equal(seq(), before);
    sqlite.exec('DROP TRIGGER fail_comment_ref');
    const sent = await sendIssues(id, [issue(1, { assignee_refs: [], watcher_refs: [] })]);
    assert.deepEqual(sent.data.renumbered, [{ source_key: 't-1', key_id: 1, issue_key: 'BOARD-2' }]);
  });

  it('keeps the comments it wrote when reading the issue back for search fails', async () => {
    const { DB, all, start, sendIssues } = await workspace();
    const id = await start({ users: [] });
    const long = 'あ'.repeat(9_000);
    const history = Array.from({ length: 12 }, (_, n) => ({ source_key: `c-1-${n}`, content: `${n}${long}`, author_ref: 'u-a' }));
    assert.equal((await sendIssues(id, [issue(1, { comments: history.slice(0, 6) })])).status, 200);
    assert.equal((await sendIssues(id, [issue(1, { comments: history.slice(0, 11) })])).status, 200);

    failNextQuery(DB, /^\s*SELECT issue_id, content/);
    const res = await sendIssues(id, [issue(1, { comments: history })]);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.inserted.comments, 1);
    assert.equal(all("SELECT COUNT(*) AS n FROM issue_comments WHERE content LIKE '11%'")[0].n, 1);
  });

  it('tells long source keys apart, and refuses keys and numbers it cannot keep', async () => {
    const { all, start, sendIssues } = await workspace();
    const id = await start({ users: [] });
    const stem = `list:未着手/task:${'長いタスク名'.repeat(60)}`;
    const plain = (sk: string, keyId: number, comments: Row[] = []) =>
      issue(keyId, { source_key: sk, assignee_refs: [], watcher_refs: [], checklists: [], comments });
    const comment = { source_key: `${stem}/comment:1`, content: '長いキーのコメント', author_ref: 'u-a' };
    assert.equal((await sendIssues(id, [plain(`${stem}-1`, 1, [comment])])).data.inserted.issues, 1);
    const second = await sendIssues(id, [plain(`${stem}-2`, 2)]);
    assert.deepEqual([second.data.inserted.issues, second.data.skipped.issues], [1, 0]);
    const again = await sendIssues(id, [plain(`${stem}-1`, 1, [comment])]);
    assert.deepEqual([again.data.inserted.comments, again.data.skipped.comments], [0, 1]);

    const tooLong = await sendIssues(id, [plain('k'.repeat(2_001), 3)]);
    assert.deepEqual([tooLong.status, tooLong.data.error?.code], [400, 'VALIDATION_ERROR']);
    for (const keyId of [1e20, 2 ** 53, 1_000_000_000]) {
      const res = await sendIssues(id, [plain(`t-big-${keyId}`, keyId)]);
      assert.deepEqual([res.status, res.data.error?.code], [400, 'VALIDATION_ERROR'], String(keyId));
    }
    assert.equal((await sendIssues(id, [plain('t-max', 999_999_999)])).status, 200);
    assert.equal(all("SELECT issue_seq FROM projects WHERE project_key = 'BOARD'")[0].issue_seq, 999_999_999);
  });
});

describe('import API: large attachments that come short or that R2 no longer holds', () => {
  const startBody = { source_key: 'big-1', issue: 't-1', filename: 'video.mp4', content_type: 'video/mp4', size: PART_SIZE + 1 };
  const base = (id: number) => `/api/migration/imports/${id}/attachments/multipart`;

  it('takes a part only at its size, and a file only as long as it said', async () => {
    const { app, admin, all, STORAGE, start, sendIssues } = await workspace();
    const id = await start();
    await sendIssues(id, [issue(1)]);
    const started = await app.request(base(id), { method: 'POST', headers: admin, body: startBody });
    const uploadId = started.data.upload_id as number;
    const put = (n: number, bytes: number) =>
      app.request(`${base(id)}/${uploadId}/parts/${n}`, { method: 'PUT', headers: admin, raw: new Uint8Array(bytes).fill(n) });

    const short = await put(1, 5 * 1024 * 1024);
    assert.deepEqual([short.status, short.data.error?.code], [400, 'VALIDATION_ERROR']);
    assert.deepEqual([(await put(2, 2)).status, (await put(2, 1)).status], [400, 200]);
    const early = await app.request(`${base(id)}/${uploadId}/complete`, { method: 'POST', headers: admin });
    assert.deepEqual([early.status, early.data.error?.code], [400, 'IMPORT_PARTS_MISSING']);

    // R2 joins fewer bytes than the parts said: nothing is recorded, and the next start begins a new upload.
    assert.equal((await put(1, PART_SIZE)).status, 200);
    for (const upload of STORAGE.uploads.values()) upload.parts.set(1, new Uint8Array(10));
    const joined = await app.request(`${base(id)}/${uploadId}/complete`, { method: 'POST', headers: admin });
    assert.deepEqual([joined.status, joined.data.error?.code], [400, 'IMPORT_UPLOAD_SIZE_MISMATCH']);
    assert.deepEqual(
      [all('SELECT * FROM attachments').length, all('SELECT * FROM import_uploads').length, STORAGE.objects.size],
      [0, 0, 0]
    );
    const again = await app.request(base(id), { method: 'POST', headers: admin, body: startBody });
    assert.deepEqual([again.status, again.data.uploaded_parts], [200, []]);
    assert.notEqual(again.data.upload_id, uploadId);
  });

  it('starts a large attachment over when R2 no longer holds its upload, and keeps it on any other failure', async () => {
    const { app, admin, all, STORAGE, start, sendIssues } = await workspace();
    const id = await start();
    await sendIssues(id, [issue(1)]);
    const begin = () => app.request(base(id), { method: 'POST', headers: admin, body: startBody });
    const put = (uploadId: number, n: number, bytes: number) =>
      app.request(`${base(id)}/${uploadId}/parts/${n}`, { method: 'PUT', headers: admin, raw: new Uint8Array(bytes).fill(n) });
    const complete = (uploadId: number) => app.request(`${base(id)}/${uploadId}/complete`, { method: 'POST', headers: admin });

    // A part sent to an upload R2 has dropped.
    const first = (await begin()).data.upload_id as number;
    assert.equal((await put(first, 1, PART_SIZE)).status, 200);
    STORAGE.uploads.clear();
    const lost = await put(first, 2, 1);
    assert.deepEqual([lost.status, lost.data.error?.code], [404, 'IMPORT_UPLOAD_NOT_FOUND']);
    assert.equal(all('SELECT * FROM import_uploads').length, 0);

    // Completing an upload R2 has dropped, with every part sent.
    const second = await begin();
    assert.deepEqual(second.data.uploaded_parts, []);
    const secondId = second.data.upload_id as number;
    assert.deepEqual([(await put(secondId, 1, PART_SIZE)).status, (await put(secondId, 2, 1)).status], [200, 200]);
    STORAGE.uploads.clear();
    const gone = await complete(secondId);
    assert.deepEqual([gone.status, gone.data.error?.code], [404, 'IMPORT_UPLOAD_NOT_FOUND']);

    // Another failure of R2 keeps the upload, so sending again carries on with it.
    const third = (await begin()).data.upload_id as number;
    const resume = STORAGE.resumeMultipartUpload.bind(STORAGE);
    STORAGE.resumeMultipartUpload = (key: string, uploadId: string) => ({
      ...resume(key, uploadId),
      uploadPart: () => Promise.reject(new Error('uploadPart: We encountered an internal error. Please try again. (10001)')),
    });
    assert.equal((await put(third, 1, PART_SIZE)).status, 500);
    STORAGE.resumeMultipartUpload = resume;
    assert.equal(all('SELECT * FROM import_uploads').length, 1);
    assert.deepEqual([(await put(third, 1, PART_SIZE)).status, (await put(third, 2, 1)).status], [200, 200]);
    assert.equal((await complete(third)).status, 201);

    // R2 completed an upload, but the answer was lost before the file was recorded: completing again records that file.
    const big2 = { ...startBody, source_key: 'big-2' };
    const fourth = (await app.request(base(id), { method: 'POST', headers: admin, body: big2 })).data.upload_id as number;
    assert.deepEqual([(await put(fourth, 1, PART_SIZE)).status, (await put(fourth, 2, 1)).status], [200, 200]);
    const [row] = all('SELECT r2_key, upload_id, parts_json FROM import_uploads WHERE id = ?', fourth);
    await STORAGE.resumeMultipartUpload(String(row.r2_key), String(row.upload_id)).complete(JSON.parse(String(row.parts_json)));
    const recorded = await complete(fourth);
    assert.deepEqual([recorded.status, recorded.data.attachment?.size_bytes], [201, PART_SIZE + 1]);
    assert.equal(all('SELECT * FROM import_uploads').length, 0);
  });

  it('forgets an unfinished upload only once R2 has aborted it, on finishing and on deleting the project', async () => {
    const { app, admin, all, STORAGE, start, sendIssues } = await workspace();
    const id = await start();
    await sendIssues(id, [issue(1)]);
    await app.request(base(id), { method: 'POST', headers: admin, body: startBody });
    const resume = STORAGE.resumeMultipartUpload.bind(STORAGE);
    STORAGE.resumeMultipartUpload = (key: string, uploadId: string) => ({
      ...resume(key, uploadId),
      abort: () => Promise.reject(new Error('abortMultipartUpload: We encountered an internal error. Please try again. (10001)')),
    });
    const finish = () => app.request(`/api/migration/imports/${id}/finish`, { method: 'POST', headers: admin, body: {} });
    assert.equal((await finish()).status, 200);
    assert.deepEqual([all('SELECT * FROM import_uploads').length, STORAGE.uploads.size], [1, 1]);
    STORAGE.resumeMultipartUpload = resume;
    assert.equal((await finish()).status, 200);
    assert.deepEqual([all('SELECT * FROM import_uploads').length, STORAGE.uploads.size], [0, 0]);

    const other = await start({ source_project_key: 'board-2' });
    await sendIssues(other, [issue(1)]);
    await app.request(base(other), { method: 'POST', headers: admin, body: startBody });
    assert.equal(STORAGE.uploads.size, 1);
    const [project] = all('SELECT p.project_key FROM import_sources s JOIN projects p ON p.id = s.project_id WHERE s.id = ?', other);
    assert.equal((await app.request(`/api/projects/${String(project.project_key)}`, { method: 'DELETE', headers: admin })).status, 200);
    assert.equal(STORAGE.uploads.size, 0);
  });
});

describe('import API: a header it cannot use', () => {
  it('refuses broken lists before it invites anyone or makes a project', async () => {
    const { app, admin, count } = await workspace();
    const before = ['users', 'projects', 'import_sources'].map(count);
    const invitee = { ref: 'u-n', name: '新しい人', email: 'person-new@example.com', role: 'member' };
    for (const broken of [{ statuses: [null] }, { issueTypes: [{ color: '#1C7ED6' }] }, { categories: 'x' }, { milestones: [3] }]) {
      const res = await app.request('/api/migration/imports', {
        method: 'POST',
        headers: admin,
        body: header({ users: [invitee], ...broken }),
      });
      assert.deepEqual([res.status, res.data.error?.code], [400, 'VALIDATION_ERROR'], JSON.stringify(broken));
    }
    assert.deepEqual(['users', 'projects', 'import_sources'].map(count), before);
  });
});

describe('import API: resuming the same import twice at once', () => {
  it('keeps the users both requests link and adds a new list once', async () => {
    const { app, DB, admin, all, userId, start } = await workspace();
    const id = await start({ users: [] });
    const resume = (user: Row) =>
      app.request('/api/migration/imports', {
        method: 'POST',
        headers: admin,
        body: header({ users: [user], categories: [{ name: '赤' }, { name: '青' }, { name: '緑' }] }),
      });
    const hold = holdNextWrite(DB, /UPDATE import_sources SET/);
    const first = resume({ ref: 'u-s', name: '佐藤', email: 'sato@tasklog.example', role: 'member' });
    await hold.parked;
    const second = await resume({ ref: 'u-t', name: '田中', email: 'tanaka@tasklog.example', role: 'member' });
    hold.release();
    assert.deepEqual([second.status, (await first).status], [200, 200]);

    const [record] = all('SELECT user_links_json, project_id FROM import_sources WHERE id = ?', id);
    assert.deepEqual(JSON.parse(String(record.user_links_json)), { 'u-s': userId('sato'), 'u-t': userId('tanaka') });
    assert.deepEqual(all("SELECT COUNT(*) AS n FROM categories WHERE project_id = ? AND name = '緑'", record.project_id as number)[0].n, 1);
  });
});

describe('import API: importing again as a new project', () => {
  it('picks up the as_new import a lost answer or a stopped run left, and makes a new one only after it', async () => {
    const { app, admin, count, start } = await workspace();
    const board = header({ has_ids: false, users: [] });
    await start(board);
    const asNew = () => app.request('/api/migration/imports', { method: 'POST', headers: admin, body: { ...board, as_new: true } });
    const first = await asNew();
    assert.deepEqual([first.status, first.data.state, first.data.project.project_key], [201, 'created', 'BOARD_2']);
    const projects = count('projects');

    // The same request again, as a client sends it when the answer was lost.
    const again = await asNew();
    assert.deepEqual([again.status, again.data.state, again.data.import_id], [200, 'resumed', first.data.import_id]);
    assert.equal(count('projects'), projects);

    // A finished copy stays as it is: the next as_new makes another.
    await app.request(`/api/migration/imports/${first.data.import_id}/finish`, { method: 'POST', headers: admin, body: {} });
    const second = await asNew();
    assert.deepEqual([second.status, second.data.state, second.data.project.project_key], [201, 'created', 'BOARD_3']);
    // So does a copy of another file of a source without ids.
    const other = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: admin,
      body: { ...board, fingerprint: 'fp-other', as_new: true },
    });
    assert.deepEqual([other.status, other.data.project.project_key], [201, 'BOARD_4']);
  });

  it('numbers copies of a board with a long Japanese name, past the 50-byte LIKE limit of D1', async () => {
    const { app, admin, all, start } = await workspace();
    const sourceKey = '新しいウェブサイトの企画と制作のためのボード';
    await start({ source_project_key: sourceKey, users: [] });
    const anew = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: admin,
      body: header({ source_project_key: sourceKey, users: [], fingerprint: 'fp-2', as_new: true }),
    });
    assert.equal(anew.status, 201, JSON.stringify(anew.data));
    assert.deepEqual(
      all('SELECT source_project_key FROM import_sources ORDER BY id').map((r) => r.source_project_key),
      [sourceKey, `${sourceKey}#2`]
    );
  });
});

describe('import API: issues', () => {
  it('writes issues with what hangs off them once, however often a request is sent', async () => {
    const { all, count, queries, start, sendIssues } = await workspace();
    const id = await start();
    const res = await sendIssues(id, [issue(1), issue(2), issue(3, { comments: [] })]);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(res.data.inserted, { issues: 3, comments: 2, checklists: 3, items: 6 });
    assert.deepEqual(res.data.skipped, { issues: 0, comments: 0 });
    assert.deepEqual(res.data.renumbered, []);

    const personA = (all("SELECT id FROM users WHERE email = 'person-a@example.com'")[0] as { id: number }).id;
    const personB = (all("SELECT id FROM users WHERE email = 'person-b@example.com'")[0] as { id: number }).id;
    const [first] = all("SELECT * FROM issues WHERE issue_key = 'BOARD-1'");
    assert.equal(first.created_by, personA);
    assert.equal(first.assignee_id, personA);
    assert.equal(first.updated_at, '2026-01-03 03:04:05');
    assert.deepEqual(
      all('SELECT user_id FROM issue_assignees WHERE issue_id = ? ORDER BY user_id', first.id as number).map((r) => r.user_id),
      [personA, personB].sort((a, b) => a - b)
    );
    assert.equal(all('SELECT * FROM issue_categories WHERE issue_id = ?', first.id as number).length, 2);
    assert.deepEqual(
      all('SELECT user_id FROM issue_watchers WHERE issue_id = ?', first.id as number).map((r) => r.user_id),
      [personB]
    );
    assert.deepEqual(
      all(
        `SELECT it.content, it.checked, it.assignee_id, it.due_date FROM issue_checklist_items it
           JOIN issue_checklists cl ON cl.id = it.checklist_id WHERE cl.issue_id = ? ORDER BY it.position`,
        first.id as number
      ).map((r) => [r.content, r.checked, r.assignee_id, r.due_date]),
      [
        ['項目 1', 1, personA, '2026-01-05'],
        ['項目 2', 0, null, ''],
      ]
    );
    assert.deepEqual(
      all('SELECT content, created_by, created_at FROM issue_comments WHERE issue_id = ?', first.id as number).map((r) => [
        r.content,
        r.created_by,
        r.created_at,
      ]),
      [['コメント 1', personB, '2026-01-02 04:00:00']]
    );
    assert.equal(all("SELECT * FROM search_index_meta WHERE entity_type = 'issue' AND entity_key = 'BOARD-1'").length, 1);

    // The same request again adds nothing.
    const tables = [
      'issues',
      'issue_comments',
      'issue_assignees',
      'issue_categories',
      'issue_watchers',
      'issue_checklists',
      'issue_checklist_items',
      'import_refs',
    ];
    const before = tables.map(count);
    const again = await sendIssues(id, [issue(1), issue(2), issue(3, { comments: [] })]);
    assert.deepEqual(again.data.inserted, { issues: 0, comments: 0, checklists: 0, items: 0 });
    assert.deepEqual(again.data.skipped, { issues: 3, comments: 2 });
    assert.deepEqual(tables.map(count), before);

    // An imported issue gains only the comments not imported yet; one without a key of its own is not added to it.
    const more = await sendIssues(id, [
      issue(1, {
        summary: '変わった件名',
        comments: [
          { source_key: 'c-1-1', content: 'コメント 1' },
          { source_key: 'c-1-2', content: '続きのコメント', author_ref: 'u-a' },
          { content: 'キーの無いコメント' },
        ],
      }),
    ]);
    assert.deepEqual(more.data.inserted, { issues: 0, comments: 1, checklists: 0, items: 0 });
    assert.deepEqual(more.data.skipped, { issues: 1, comments: 2 });
    assert.deepEqual(
      all('SELECT content FROM issue_comments WHERE issue_id = ? ORDER BY id', first.id as number).map((r) => r.content),
      ['コメント 1', '続きのコメント']
    );
    assert.equal(all("SELECT summary FROM issues WHERE issue_key = 'BOARD-1'")[0].summary, 'タスク 1');

    // A full request stays far under the 50 D1 calls of a Workers Free request: 2 for the API key, 1 for the import,
    // 1 batch of reads, 1 batch of writes, 1 batch reading them back for search, and 2 for each 10 issues of the index.
    const from = queries();
    const full = await sendIssues(
      id,
      Array.from({ length: 50 }, (_, n) =>
        issue(n + 10, { comments: [0, 1, 2, 3].map((c) => ({ source_key: `c-${n + 10}-${c}`, content: `c ${c}` })) })
      )
    );
    assert.equal(full.status, 200, JSON.stringify(full.data));
    assert.equal(full.data.inserted.comments, 200);
    assert.ok(queries() - from <= 16, `${queries() - from} D1 calls`);
  });

  it('writes the times of issues and checklist items, and leaves out a time it cannot use', async () => {
    const { all, start, sendIssues } = await workspace();
    const id = await start();
    const timed = issue(1, {
      start_date: '2026-01-01',
      start_time: '09:30',
      due_date: '2026-01-05',
      due_time: '18:00',
      checklists: [
        {
          title: '準備',
          items: [
            { content: '時刻つき', checked: 0, start_date: '2026-01-02', start_time: '10:00', due_date: '2026-01-03', due_time: '17:00' },
            { content: '形違いと日付なし', checked: 0, start_time: '10:00', due_date: '2026-01-03', due_time: '9:30' },
          ],
        },
      ],
    });
    const res = await sendIssues(id, [timed, issue(2, { due_time: '18:00' })]);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(
      all("SELECT issue_key, start_time, due_time FROM issues WHERE issue_key IN ('BOARD-1', 'BOARD-2') ORDER BY key_id").map((r) => [
        r.issue_key,
        r.start_time,
        r.due_time,
      ]),
      [
        ['BOARD-1', '09:30', '18:00'],
        ['BOARD-2', '', ''],
      ]
    );
    assert.deepEqual(
      all(
        `SELECT it.content, it.start_time, it.due_time FROM issue_checklist_items it JOIN issue_checklists cl ON cl.id = it.checklist_id
           JOIN issues i ON i.id = cl.issue_id WHERE i.issue_key = 'BOARD-1' ORDER BY it.position`
      ).map((r) => [r.content, r.start_time, r.due_time]),
      [
        ['時刻つき', '10:00', '17:00'],
        ['形違いと日付なし', '', ''],
      ]
    );
  });

  it('imports an issue whose number is taken under the next free one, and only once', async () => {
    const { app, admin, all, start, sendIssues } = await workspace();
    const id = await start();
    const made = await app.request('/api/projects/BOARD/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: 'Tasklog で作った課題' },
    });
    assert.equal(made.data.issue.issue_key, 'BOARD-1');

    const res = await sendIssues(id, [issue(1), issue(2)]);
    assert.deepEqual(res.data.renumbered, [{ source_key: 't-1', key_id: 1, issue_key: 'BOARD-3' }]);
    assert.equal(res.data.warnings.length, 1);
    assert.match(res.data.warnings[0], /#1 .*BOARD-3/);
    assert.deepEqual(
      all(
        'SELECT issue_key, summary FROM issues WHERE project_id = (SELECT id FROM projects WHERE project_key = ?) ORDER BY key_id',
        'BOARD'
      ).map((r) => [r.issue_key, r.summary]),
      [
        ['BOARD-1', 'Tasklog で作った課題'],
        ['BOARD-2', 'タスク 2'],
        ['BOARD-3', 'タスク 1'],
      ]
    );
    const again = await sendIssues(id, [issue(1), issue(2)]);
    assert.deepEqual([again.data.inserted.issues, again.data.renumbered], [0, []]);
    const next = await app.request('/api/projects/BOARD/issues', { method: 'POST', headers: admin, body: { summary: '次の課題' } });
    assert.equal(next.data.issue.issue_key, 'BOARD-4');
  });

  it('records only the importer as the author when a member imports, and never links an unlinked author by name', async () => {
    const { as, all, userId, start, sendIssues } = await workspace();
    const sato = as('sato');
    const id = await start(
      {
        users: [
          { ref: 'u-t', name: '田中', email: 'tanaka@tasklog.example', role: 'member' },
          { ref: 'u-n', name: '新しい人', email: 'person-c@example.com', role: 'member' },
        ],
      },
      sato
    );
    assert.equal(all("SELECT * FROM users WHERE email = 'person-c@example.com'").length, 0);
    await sendIssues(
      id,
      [
        issue(1, {
          created_by_ref: 'u-t',
          assignee_refs: ['u-t', 'u-n'],
          comments: [{ source_key: 'c-1', content: '田中さんのコメント', author_ref: 'u-t' }],
        }),
      ],
      sato
    );
    const [row] = all("SELECT * FROM issues WHERE issue_key = 'BOARD-1'");
    assert.deepEqual([row.created_by, row.assignee_id], [userId('sato'), userId('tanaka')]);
    assert.equal(all('SELECT created_by FROM issue_comments WHERE issue_id = ?', row.id as number)[0].created_by, userId('sato'));

    // An admin's import: an author the importer chose not to link stays unlinked even when the name matches someone.
    const { admin, all: allAdmin, userId: idOf, start: startAdmin, sendIssues: sendAdmin } = await workspace();
    const other = await startAdmin(
      { user_links: { 'u-a': null }, users: [{ ref: 'u-a', name: '佐藤 美咲', email: 'sato@tasklog.example' }] },
      admin
    );
    await sendAdmin(other, [issue(1, { comments: [{ source_key: 'c-1', content: '本文', author_ref: 'u-a', author: '佐藤 美咲' }] })]);
    assert.equal(allAdmin("SELECT created_by FROM issue_comments WHERE content = '本文'")[0].created_by, idOf('admin'));
  });

  it('refuses requests over the limits and issues without their keys', async () => {
    const { start, sendIssues, app, admin } = await workspace();
    const id = await start();
    const tooMany = await sendIssues(
      id,
      Array.from({ length: 51 }, (_, n) => issue(n + 1))
    );
    assert.deepEqual([tooMany.status, tooMany.data.error.code], [413, 'IMPORT_CHUNK_TOO_LARGE']);
    const tooBig = await sendIssues(id, [issue(1, { description: 'あ'.repeat(300_001) })]);
    assert.deepEqual([tooBig.status, tooBig.data.error.code], [413, 'IMPORT_CHUNK_TOO_LARGE']);
    const noKey = await sendIssues(id, [issue(1, { key_id: undefined })]);
    assert.equal(noKey.status, 400);
    const twice = await sendIssues(id, [issue(1), issue(1)]);
    assert.equal(twice.status, 400);
    const refs = await app.request(`/api/migration/imports/${id}/refs?kind=other`, { headers: admin });
    assert.equal(refs.status, 400);
  });

  it('maps comment refs across more than ten comments, keyless comments and concurrent user comments', async () => {
    const { app, admin, sqlite, all, userId, start, sendIssues } = await workspace();
    const id = await start();
    const initialComments = Array.from({ length: 15 }, (_, idx) =>
      idx === 3 || idx === 11
        ? { content: `キーなし ${idx}` }
        : { source_key: `c-1-${String(idx).padStart(2, '0')}`, content: `本文 ${idx}` }
    );
    const firstRes = await sendIssues(id, [issue(1, { comments: initialComments })]);
    assert.equal(firstRes.status, 200, JSON.stringify(firstRes.data));
    assert.equal(firstRes.data.inserted.comments, 15);

    const mapped = () =>
      all(
        `SELECT r.source_key, c.content
           FROM import_refs r
           JOIN issue_comments c ON c.id = r.target_id
          WHERE r.kind = 'comment'
          ORDER BY r.source_key`
      ).map((r) => [r.source_key, r.content]);

    assert.deepEqual(
      mapped(),
      initialComments.flatMap((cm, idx) => ('source_key' in cm ? [[cm.source_key, `本文 ${idx}`]] : []))
    );

    const issueId = (all("SELECT id FROM issues WHERE issue_key = 'BOARD-1'")[0] as { id: number }).id;
    // A regular comment added outside the import must not shift refs for follow-up chunks.
    sqlite
      .prepare("INSERT INTO issue_comments (issue_id, content, created_by) VALUES (?, '通常コメント', ?)")
      .run(issueId, userId('admin'));

    const followUp = [
      { source_key: 'c-1-05', content: '本文 5' },
      { content: '追加のキーなし' },
      ...Array.from({ length: 12 }, (_, idx) => ({
        source_key: `c-1-${String(idx + 15).padStart(2, '0')}`,
        content: `続き ${idx + 15}`,
      })),
    ];
    const secondRes = await sendIssues(id, [issue(1, { comments: followUp })]);
    assert.equal(secondRes.status, 200, JSON.stringify(secondRes.data));
    assert.deepEqual(secondRes.data.inserted, { issues: 0, comments: 12, checklists: 0, items: 0 });
    assert.deepEqual(secondRes.data.skipped, { issues: 1, comments: 2 });

    assert.deepEqual(mapped(), [
      ...initialComments.flatMap((cm, idx) => ('source_key' in cm ? [[cm.source_key, `本文 ${idx}`]] : [])),
      ...Array.from({ length: 12 }, (_, idx) => [`c-1-${String(idx + 15).padStart(2, '0')}`, `続き ${idx + 15}`]),
    ]);

    const att = await app.request(
      `/api/migration/imports/${id}/attachments?source_key=a-12&issue=t-1&comment=c-1-25&filename=note.txt&content_type=text/plain`,
      { method: 'PUT', headers: admin, raw: 'ok' }
    );
    assert.equal(att.status, 201, JSON.stringify(att.data));
    assert.equal(att.data.comment_linked, true);
    const linked = all("SELECT content FROM issue_comments WHERE content LIKE '続き 25%'");
    assert.equal(linked.length, 1);
    assert.match(linked[0].content as string, /添付: \[note\.txt\]/);
  });

  it('keeps batched SQL statement counts low on full chunks and skips writes on duplicate retries', async () => {
    const { DB, queries, start, sendIssues } = await workspace();
    const id = await start();
    let batchStatements = 0;
    const origBatch = DB.batch.bind(DB);
    DB.batch = <T = unknown>(stmts: D1PreparedStatement[]) => {
      batchStatements += stmts.length;
      return origBatch<T>(stmts);
    };

    const chunk = Array.from({ length: 50 }, (_, n) =>
      issue(n + 1, { comments: [0, 1, 2, 3].map((c) => ({ source_key: `c-${n + 1}-${c}`, content: `c ${c}` })) })
    );
    batchStatements = 0;
    const first = await sendIssues(id, chunk);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.inserted.comments, 200);
    assert.ok(batchStatements <= 60, `expected <= 60 batched statements, got ${batchStatements}`);

    // Retrying the exact same chunk stops after the read batch with no write batch or search indexing.
    const callsBefore = queries();
    batchStatements = 0;
    const retry = await sendIssues(id, chunk);
    assert.equal(retry.status, 200, JSON.stringify(retry.data));
    assert.deepEqual(retry.data.inserted, { issues: 0, comments: 0, checklists: 0, items: 0 });
    assert.equal(queries() - callsBefore, 4);
    assert.equal(batchStatements, 11);
  });
});

describe('import API: attachments, finish and access', () => {
  it('stores an attachment once and links it from its comment', async () => {
    const { app, admin, sqlite, all, STORAGE, start, sendIssues } = await workspace();
    const id = await start();
    await sendIssues(id, [issue(1), issue(2)]);
    const base = `/api/migration/imports/${id}/attachments`;
    const put = (query: string, raw: string | Uint8Array) => app.request(`${base}?${query}`, { method: 'PUT', headers: admin, raw });

    const res = await put(
      'source_key=a-1&issue=t-1&comment=c-1-1&filename=memo%5B1%5D.txt&content_type=text/plain&uploaded_at=2026-01-04%2005:06:07&owner_ref=u-b',
      '中身'
    );
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.comment_linked, true);
    const attachment = res.data.attachment as { id: number; size_bytes: number };
    assert.equal(attachment.size_bytes, new TextEncoder().encode('中身').byteLength);
    const [row] = all('SELECT * FROM attachments WHERE id = ?', attachment.id);
    assert.equal(row.created_at, '2026-01-04 05:06:07');
    assert.equal(new TextDecoder().decode(STORAGE.objects.get(row.r2_key as string)), '中身');
    assert.equal(
      all("SELECT content FROM issue_comments WHERE content LIKE 'コメント 1%'")[0].content,
      `コメント 1\n\n添付: [memo\\[1\\].txt](/api/attachments/${attachment.id}/download)`
    );

    const image = await put('source_key=a-2&issue=t-2&comment=c-2-1&filename=shot.png&content_type=image/png', new Uint8Array([1, 2, 3]));
    assert.equal(image.status, 201);
    assert.match(
      all("SELECT content FROM issue_comments WHERE content LIKE 'コメント 2%'")[0].content as string,
      /\n\n!\[shot\.png\]\(\/api\/attachments\/\d+\/download\)$/
    );

    // Sent again, it is skipped without storing the body.
    const objects = STORAGE.objects.size;
    const again = await put('source_key=a-1&issue=t-1&filename=memo.txt', '中身');
    assert.deepEqual([again.status, again.data], [200, { skipped: true }]);
    assert.equal(STORAGE.objects.size, objects);

    const missing = await put('source_key=a-3&issue=t-9&filename=x.txt', 'x');
    assert.deepEqual([missing.status, missing.data.error.code], [404, 'IMPORT_ISSUE_NOT_FOUND']);
    sqlite.prepare("DELETE FROM issues WHERE issue_key = 'BOARD-2'").run();
    const deleted = await put('source_key=a-4&issue=t-2&filename=x.txt', 'x');
    assert.deepEqual([deleted.status, deleted.data], [200, { skipped: true }]);
  });

  it('uploads a large attachment in parts and resumes a stopped upload', async () => {
    const { app, admin, all, STORAGE, start, sendIssues } = await workspace();
    const id = await start();
    await sendIssues(id, [issue(1)]);
    const base = `/api/migration/imports/${id}/attachments/multipart`;
    const startBody = {
      source_key: 'big-1',
      issue: 't-1',
      comment: 'c-1-1',
      filename: 'video.mp4',
      content_type: 'video/mp4',
      size: PART_SIZE + 10,
    };
    const started = await app.request(base, { method: 'POST', headers: admin, body: startBody });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    assert.deepEqual([started.data.part_size, started.data.uploaded_parts], [PART_SIZE, []]);
    const uploadId = started.data.upload_id as number;

    const part1 = await app.request(`${base}/${uploadId}/parts/1`, {
      method: 'PUT',
      headers: admin,
      raw: new Uint8Array(PART_SIZE).fill(7),
    });
    assert.equal(part1.status, 200, JSON.stringify(part1.data));
    const resumed = await app.request(base, { method: 'POST', headers: admin, body: startBody });
    assert.deepEqual([resumed.data.upload_id, resumed.data.uploaded_parts], [uploadId, [1]]);
    const early = await app.request(`${base}/${uploadId}/complete`, { method: 'POST', headers: admin });
    assert.deepEqual([early.status, early.data.error.code], [400, 'IMPORT_PARTS_MISSING']);

    await app.request(`${base}/${uploadId}/parts/2`, { method: 'PUT', headers: admin, raw: new Uint8Array(10).fill(8) });
    const done = await app.request(`${base}/${uploadId}/complete`, { method: 'POST', headers: admin });
    assert.equal(done.status, 201, JSON.stringify(done.data));
    assert.deepEqual(
      [done.data.attachment.size_bytes, done.data.attachment.content_type, done.data.comment_linked],
      [PART_SIZE + 10, 'video/mp4', true]
    );
    const [row] = all('SELECT r2_key FROM attachments WHERE id = ?', done.data.attachment.id as number);
    assert.equal(STORAGE.objects.get(row.r2_key as string)?.byteLength, PART_SIZE + 10);
    assert.equal(all('SELECT * FROM import_uploads').length, 0);
    const afterwards = await app.request(base, { method: 'POST', headers: admin, body: startBody });
    assert.deepEqual(afterwards.data, { skipped: true });

    // Finishing drops an upload left unfinished.
    await app.request(base, { method: 'POST', headers: admin, body: { ...startBody, source_key: 'big-2' } });
    assert.equal(STORAGE.uploads.size, 1);
    await app.request(`/api/migration/imports/${id}/finish`, { method: 'POST', headers: admin, body: {} });
    assert.deepEqual([all('SELECT * FROM import_uploads').length, STORAGE.uploads.size], [0, 0]);
  });

  it('finishes with the numbers carried on and a Home page, and keeps other people out', async () => {
    const { app, admin, as, sqlite, all, start, sendIssues } = await workspace();
    const id = await start({ has_ids: false });
    await sendIssues(id, [issue(1), issue(7)]);

    const refs = await app.request(`/api/migration/imports/${id}/refs?kind=issue&limit=1`, { headers: admin });
    assert.deepEqual(
      refs.data.refs.map((r: Row) => r.source_key),
      ['t-1']
    );
    const rest = await app.request(`/api/migration/imports/${id}/refs?kind=issue&after=${refs.data.next}`, { headers: admin });
    assert.deepEqual([rest.data.refs.map((r: Row) => r.source_key), rest.data.next], [['t-7'], null]);

    const res = await app.request(`/api/migration/imports/${id}/finish`, {
      method: 'POST',
      headers: admin,
      body: { notes: ['添付ファイルの一部'] },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual([res.data.status, res.data.summary], ['done', { issues: 2, comments: 2, attachments: 0 }]);
    const [project] = all("SELECT id, issue_seq FROM projects WHERE project_key = 'BOARD'");
    assert.equal(project.issue_seq, 7);
    const home = all("SELECT content FROM wikis WHERE project_id = ? AND name = 'Home'", project.id as number)[0].content as string;
    assert.match(home, /Jooto から移行したプロジェクトです。/);
    assert.match(home, /- 課題: 2 件/);
    assert.match(home, /## 取り込まなかったもの\n\n- 添付ファイルの一部/);
    const twice = await app.request(`/api/migration/imports/${id}/finish`, { method: 'POST', headers: admin, body: {} });
    assert.equal(twice.status, 200);
    const status = await app.request(`/api/migration/imports/${id}`, { headers: admin });
    assert.deepEqual(
      [status.data.import.status, status.data.import.has_ids, status.data.counts],
      ['done', false, { issues: 2, comments: 2, attachments: 0 }]
    );

    // A finished import of a source without ids takes no more writes.
    const late = await sendIssues(id, [issue(8)]);
    assert.deepEqual([late.status, late.data.error.code], [409, 'IMPORT_FINISHED']);

    // Someone else's import is not found; a guest may not import at all.
    const stranger = await app.request(`/api/migration/imports/${id}`, { headers: as('suzuki') });
    assert.deepEqual([stranger.status, stranger.data.error.code], [404, 'IMPORT_NOT_FOUND']);
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role) VALUES ('guest1', 'guest@example.com', 'ゲスト', '', 'guest')"
      )
      .run();
    const guestId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'guest1'").get() as { id: number }).id;
    const guest = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: { 'X-API-Key': issueApiKey(sqlite, guestId) },
      body: header(),
    });
    assert.equal(guest.status, 403);
  });
});

describe('import API: who may use an import', () => {
  it('follows the starter out of the project, and asks a project admin for new members and lists', async () => {
    const { app, as, sqlite, all, userId, start, sendIssues } = await workspace();
    const sato = as('sato');
    const id = await start({ users: [] }, sato);
    const [project] = all("SELECT id FROM projects WHERE project_key = 'BOARD'");
    const projectId = project.id as number;
    const setRole = (role: string | null) => {
      sqlite.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(projectId, userId('sato'));
      if (role)
        sqlite.prepare('INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)').run(projectId, userId('sato'), role);
    };
    const resume = (overrides: Row = {}) =>
      app.request('/api/migration/imports', { method: 'POST', headers: sato, body: header({ users: [], ...overrides }) });
    const multipart = { source_key: 'a-1', issue: 't-1', filename: 'a.bin', size: PART_SIZE + 1 };

    setRole(null);
    const out = [
      await app.request(`/api/migration/imports/${id}`, { headers: sato }),
      await app.request(`/api/migration/imports/${id}/refs`, { headers: sato }),
      await sendIssues(id, [issue(1)], sato),
      await app.request(`/api/migration/imports/${id}/attachments/multipart`, { method: 'POST', headers: sato, body: multipart }),
      await app.request(`/api/migration/imports/${id}/finish`, { method: 'POST', headers: sato, body: {} }),
    ];
    assert.deepEqual(
      out.map((r) => [r.status, r.data.error?.code]),
      Array.from({ length: 5 }, () => [404, 'IMPORT_NOT_FOUND'])
    );
    const refused = await resume();
    assert.deepEqual(
      [refused.status, refused.data.error.code, 'import_id' in refused.data, 'project_key' in refused.data],
      [409, 'IMPORT_EXISTS', false, false]
    );
    assert.deepEqual(all('SELECT COUNT(*) AS n FROM issues WHERE project_id = ?', projectId)[0].n, 0);

    // Back as a member: the import carries on, but new members and lists need a project admin.
    setRole('member');
    assert.equal((await sendIssues(id, [issue(1, { assignee_refs: [], watcher_refs: [] })], sato)).status, 200);
    assert.equal((await resume()).status, 200);
    const tanaka = { ref: 'u-t', name: '田中', email: 'TANAKA@tasklog.example', role: 'member' };
    const members = () => all('SELECT user_id FROM project_members WHERE project_id = ? ORDER BY user_id', projectId).map((r) => r.user_id);
    const before = members();
    const withUser = await resume({ users: [tanaka] });
    assert.deepEqual([withUser.status, withUser.data.error.code], [403, 'FORBIDDEN']);
    const withStatus = await resume({ statuses: [{ name: '未着手' }, { name: '保留' }] });
    assert.deepEqual([withStatus.status, withStatus.data.error.code], [403, 'FORBIDDEN']);
    assert.deepEqual(members(), before);
    assert.deepEqual(all("SELECT COUNT(*) AS n FROM statuses WHERE project_id = ? AND name = '保留'", projectId)[0].n, 0);
    assert.equal(all('SELECT user_links_json FROM import_sources WHERE id = ?', id)[0].user_links_json, '{}');

    setRole('admin');
    const granted = await resume({ users: [tanaka] });
    assert.equal(granted.status, 200, JSON.stringify(granted.data));
    assert.ok(members().includes(userId('tanaka')));
  });

  it('shows nobody the key or id of an import they cannot open', async () => {
    const { app, admin, as, start } = await workspace();
    await start({ users: [] });
    const suzuki = as('suzuki');
    const plan = await app.request('/api/migration/imports/plan', {
      method: 'POST',
      headers: suzuki,
      body: { source: 'jooto', users: [], projects: [{ source_project_key: 'board-1', project_key: 'BOARD' }] },
    });
    assert.equal(plan.status, 200);
    assert.deepEqual(plan.data.projects, [
      { source_project_key: 'board-1', project_key: 'BOARD_2', existing: null, existing_hidden: true },
    ]);
    const own = await app.request('/api/migration/imports/plan', {
      method: 'POST',
      headers: admin,
      body: { source: 'jooto', users: [], projects: [{ source_project_key: 'board-1', project_key: 'BOARD' }] },
    });
    assert.equal(own.data.projects[0].existing.project_key, 'BOARD');
    assert.equal('existing_hidden' in own.data.projects[0], false);

    const refused = await app.request('/api/migration/imports', { method: 'POST', headers: suzuki, body: header({ users: [] }) });
    assert.deepEqual([refused.status, refused.data.error.code, Object.keys(refused.data)], [409, 'IMPORT_EXISTS', ['error']]);
    const anew = await app.request('/api/migration/imports', {
      method: 'POST',
      headers: suzuki,
      body: header({ users: [], as_new: true }),
    });
    assert.deepEqual([anew.status, anew.data.project.project_key], [201, 'BOARD_2']);
  });
});
