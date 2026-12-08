import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as checklistItemRoute from '../../routes/api/issues/[key]/checklist-items/[id].ts';
import * as checklistRoute from '../../routes/api/issues/[key]/checklists/[id]/index.ts';
import * as checklistItemsRoute from '../../routes/api/issues/[key]/checklists/[id]/items.ts';
import * as checklistsRoute from '../../routes/api/issues/[key]/checklists/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ORIGIN = 'https://tasklog.example.net';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: ORIGIN } as unknown as Env,
    {
      '/api/projects/:key/issues': issuesRoute,
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/checklists': checklistsRoute,
      '/api/issues/:key/checklists/:id': checklistRoute,
      '/api/issues/:key/checklists/:id/items': checklistItemsRoute,
      '/api/issues/:key/checklist-items/:id': checklistItemRoute,
    },
    { origin: ORIGIN }
  );
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const userId = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const admin = as('admin');
  const queries = () => (DB as unknown as { _queries: () => number })._queries();
  const newIssue = async (summary: string, project = 'TASK') => {
    const res = await app.request(`/api/projects/${project}/issues`, { method: 'POST', headers: admin, body: { summary } });
    assert.equal(res.status, 201);
    return res.data.issue as { id: number; issue_key: string; updated_at: string };
  };
  return { sqlite, app, as, admin, userId, queries, newIssue };
}

describe('issue checklists', () => {
  it('adds checklists and items in order and returns them with the issue', async () => {
    const { app, admin, userId, newIssue } = await workspace();
    const issue = await newIssue('チェックリストつきの課題');
    const base = `/api/issues/${issue.issue_key}`;

    const first = await app.request(`${base}/checklists`, { method: 'POST', headers: admin, body: { title: '準備' } });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    const second = await app.request(`${base}/checklists`, { method: 'POST', headers: admin, body: { title: '確認' } });
    const listId = first.data.checklist.id as number;
    assert.deepEqual(
      second.data.checklists.map((l: { title: string; position: number }) => [l.title, l.position]),
      [
        ['準備', 0],
        ['確認', 1],
      ]
    );

    const sato = userId('sato');
    const a = await app.request(`${base}/checklists/${listId}/items`, {
      method: 'POST',
      headers: admin,
      body: { content: '資料を集める', assignee_id: sato, due_date: '2026-12-20' },
    });
    assert.equal(a.status, 201, JSON.stringify(a.data));
    assert.equal(a.data.item.assignee_id, sato);
    assert.equal(a.data.item.due_date, '2026-12-20');
    await app.request(`${base}/checklists/${listId}/items`, { method: 'POST', headers: admin, body: { content: '共有する' } });

    const detail = await app.request(base, { headers: admin });
    assert.equal(detail.status, 200);
    const [prep, check] = detail.data.checklists;
    assert.equal(check.title, '確認');
    assert.deepEqual(check.items, []);
    assert.deepEqual(
      prep.items.map((it: { content: string; position: number; assignee_name: string | null; checked: number }) => [
        it.content,
        it.position,
        it.assignee_name !== null,
        it.checked,
      ]),
      [
        ['資料を集める', 0, true, 0],
        ['共有する', 1, false, 0],
      ]
    );
  });

  it('ticks an item without touching the issue, its history or its notifications', async () => {
    const { sqlite, app, admin, newIssue } = await workspace();
    const issue = await newIssue('チェックの切り替え');
    const base = `/api/issues/${issue.issue_key}`;
    const list = await app.request(`${base}/checklists`, { method: 'POST', headers: admin, body: { title: '手順' } });
    const item = await app.request(`${base}/checklists/${list.data.checklist.id}/items`, {
      method: 'POST',
      headers: admin,
      body: { content: '手順1' },
    });
    const count = (sql: string) => (sqlite.prepare(sql).get(issue.id) as { c: number }).c;
    const before = {
      updatedAt: (sqlite.prepare('SELECT updated_at FROM issues WHERE id = ?').get(issue.id) as { updated_at: string }).updated_at,
      comments: count('SELECT COUNT(*) AS c FROM issue_comments WHERE issue_id = ?'),
      notifications: count('SELECT COUNT(*) AS c FROM notifications WHERE issue_id = ?'),
    };

    const ticked = await app.request(`${base}/checklist-items/${item.data.item.id}`, {
      method: 'PATCH',
      headers: admin,
      body: { checked: true },
    });
    assert.equal(ticked.status, 200, JSON.stringify(ticked.data));
    assert.equal(ticked.data.item.checked, 1);

    const after = {
      updatedAt: (sqlite.prepare('SELECT updated_at FROM issues WHERE id = ?').get(issue.id) as { updated_at: string }).updated_at,
      comments: count('SELECT COUNT(*) AS c FROM issue_comments WHERE issue_id = ?'),
      notifications: count('SELECT COUNT(*) AS c FROM notifications WHERE issue_id = ?'),
    };
    assert.deepEqual(after, before);

    // The issue edit started before the tick still saves: the optimistic lock sees no change.
    const edit = await app.request(base, {
      method: 'PATCH',
      headers: admin,
      body: { summary: '件名を変更', expected_updated_at: before.updatedAt },
    });
    assert.equal(edit.status, 200);
  });

  it('rejects bad input and items or checklists of another issue', async () => {
    const { app, admin, as, userId, newIssue } = await workspace();
    // suzuki belongs to TASK only, so an issue of WEB is out of reach for them.
    const issue = await newIssue('入力の確認', 'WEB');
    const other = await newIssue('別の課題');
    const base = `/api/issues/${issue.issue_key}`;

    assert.equal((await app.request(`${base}/checklists`, { method: 'POST', headers: admin, body: { title: '  ' } })).status, 400);
    const list = await app.request(`${base}/checklists`, { method: 'POST', headers: admin, body: { title: '一覧' } });
    const listId = list.data.checklist.id as number;
    const items = `${base}/checklists/${listId}/items`;
    assert.equal((await app.request(items, { method: 'POST', headers: admin, body: { content: '' } })).status, 400);
    assert.equal((await app.request(items, { method: 'POST', headers: admin, body: { content: 'x', due_date: '12/20' } })).status, 400);
    const outsider = await app.request(items, { method: 'POST', headers: admin, body: { content: 'x', assignee_id: userId('suzuki') } });
    assert.equal(outsider.status, 400);
    assert.equal((await app.request(`${base}/checklists`, { method: 'POST', headers: as('suzuki'), body: { title: 'x' } })).status, 404);

    const item = await app.request(items, { method: 'POST', headers: admin, body: { content: '項目' } });
    const itemId = item.data.item.id as number;
    const otherBase = `/api/issues/${other.issue_key}`;
    assert.equal(
      (await app.request(`${otherBase}/checklist-items/${itemId}`, { method: 'PATCH', headers: admin, body: { checked: true } })).status,
      404
    );
    assert.equal((await app.request(`${otherBase}/checklists/${listId}`, { method: 'DELETE', headers: admin })).status, 404);
    assert.equal(
      (await app.request(`${otherBase}/checklists/${listId}/items`, { method: 'POST', headers: admin, body: { content: 'x' } })).status,
      404
    );
  });

  it('renames, moves and deletes checklists and items', async () => {
    const { sqlite, app, admin, newIssue } = await workspace();
    const issue = await newIssue('編集と削除');
    const base = `/api/issues/${issue.issue_key}`;
    const list = await app.request(`${base}/checklists`, { method: 'POST', headers: admin, body: { title: '旧名' } });
    const listId = list.data.checklist.id as number;
    const renamed = await app.request(`${base}/checklists/${listId}`, { method: 'PATCH', headers: admin, body: { title: '新名' } });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data.checklist.title, '新名');

    const item = await app.request(`${base}/checklists/${listId}/items`, { method: 'POST', headers: admin, body: { content: '一' } });
    const itemId = item.data.item.id as number;
    const edited = await app.request(`${base}/checklist-items/${itemId}`, {
      method: 'PATCH',
      headers: admin,
      body: { content: '一（改）', due_date: '', position: 3 },
    });
    assert.equal(edited.status, 200);
    assert.deepEqual([edited.data.item.content, edited.data.item.position, edited.data.item.due_date], ['一（改）', 3, '']);

    const second = await app.request(`${base}/checklists/${listId}/items`, { method: 'POST', headers: admin, body: { content: '二' } });
    const removedItem = await app.request(`${base}/checklist-items/${second.data.item.id}`, { method: 'DELETE', headers: admin });
    assert.equal(removedItem.status, 200);
    assert.equal(removedItem.data.checklists[0].items.length, 1);

    const removed = await app.request(`${base}/checklists/${listId}`, { method: 'DELETE', headers: admin });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.data.checklists, []);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS c FROM issue_checklist_items').get() as { c: number }).c, 0);
  });

  it('goes with its issue when the issue is deleted', async () => {
    const { sqlite, app, admin, newIssue } = await workspace();
    const issue = await newIssue('消す課題');
    const base = `/api/issues/${issue.issue_key}`;
    const list = await app.request(`${base}/checklists`, { method: 'POST', headers: admin, body: { title: '一覧' } });
    await app.request(`${base}/checklists/${list.data.checklist.id}/items`, { method: 'POST', headers: admin, body: { content: '項目' } });
    const count = (table: string) => (sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    assert.deepEqual([count('issue_checklists'), count('issue_checklist_items')], [1, 1]);

    const removed = await app.request(base, { method: 'DELETE', headers: admin });
    assert.equal(removed.status, 200, JSON.stringify(removed.data));
    assert.deepEqual([count('issue_checklists'), count('issue_checklist_items')], [0, 0]);
  });

  it('preserves 404 and 400 precedence on combined date/assignee item patches and batches write with read-back', async () => {
    const { app, admin, userId, queries, newIssue } = await workspace();
    const issue = await newIssue('同時更新の確認', 'WEB');
    const base = `/api/issues/${issue.issue_key}`;

    const beforeCreate = queries();
    const list = await app.request(`${base}/checklists`, { method: 'POST', headers: admin, body: { title: '一覧' } });
    assert.equal(list.status, 201);
    assert.equal(queries() - beforeCreate, 5);

    const added = await app.request(`${base}/checklists/${list.data.checklist.id}/items`, {
      method: 'POST',
      headers: admin,
      body: { content: '項目' },
    });
    const itemId = added.data.item.id as number;
    const outsider = userId('suzuki');
    const member = userId('sato');

    // Missing item returns 404 even when the assignee is not a member of the project.
    const missing = await app.request(`${base}/checklist-items/999999`, {
      method: 'PATCH',
      headers: admin,
      body: { due_date: '2026-12-20', due_time: '18:00', assignee_id: outsider },
    });
    assert.equal(missing.status, 404);

    // Time-without-date error takes precedence over assignee membership error.
    const badTime = await app.request(`${base}/checklist-items/${itemId}`, {
      method: 'PATCH',
      headers: admin,
      body: { due_time: '18:00', assignee_id: outsider },
    });
    assert.equal(badTime.status, 400);
    assert.equal(badTime.data.error.code, 'TIME_WITHOUT_DATE');

    // Valid date/time with an outsider assignee returns 400.
    const badAssignee = await app.request(`${base}/checklist-items/${itemId}`, {
      method: 'PATCH',
      headers: admin,
      body: { due_date: '2026-12-20', due_time: '18:00', assignee_id: outsider },
    });
    assert.equal(badAssignee.status, 400);

    // Combined date/time + valid member update uses 1 validation batch + 1 write/read batch.
    const beforeCombined = queries();
    const ok = await app.request(`${base}/checklist-items/${itemId}`, {
      method: 'PATCH',
      headers: admin,
      body: { due_date: '2026-12-20', due_time: '18:00', assignee_id: member },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.deepEqual([ok.data.item.due_date, ok.data.item.due_time, ok.data.item.assignee_id], ['2026-12-20', '18:00', member]);
    assert.equal(queries() - beforeCombined, 6);

    // Simple tick uses 1 batched write + read-back on top of auth and issue lookup.
    const beforeTick = queries();
    const ticked = await app.request(`${base}/checklist-items/${itemId}`, {
      method: 'PATCH',
      headers: admin,
      body: { checked: true },
    });
    assert.equal(ticked.status, 200);
    assert.equal(queries() - beforeTick, 5);
  });
});
