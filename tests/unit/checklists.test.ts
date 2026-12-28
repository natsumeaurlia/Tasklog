import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as checklistItemRoute from '../../routes/api/issues/[key]/checklist-items/[id].ts';
import * as checklistRoute from '../../routes/api/issues/[key]/checklists/[id]/index.ts';
import * as checklistItemsRoute from '../../routes/api/issues/[key]/checklists/[id]/items.ts';
import * as checklistsRoute from '../../routes/api/issues/[key]/checklists/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as exportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as searchRoute from '../../routes/api/search/issues.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: 'https://tasklog.example.net' } as unknown as Env,
    {
      '/api/projects/:key/issues': issuesRoute,
      '/api/projects/:key/export/json': exportRoute,
      '/api/migration/json/import': jsonImportRoute,
      '/api/search/issues': searchRoute,
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/checklists': checklistsRoute,
      '/api/issues/:key/checklists/:id': checklistRoute,
      '/api/issues/:key/checklists/:id/items': checklistItemsRoute,
      '/api/issues/:key/checklist-items/:id': checklistItemRoute,
    },
    { origin: 'https://tasklog.example.net' }
  );
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const userId = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const admin = as('admin');
  const req = (path: string, method = 'GET', body?: unknown, headers = admin) => app.request(path, { method, headers, body });
  const newIssue = async (summary: string, project = 'TASK') => {
    const res = await req(`/api/projects/${project}/issues`, 'POST', { summary });
    assert.equal(res.status, 201);
    return res.data.issue as { id: number; issue_key: string; updated_at: string };
  };
  return { DB, sqlite, req, as, admin, userId, newIssue };
}

describe('issue checklists', () => {
  it('keeps the dates and times of an overnight item when resizing it would reverse its times', async () => {
    const { req, newIssue } = await workspace();
    const base = `/api/issues/${(await newIssue('日程')).issue_key}`;
    const list = await req(`${base}/checklists`, 'POST', { title: '準備' });
    const items = `${base}/checklists/${list.data.checklist.id}/items`;
    const overnight = { content: '夜間', start_date: '2026-04-09', start_time: '18:00', due_date: '2026-04-10', due_time: '09:00' };
    const added = await req(items, 'POST', overnight);
    const item = `${base}/checklist-items/${added.data.item.id}`;
    assert.equal((await req(item, 'PATCH', { start_date: overnight.due_date })).status, 400);
    assert.equal((await req(item, 'PATCH', { due_date: overnight.start_date })).status, 400);
    assert.equal((await req(items, 'POST', { ...overnight, due_date: overnight.start_date })).status, 400);
    const saved = (await req(base)).data.checklists[0].items[0];
    assert.deepEqual([saved.start_date, saved.start_time, saved.due_date, saved.due_time], ['2026-04-09', '18:00', '2026-04-10', '09:00']);
    assert.equal((await req(item, 'PATCH', { start_date: overnight.due_date, start_time: '08:00' })).status, 200);
  });

  it('creates, updates, orders, isolates and cascades checklists and items', async () => {
    const { sqlite, req, userId, newIssue } = await workspace();
    const issue = await newIssue('チェックリストつき');
    const other = await newIssue('別の課題');
    const base = `/api/issues/${issue.issue_key}`;

    const first = await req(`${base}/checklists`, 'POST', { title: '準備' });
    const listId = first.data.checklist.id as number;
    const second = await req(`${base}/checklists`, 'POST', { title: '確認' });
    assert.deepEqual(
      second.data.checklists.map((l: { title: string; position: number }) => [l.title, l.position]),
      [
        ['準備', 0],
        ['確認', 1],
      ]
    );
    assert.equal((await req(`${base}/checklists/${listId}`, 'PATCH', { title: '準備（改）' })).data.checklist.title, '準備（改）');

    const sato = userId('sato');
    const itemA = await req(`${base}/checklists/${listId}/items`, 'POST', {
      content: '資料を集める',
      assignee_id: sato,
      due_date: '2026-12-20',
      due_time: '15:00',
    });
    assert.deepEqual(
      [itemA.status, itemA.data.item.assignee_id, itemA.data.item.due_date, itemA.data.item.due_time],
      [201, sato, '2026-12-20', '15:00']
    );
    const itemB = await req(`${base}/checklists/${listId}/items`, 'POST', { content: '共有' });
    const moved = await req(`${base}/checklist-items/${itemA.data.item.id}`, 'PATCH', { content: '資料確定', position: 3 });
    assert.deepEqual([moved.data.item.content, moved.data.item.position], ['資料確定', 3]);

    const otherBase = `/api/issues/${other.issue_key}`;
    assert.equal((await req(`${otherBase}/checklist-items/${itemA.data.item.id}`, 'PATCH', { checked: true })).status, 404);
    assert.equal((await req(`${otherBase}/checklists/${listId}`, 'DELETE')).status, 404);
    assert.equal((await req(`${base}/checklist-items/${itemB.data.item.id}`, 'DELETE')).status, 200);
    assert.equal((await req(base)).data.checklists[0].items.length, 1);

    assert.equal((await req(base, 'DELETE')).status, 200);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS c FROM issue_checklists').get() as { c: number }).c, 0);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS c FROM issue_checklist_items').get() as { c: number }).c, 0);
  });

  it('ticks an item without changing the issue updated_at, history or notifications', async () => {
    const { sqlite, req, newIssue } = await workspace();
    const issue = await newIssue('チェックの切り替え');
    const base = `/api/issues/${issue.issue_key}`;
    const list = await req(`${base}/checklists`, 'POST', { title: '手順' });
    const item = await req(`${base}/checklists/${list.data.checklist.id}/items`, 'POST', { content: '手順1' });
    // A tick that stamped the issue with the present second would pass unseen when the issue was made in that second.
    sqlite.prepare("UPDATE issues SET updated_at = '2026-01-01 00:00:00' WHERE id = ?").run(issue.id);
    const snap = () => ({
      updatedAt: (sqlite.prepare('SELECT updated_at FROM issues WHERE id = ?').get(issue.id) as { updated_at: string }).updated_at,
      comments: (sqlite.prepare('SELECT COUNT(*) AS c FROM issue_comments WHERE issue_id = ?').get(issue.id) as { c: number }).c,
      notifications: (sqlite.prepare('SELECT COUNT(*) AS c FROM notifications WHERE issue_id = ?').get(issue.id) as { c: number }).c,
    });
    const before = snap();
    const ticked = await req(`${base}/checklist-items/${item.data.item.id}`, 'PATCH', { checked: true });
    assert.deepEqual([ticked.status, ticked.data.item.checked], [200, 1]);
    assert.deepEqual(snap(), before);
    assert.equal((await req(base, 'PATCH', { summary: '件名を変更', expected_updated_at: before.updatedAt })).status, 200);
  });

  it('validates input, dates, times, assignees and concurrent date clearing', async () => {
    const { DB, sqlite, req, as, userId, newIssue } = await workspace();
    const issue = await newIssue('入力確認', 'WEB');
    const base = `/api/issues/${issue.issue_key}`;
    const [sato, suzuki] = [userId('sato'), userId('suzuki')];

    assert.equal((await req(`${base}/checklists`, 'POST', { title: '  ' })).status, 400);
    assert.equal((await req(`${base}/checklists`, 'POST', { title: 'x' }, as('suzuki'))).status, 404);
    const list = await req(`${base}/checklists`, 'POST', { title: '一覧' });
    const items = `${base}/checklists/${list.data.checklist.id}/items`;

    assert.equal((await req(items, 'POST', { content: '' })).status, 400);
    assert.equal((await req(items, 'POST', null)).status, 400);
    assert.equal((await req(items, 'POST', { content: 'x', assignee_id: suzuki })).status, 400);
    assert.equal((await req(items, 'POST', { content: 'x', assignee_id: [sato] })).status, 400);
    assert.equal((await req(items, 'POST', { content: 'x', checked: 'banana' })).status, 400);
    for (const due_date of ['12/20', '2026-02-30', '2026-13-01'])
      assert.equal((await req(items, 'POST', { content: 'x', due_date })).status, 400);
    const noDateTime = await req(items, 'POST', { content: 'x', due_date: '  ', due_time: '09:00' });
    assert.deepEqual([noDateTime.status, noDateTime.data.error.code], [400, 'TIME_WITHOUT_DATE']);

    const added = await req(items, 'POST', {
      content: '時間つき',
      assignee_id: sato,
      start_date: '2026-12-10',
      due_date: '2026-12-10',
      due_time: '10:00',
    });
    const itemUrl = `${base}/checklist-items/${added.data.item.id}`;
    assert.equal((await req(itemUrl, 'PATCH', null)).status, 200);

    const badTime = await req(itemUrl, 'PATCH', { due_time: '10:00:00' });
    assert.deepEqual([badTime.status, badTime.data.error.code], [400, 'INVALID_TIME']);
    assert.equal(
      (await req(`${base}/checklist-items/999999`, 'PATCH', { due_date: '2026-12-20', due_time: '18:00', assignee_id: suzuki })).status,
      404
    );
    const noStartDate = await req(itemUrl, 'PATCH', { start_date: ' ', start_time: '09:00', assignee_id: suzuki });
    assert.deepEqual([noStartDate.status, noStartDate.data.error.code], [400, 'TIME_WITHOUT_DATE']);

    const moved = await req(itemUrl, 'PATCH', { due_date: '2026-12-11' });
    assert.deepEqual([moved.data.item.due_date, moved.data.item.due_time], ['2026-12-11', '10:00']);
    const cleared = await req(itemUrl, 'PATCH', { due_date: ' ' });
    assert.deepEqual([cleared.data.item.due_date, cleared.data.item.due_time], ['', '']);

    sqlite
      .prepare('DELETE FROM project_members WHERE project_id = (SELECT project_id FROM issues WHERE id = ?) AND user_id = ?')
      .run(issue.id, sato);
    const kept = await req(itemUrl, 'PATCH', { content: '更新', assignee_id: sato });
    assert.deepEqual([kept.status, kept.data.item.assignee_id], [200, sato]);
    assert.equal((await req(itemUrl, 'PATCH', { assignee_id: suzuki })).status, 400);

    const origPrepare = DB.prepare.bind(DB);
    const origBatch = DB.batch.bind(DB);
    const updateStmts = new WeakSet<object>();
    let holdOnce = true;
    let parked!: () => void;
    let release!: () => void;
    const isParked = new Promise<void>((r) => (parked = r));
    const gate = new Promise<void>((r) => (release = r));
    DB.prepare = (sql: string) => {
      const stmt = origPrepare(sql);
      if (/UPDATE issue_checklist_items SET/.test(sql)) {
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args: unknown[]) => {
          const bound = origBind(...args);
          updateStmts.add(bound);
          return bound;
        };
      }
      return stmt;
    };
    DB.batch = async (stmts) => {
      if (holdOnce && stmts.some((s) => updateStmts.has(s))) {
        holdOnce = false;
        parked();
        await gate;
      }
      return origBatch(stmts);
    };
    const timeOnly = req(itemUrl, 'PATCH', { start_time: '09:00' });
    await isParked;
    await req(itemUrl, 'PATCH', { start_date: '' });
    release();
    const last = await timeOnly;
    assert.deepEqual([last.status, last.data.code, last.data.current.start_date, last.data.current.start_time], [409, 'CONFLICT', '', '']);

    // The start time can change while a resize is in flight. Both edits are valid alone.
    await req(itemUrl, 'PATCH', { start_date: '2026-12-10', start_time: '08:00', due_date: '2026-12-11', due_time: '10:00' });
    const resize = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    DB.batch = async (stmts) => {
      if (stmts.some((s) => updateStmts.has(s))) {
        resize.resolve();
        await resumed.promise;
      }
      return origBatch(stmts);
    };
    const shrinking = req(itemUrl, 'PATCH', { due_date: '2026-12-10' });
    await resize.promise;
    sqlite.prepare('UPDATE issue_checklist_items SET start_time=? WHERE id=?').run('18:00', added.data.item.id);
    resumed.resolve();
    const refused = await shrinking;
    assert.equal(refused.status, 409);
    assert.equal(refused.data.current.due_date, '2026-12-11');

    // If a former member is unassigned concurrently before the write lands, saving their id again fails with 400.
    holdOnce = true;
    const isParked2 = new Promise<void>((r) => (parked = r));
    const gate2 = new Promise<void>((r) => (release = r));
    DB.batch = async (stmts) => {
      if (holdOnce && stmts.some((s) => updateStmts.has(s))) {
        holdOnce = false;
        parked();
        await gate2;
      }
      return origBatch(stmts);
    };
    const staleReassign = req(itemUrl, 'PATCH', { content: '競合', assignee_id: sato });
    await isParked2;
    await req(itemUrl, 'PATCH', { assignee_id: null });
    release();
    assert.equal((await staleReassign).status, 400);
    DB.prepare = origPrepare;
    DB.batch = origBatch;
  });

  it('reports progress counts in list/search, omits from CSV, and round-trips in JSON export/import', async () => {
    const { req, userId, newIssue } = await workspace();
    const sato = userId('sato');
    const two = (await newIssue('項目の多い課題')).issue_key;
    const none = (await newIssue('項目の無い課題')).issue_key;
    const l1 = (await req(`/api/issues/${two}/checklists`, 'POST', { title: '準備' })).data.checklist.id;
    const l2 = (await req(`/api/issues/${two}/checklists`, 'POST', { title: '片付け' })).data.checklist.id;
    const addItem = (lid: number, body: Record<string, unknown>) => req(`/api/issues/${two}/checklists/${lid}/items`, 'POST', body);
    await addItem(l1, {
      content: 'A',
      checked: true,
      assignee_id: sato,
      start_date: '2026-12-01',
      start_time: '09:00',
      due_date: '2026-12-05',
      due_time: '17:30',
    });
    await addItem(l1, { content: 'B' });
    await addItem(l2, { content: 'C', checked: true });

    // Kept as rows: a join that listed an issue twice would hide behind its key in an object.
    const counts = (issues: { issue_key: string; checklist_total: number; checklist_done: number }[]) =>
      issues.filter((i) => [two, none].includes(i.issue_key)).map((i) => [i.issue_key, i.checklist_done, i.checklist_total]);
    const expected = [
      [none, 0, 0],
      [two, 2, 3],
    ];
    assert.deepEqual(counts((await req('/api/projects/TASK/issues?sort=created&order=desc')).data.issues), expected);
    assert.deepEqual(counts((await req('/api/search/issues?count=100&sort=created&order=desc')).data.issues), expected);
    const parent = (await newIssue('親課題')).issue_key;
    assert.equal(
      (await req(`/api/issues/${two}`, 'PATCH', { parent_issue_id: (await req(`/api/issues/${parent}`)).data.issue.id })).status,
      200
    );
    assert.deepEqual(counts((await req(`/api/issues/${parent}`)).data.children), [[two, 2, 3]]);
    for (const path of ['/api/projects/TASK/issues?format=csv', '/api/search/issues?format=csv']) {
      assert.equal(/チェックリスト|checklist/.test((await req(path)).data.slice(1).split('\r\n')[0]), false);
    }

    const exp = await req('/api/projects/TASK/export/json');
    const imp = await req('/api/migration/json/import', 'POST', exp.data);
    assert.equal(imp.status, 201);
    const copied = await req(`/api/issues/${imp.data.project.project_key}-${two.split('-')[1]}`);
    assert.equal(copied.data.checklists.length, 2);
    const it = copied.data.checklists[0].items[0];
    assert.deepEqual(
      [it.content, it.checked, it.assignee_id, it.start_date, it.start_time, it.due_date, it.due_time],
      ['A', 1, sato, '2026-12-01', '09:00', '2026-12-05', '17:30']
    );
  });

  it('preserves historical checklist assignees without granting access, scopes refs per bundle, and validates import', async () => {
    const { sqlite, req, as, userId, newIssue } = await workspace();
    const tanaka = userId('tanaka');
    const sato = userId('sato');
    const issue = await newIssue('退職者テスト', 'WEB');
    const list = await req(`/api/issues/${issue.issue_key}/checklists`, 'POST', { title: '引継ぎ' });
    await req(`/api/issues/${issue.issue_key}/checklists/${list.data.checklist.id}/items`, 'POST', {
      content: '担当分',
      assignee_id: tanaka,
    });
    sqlite
      .prepare('DELETE FROM project_members WHERE project_id = (SELECT project_id FROM issues WHERE id = ?) AND user_id = ?')
      .run(issue.id, tanaka);

    const exp = await req('/api/projects/WEB/export/json');
    const imp = await req('/api/migration/json/import', 'POST', exp.data);
    assert.equal(imp.status, 201);
    const copiedKey = `${imp.data.project.project_key}-${issue.issue_key.split('-')[1]}`;
    assert.equal((await req(`/api/issues/${copiedKey}`)).data.checklists[0].items[0].assignee_id, tanaka);
    assert.equal((await req(`/api/issues/${copiedKey}`, 'GET', undefined, as('tanaka'))).status, 404);

    // Multi-project import scopes assignee_ref to each project bundle and normalizes string boolean flags.
    const multi = await req('/api/migration/json/import', 'POST', {
      format: 'tasklog-space-export-v1',
      projects: [
        {
          project: { project_key: 'MA', name: 'A' },
          users: [{ ref: 'u1', name: '田中', email: 'tanaka@tasklog.example', role: 'member' }],
          issues: [
            { key_id: 1, summary: 'a', checklists: [{ title: 'L', items: [{ content: 'i1', checked: 'false', assignee_ref: 'u1' }] }] },
          ],
        },
        {
          project: { project_key: 'MB', name: 'B' },
          users: [],
          issues: [{ key_id: 1, summary: 'b', checklists: [{ title: 'L', items: [{ content: 'i2', checked: '0', assignee_ref: 'u1' }] }] }],
        },
        {
          project: { project_key: 'MC', name: 'C' },
          users: [{ ref: 'u2', name: '佐藤', email: 'sato@tasklog.example', role: 'member' }],
          issues: [{ key_id: 1, summary: 'c', checklists: [{ title: 'L', items: [{ content: 'i3', checked: '1', assignee_ref: 'u2' }] }] }],
        },
      ],
    });
    assert.equal(multi.status, 201);
    const maItem = (await req('/api/issues/MA-1')).data.checklists[0].items[0];
    const mbItem = (await req('/api/issues/MB-1')).data.checklists[0].items[0];
    const mcItem = (await req('/api/issues/MC-1')).data.checklists[0].items[0];
    assert.deepEqual([maItem.checked, maItem.assignee_id], [0, tanaka]);
    assert.deepEqual([mbItem.checked, mbItem.assignee_id], [0, null]);
    assert.deepEqual([mcItem.checked, mcItem.assignee_id], [1, sato]);

    const projectsBefore = (sqlite.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number }).c;
    const usersBefore = (sqlite.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
    const badSecondBundle = await req('/api/migration/json/import', 'POST', {
      format: 'tasklog-space-export-v1',
      projects: [
        {
          project: { project_key: 'BAD1', name: 'Bad1' },
          users: [{ ref: 'u1', name: '新規', email: 'new-should-not-exist@tasklog.example', role: 'member' }],
          issues: [{ key_id: 1, summary: 'ok', checklists: [] }],
        },
        {
          project: { project_key: 'BAD2', name: 'Bad2' },
          issues: [{ key_id: 1, summary: 'x', checklists: [{ title: 't'.repeat(256), items: [] }] }],
        },
      ],
    });
    assert.equal(badSecondBundle.status, 400);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number }).c, projectsBefore);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c, usersBefore);

    for (const checklists of [
      'bad',
      [{ title: 'L', items: 'bad' }],
      [{ title: 'L', items: [{ content: 'x', checked: null }] }],
      [{ title: 'L', items: [{ content: 'x', position: null }] }],
    ]) {
      const bad = await req('/api/migration/json/import', 'POST', {
        project: { project_key: 'BAD3', name: 'Bad3' },
        issues: [{ key_id: 1, summary: 'x', checklists }],
      });
      assert.equal(bad.status, 400);
    }
  });

  it('keeps checklist items together, rejects ambiguous refs and ignores non-scalar assignee refs', async () => {
    const { DB, sqlite, req, userId } = await workspace();
    const bundle = (key: string, checklists: unknown[]) => ({
      project: { project_key: key, name: key },
      users: [{ ref: 'u1', name: '田中', email: 'tanaka@tasklog.example', role: 'member', project_role: null }],
      issues: [{ key_id: 1, summary: 'a', checklists }],
    });
    const conflict = bundle('AMBIGUOUS', []);
    const ambiguous = await req('/api/migration/json/import', 'POST', {
      ...conflict,
      users: [...conflict.users, { ref: 'u1', name: '佐藤', email: 'sato@tasklog.example', role: 'member' }],
    });
    assert.equal(ambiguous.status, 400);
    assert.equal(ambiguous.data.error.code, 'IMPORT_FAILED');
    let batches = 0;
    const batch = DB.batch.bind(DB);
    DB.batch = (statements) => (batches++, batch(statements));
    assert.equal((await req('/api/migration/json/import', 'POST', bundle('PLAIN', []))).status, 201);
    const plain = batches;
    batches = 0;
    const imp = await req(
      '/api/migration/json/import',
      'POST',
      bundle('LISTS', [
        { title: '前', position: 0, items: [{ content: 'i1', assignee_ref: 'u1' }, { content: 'i2' }] },
        { title: '後', position: 0, items: [{ content: 'i3', assignee_ref: { toString: null } }] },
      ])
    );
    assert.equal(imp.status, 201);
    assert.equal(batches, plain);

    const lists = (await req('/api/issues/LISTS-1')).data.checklists as {
      title: string;
      items: { content: string; assignee_id: number | null }[];
    }[];
    assert.deepEqual(
      lists.map((l) => [l.title, l.items.map((i) => [i.content, i.assignee_id])]),
      [
        [
          '前',
          [
            ['i1', userId('tanaka')],
            ['i2', null],
          ],
        ],
        ['後', [['i3', null]]],
      ]
    );
    const members = sqlite
      .prepare('SELECT u.user_id FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ?')
      .all(imp.data.project.id) as { user_id: string }[];
    assert.deepEqual(
      members.map((m) => m.user_id),
      ['admin']
    );
  });
});
