import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as checklistItemRoute from '../../routes/api/issues/[key]/checklist-items/[id].ts';
import * as checklistItemsRoute from '../../routes/api/issues/[key]/checklists/[id]/items.ts';
import * as checklistsRoute from '../../routes/api/issues/[key]/checklists/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as searchRoute from '../../routes/api/search/issues.ts';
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
      '/api/search/issues': searchRoute,
      '/api/issues/:key/checklists': checklistsRoute,
      '/api/issues/:key/checklists/:id/items': checklistItemsRoute,
      '/api/issues/:key/checklist-items/:id': checklistItemRoute,
      '/api/gantt': ganttRoute,
    },
    { origin: ORIGIN }
  );
  const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const create = async (summary: string, body: Record<string, unknown> = {}, project = 'TASK') =>
    (await app.request(`/api/projects/${project}/issues`, { method: 'POST', headers: admin, body: { summary, ...body } })).data.issue
      .issue_key as string;
  /** Adds a checklist titled `title` to `key` with one item per entry: its text, and whether it is done. */
  const checklist = async (key: string, title: string, items: [string, boolean, Record<string, unknown>?][]) => {
    const list = await app.request(`/api/issues/${key}/checklists`, { method: 'POST', headers: admin, body: { title } });
    for (const [content, done, extra] of items) {
      const added = await app.request(`/api/issues/${key}/checklists/${list.data.checklist.id}/items`, {
        method: 'POST',
        headers: admin,
        body: { content, ...extra },
      });
      if (done) {
        await app.request(`/api/issues/${key}/checklist-items/${added.data.item.id}`, {
          method: 'PATCH',
          headers: admin,
          body: { checked: true },
        });
      }
    }
  };
  const queries = () => (DB as unknown as { _queries: () => number })._queries();
  const gantt = async (query: string, who = 'admin') =>
    (await app.request(`/api/gantt?${query}`, { headers: { 'X-API-Key': seededApiKey(sqlite, who) } })).data;
  return { sqlite, app, admin, create, checklist, gantt, queries };
}

describe('checklist progress in the lists', () => {
  it('counts the items of every checklist of an issue, and 0 for an issue without one', async () => {
    const { app, admin, create, checklist } = await workspace();
    const two = await create('項目の多い課題');
    await checklist(two, '準備', [
      ['資料を配る', true],
      ['会議室を取る', false],
    ]);
    await checklist(two, '片付け', [
      ['机を戻す', true],
      ['鍵を返す', true],
      ['報告する', false],
    ]);
    const none = await create('項目の無い課題');
    const counts = (issues: { issue_key: string; checklist_total: number; checklist_done: number }[]) =>
      Object.fromEntries(
        issues.filter((i) => [two, none].includes(i.issue_key)).map((i) => [i.issue_key, [i.checklist_done, i.checklist_total]])
      );

    const list = (await app.request('/api/projects/TASK/issues', { headers: admin })).data.issues;
    assert.deepEqual(counts(list), { [two]: [3, 5], [none]: [0, 0] });
    const search = (await app.request('/api/search/issues?count=100', { headers: admin })).data.issues;
    assert.deepEqual(counts(search), { [two]: [3, 5], [none]: [0, 0] });
  });

  it('leaves the counts out of both CSV exports', async () => {
    const { app, admin, create, checklist } = await workspace();
    await checklist(await create('CSVの課題'), '準備', [['資料を配る', true]]);
    for (const path of ['/api/projects/TASK/issues?format=csv', '/api/search/issues?format=csv']) {
      const header: string = (await app.request(path, { headers: admin })).data.slice(1).split('\r\n')[0];
      assert.equal(/チェックリスト|checklist/.test(header), false, header);
    }
  });
});

describe('checklist items in the gantt', () => {
  const dated = (date: string) => ({ start_date: date, due_date: date });
  const contents = (items: { content: string }[]) => items.map((i) => i.content);

  it('answers as before without checklistItems or with false', async () => {
    const { create, checklist, gantt } = await workspace();
    await checklist(await create('日付の無い課題'), '準備', [['日付つきの項目', false, dated('2026-12-10')]]);
    const omitted = await gantt('projects=TASK');
    assert.deepEqual(await gantt('projects=TASK&checklistItems=false'), omitted);
    assert.deepEqual(Object.keys(omitted), ['issues', 'datedCount', 'truncated', 'undatedCount', 'undatedIssues', 'milestones']);
    assert.ok(omitted.undatedIssues.some((i: { summary: string }) => i.summary === '日付の無い課題'));
  });

  it('returns the dated items of the issues drawn, by issue, checklist and item', async () => {
    const { create, checklist, gantt } = await workspace();
    const first = await create('設計レビュー', dated('2026-12-01'));
    await checklist(first, '準備', [
      ['資料を配る', false, { due_date: '2026-12-02', due_time: '18:00' }],
      ['日付の無い項目', false],
    ]);
    await checklist(first, '当日', [['会議室を取る', true, dated('2026-12-03')]]);
    const second = await create('リリース', dated('2026-12-05'));
    await checklist(second, '手順', [['告知する', false, dated('2026-12-06')]]);

    const res = await gantt('projects=TASK&checklistItems=true');
    assert.equal(res.checklistItemsTruncated, false);
    const ours = res.checklistItems.filter((i: { issue_id: number }) =>
      res.issues.some((issue: { id: number; issue_key: string }) => issue.id === i.issue_id && [first, second].includes(issue.issue_key))
    );
    assert.deepEqual(contents(ours), ['資料を配る', '会議室を取る', '告知する']);
    assert.deepEqual(
      [ours[0].checklist_title, ours[0].due_date, ours[0].due_time, ours[0].start_date, ours[1].checked],
      ['準備', '2026-12-02', '18:00', '', 1]
    );
  });

  it('draws an undated issue with a dated item instead of listing it as undated', async () => {
    const { create, checklist, gantt } = await workspace();
    const key = await create('日付の無い課題');
    await checklist(key, '準備', [['日付つきの項目', false, dated('2026-12-10')]]);
    const keys = (list: { issue_key: string }[]) => list.map((i) => i.issue_key).includes(key);

    const before = await gantt('projects=TASK');
    const after = await gantt('projects=TASK&checklistItems=true');
    assert.deepEqual([keys(before.issues), keys(before.undatedIssues)], [false, true]);
    assert.deepEqual([keys(after.issues), keys(after.undatedIssues)], [true, false]);
    assert.equal(after.undatedCount, before.undatedCount - 1);
    assert.equal(after.datedCount, before.datedCount + 1);
  });

  it('returns no item of an issue the reader cannot see or the filters leave out', async () => {
    const { sqlite, create, checklist, gantt } = await workspace();
    await checklist(await create('WEBの課題', dated('2026-12-01'), 'WEB'), '準備', [['WEBの項目', false, dated('2026-12-02')]]);
    const sato = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
    await checklist(await create('佐藤の課題', { ...dated('2026-12-01'), assignee_id: sato }), '準備', [
      ['佐藤の項目', false, dated('2026-12-02')],
    ]);
    await checklist(await create('担当なしの課題', dated('2026-12-01')), '準備', [['担当なしの項目', false, dated('2026-12-02')]]);

    assert.equal(contents((await gantt('checklistItems=true', 'suzuki')).checklistItems).includes('WEBの項目'), false);
    assert.ok(contents((await gantt('checklistItems=true')).checklistItems).includes('WEBの項目'));
    assert.deepEqual(contents((await gantt(`projects=TASK&checklistItems=true&assigneeId=${sato}`)).checklistItems), ['佐藤の項目']);
  });

  it('returns 1,000 items and says there are more', async () => {
    const { sqlite, create, checklist, gantt } = await workspace();
    const key = await create('項目の多い課題', dated('2026-12-01'));
    await checklist(key, '準備', []);
    const list = sqlite
      .prepare('SELECT cl.id FROM issue_checklists cl JOIN issues i ON i.id = cl.issue_id WHERE i.issue_key = ?')
      .get(key) as { id: number };
    const insert = sqlite.prepare(
      "INSERT INTO issue_checklist_items (checklist_id, content, due_date, position) VALUES (?, ?, '2026-12-02', ?)"
    );
    for (let n = 0; n < 1001; n++) insert.run(list.id, `項目 ${n}`, n);
    const res = await gantt('projects=TASK&checklistItems=true');
    assert.equal(res.checklistItems.length, 1000);
    assert.equal(res.checklistItemsTruncated, true);
  });

  it('hydrates gantt issues, child counts and checklist items in two route D1 batches', async () => {
    const { create, checklist, gantt, queries } = await workspace();
    const key = await create('クエリ数の確認', dated('2026-12-01'));
    await checklist(key, '準備', [['項目', false, dated('2026-12-02')]]);

    const beforePlain = queries();
    await gantt('projects=TASK');
    assert.equal(queries() - beforePlain, 4);

    const beforeWithItems = queries();
    const withItems = await gantt('projects=TASK&checklistItems=true');
    assert.equal(queries() - beforeWithItems, 4);
    assert.ok(withItems.checklistItems.some((item: { content: string }) => item.content === '項目'));
    assert.equal('assignee_handle' in withItems.issues[0], false);
  });
});
