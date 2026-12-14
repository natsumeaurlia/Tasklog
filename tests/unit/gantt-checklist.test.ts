import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

type ItemSpec = { content: string; checked?: number; start_date?: string; due_date?: string; due_time?: string };

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  let roundTrips = 0;
  const origBatch = DB.batch.bind(DB);
  const origPrepare = DB.prepare.bind(DB);
  const track = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(target, prop, recv) {
        const val = Reflect.get(target, prop, recv);
        if (prop === 'bind') return (...args: unknown[]) => track((val as (...a: unknown[]) => D1PreparedStatement).apply(target, args));
        if (prop === 'all' || prop === 'first' || prop === 'run') {
          return (...args: unknown[]) => (++roundTrips, (val as (...a: unknown[]) => unknown).apply(target, args));
        }
        return val;
      },
    });
  DB.batch = (stmts) => (++roundTrips, origBatch(stmts));
  DB.prepare = (sql) => track(origPrepare(sql));
  const app = createRouteApp(
    { DB, APP_URL: 'https://tasklog.example.net' } as unknown as Env,
    { '/api/projects/:key/issues': issuesRoute, '/api/gantt': ganttRoute },
    { origin: 'https://tasklog.example.net' }
  );
  const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const create = async (summary: string, body: Record<string, unknown> = {}, project = 'TASK') =>
    (await app.request(`/api/projects/${project}/issues`, { method: 'POST', headers: admin, body: { summary, ...body } })).data.issue as {
      id: number;
      issue_key: string;
    };
  const addList = (issueId: number, title: string, items: ItemSpec[], pos = 0) => {
    const id = Number(
      sqlite.prepare('INSERT INTO issue_checklists (issue_id, title, position) VALUES (?, ?, ?)').run(issueId, title, pos).lastInsertRowid
    );
    const ins = sqlite.prepare(
      'INSERT INTO issue_checklist_items (checklist_id, content, checked, start_date, due_date, due_time, position) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    items.forEach((it, i) => ins.run(id, it.content, it.checked ?? 0, it.start_date ?? '', it.due_date ?? '', it.due_time ?? '', i));
  };
  const queries = () => roundTrips;
  const gantt = async (q: string, who = 'admin') =>
    (await app.request(`/api/gantt?${q}`, { headers: { 'X-API-Key': seededApiKey(sqlite, who) } })).data;
  return { sqlite, create, addList, gantt, queries };
}

describe('checklist items in the gantt', () => {
  const dated = (d: string) => ({ start_date: d, due_date: d });
  const contents = (items: { content: string }[]) => items.map((i) => i.content);
  const hasKey = (list: { issue_key: string }[], issue: { issue_key: string }) => list.some((i) => i.issue_key === issue.issue_key);

  it('preserves default payload and returns ordered dated items + promoted issues when requested', async () => {
    const { create, addList, gantt, queries } = await workspace();
    const first = await create('設計レビュー', dated('2026-12-01'));
    addList(first.id, '準備', [{ content: '資料を配る', due_date: '2026-12-02', due_time: '18:00' }, { content: '日付なし' }], 0);
    addList(first.id, '当日', [{ content: '会議室を取る', checked: 1, ...dated('2026-12-03') }], 1);
    const itemDated = await create('項目だけ日付あり');
    addList(itemDated.id, '手順', [{ content: '告知する', ...dated('2026-12-06') }]);
    const stillUndated = await create('未設定項目のみ');
    addList(stillUndated.id, 'メモ', [{ content: '日付なし項目' }]);

    const qBefore = queries();
    const before = await gantt('projects=TASK');
    const baseline = queries() - qBefore;
    assert.equal(baseline, 4);
    assert.deepEqual(await gantt('projects=TASK&checklistItems=false'), before);
    assert.deepEqual(Object.keys(before), ['issues', 'datedCount', 'truncated', 'undatedCount', 'undatedIssues', 'milestones']);
    assert.ok(hasKey(before.undatedIssues, itemDated));

    const qAfter = queries();
    const res = await gantt('projects=TASK&checklistItems=true');
    assert.equal(queries() - qAfter, baseline);
    const ours = res.checklistItems.filter((i: { issue_id: number }) => i.issue_id === first.id || i.issue_id === itemDated.id);
    assert.equal(res.checklistItemsTruncated, false);
    assert.deepEqual(contents(ours), ['資料を配る', '会議室を取る', '告知する']);
    assert.deepEqual([ours[0].checklist_title, ours[0].due_date, ours[0].due_time, ours[1].checked], ['準備', '2026-12-02', '18:00', 1]);
    assert.equal(hasKey(res.issues, itemDated), true);
    assert.equal(hasKey(res.undatedIssues, itemDated), false);
    assert.equal(hasKey(res.undatedIssues, stillUndated), true);
    assert.equal(res.undatedCount, before.undatedCount - 1);
    assert.equal(res.datedCount, before.datedCount + 1);
  });

  it('respects visibility, filters, and the 1,000-item boundary', async () => {
    const { sqlite, create, addList, gantt } = await workspace();
    addList((await create('WEB課題', dated('2026-12-01'), 'WEB')).id, '準備', [{ content: 'WEB項目', ...dated('2026-12-02') }]);
    const sato = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
    const closedId = (sqlite.prepare('SELECT id FROM statuses WHERE is_closed = 1 LIMIT 1').get() as { id: number }).id;
    addList((await create('佐藤課題', { ...dated('2026-12-01'), assignee_id: sato })).id, '準備', [
      { content: '佐藤項目', ...dated('2026-12-02') },
    ]);
    addList((await create('完了課題', { ...dated('2026-12-01'), status_id: closedId })).id, '完了', [
      { content: '完了項目', ...dated('2026-12-02') },
    ]);

    assert.equal(contents((await gantt('checklistItems=true', 'admin')).checklistItems).includes('WEB項目'), true);
    assert.equal(contents((await gantt('checklistItems=true', 'suzuki')).checklistItems).includes('WEB項目'), false);
    assert.deepEqual(contents((await gantt(`projects=TASK&checklistItems=true&assigneeId=${sato}`)).checklistItems), ['佐藤項目']);
    assert.equal(contents((await gantt('projects=TASK&checklistItems=true')).checklistItems).includes('完了項目'), true);
    assert.equal(
      contents((await gantt('projects=TASK&checklistItems=true&includeClosed=false')).checklistItems).includes('完了項目'),
      false
    );

    const bulk = await create('大量課題', dated('2026-12-01'));
    const listId = Number(
      sqlite.prepare('INSERT INTO issue_checklists (issue_id, title, position) VALUES (?, ?, 0)').run(bulk.id, '大量').lastInsertRowid
    );
    const ins = sqlite.prepare(
      "INSERT INTO issue_checklist_items (checklist_id, content, due_date, position) VALUES (?, ?, '2026-12-02', ?)"
    );
    const existing = (await gantt('projects=TASK&checklistItems=true')).checklistItems.length;
    for (let n = 0; n < 1000 - existing; n++) ins.run(listId, `項目 ${n}`, n);

    const exact = await gantt('projects=TASK&checklistItems=true');
    assert.deepEqual([exact.checklistItems.length, exact.checklistItemsTruncated], [1000, false]);
    ins.run(listId, 'あふれ項目', 1000);
    const capped = await gantt('projects=TASK&checklistItems=true');
    assert.deepEqual([capped.checklistItems.length, capped.checklistItemsTruncated], [1000, true]);
  });
});
