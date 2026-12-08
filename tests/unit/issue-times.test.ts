import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as calendarRoute from '../../routes/api/dashboard/calendar.ics.ts';
import * as dashboardRoute from '../../routes/api/dashboard/index.ts';
import * as checklistItemRoute from '../../routes/api/issues/[key]/checklist-items/[id].ts';
import * as checklistItemsRoute from '../../routes/api/issues/[key]/checklists/[id]/items.ts';
import * as checklistsRoute from '../../routes/api/issues/[key]/checklists/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as exportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as csvImportRoute from '../../routes/api/projects/[key]/import/csv.ts';
import * as batchRoute from '../../routes/api/projects/[key]/issues/batch.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as searchRoute from '../../routes/api/search/issues.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, holdNextWrite, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ORIGIN = 'https://tasklog.example.net';

type Change = { field: string; label: string; old: unknown; new: unknown };

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: ORIGIN } as unknown as Env,
    {
      '/api/projects/:key/issues': issuesRoute,
      '/api/projects/:key/issues/batch': batchRoute,
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/checklists': checklistsRoute,
      '/api/issues/:key/checklists/:id/items': checklistItemsRoute,
      '/api/issues/:key/checklist-items/:id': checklistItemRoute,
      '/api/projects/:key/export/json': exportRoute,
      '/api/projects/:key/import/csv': csvImportRoute,
      '/api/migration/json/import': jsonImportRoute,
      '/api/search/issues': searchRoute,
      '/api/dashboard': dashboardRoute,
      '/api/dashboard/calendar.ics': calendarRoute,
    },
    { origin: ORIGIN }
  );
  const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const create = (body: Record<string, unknown>) =>
    app.request('/api/projects/TASK/issues', { method: 'POST', headers: admin, body: { summary: '時刻の課題', ...body } });
  const patch = (key: string, body: Record<string, unknown>) =>
    app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body });
  const stored = (key: string) => ({
    ...(sqlite.prepare('SELECT start_date, start_time, due_date, due_time FROM issues WHERE issue_key = ?').get(key) as Record<
      string,
      string
    >),
  });
  const changes = (res: { data: { changeLog: Change[] } }) => res.data.changeLog.map((c) => [c.label, c.old, c.new]);
  return { DB, sqlite, app, admin, create, patch, stored, changes };
}

describe('issue times', () => {
  it('stores and returns the times an issue is created with, and empty strings without them', async () => {
    const { create, stored } = await workspace();
    const timed = await create({ start_date: '2026-12-01', start_time: '09:30', due_date: '2026-12-12', due_time: '18:00' });
    assert.equal(timed.status, 201, JSON.stringify(timed.data));
    assert.equal(timed.data.issue.start_time, '09:30');
    assert.equal(timed.data.issue.due_time, '18:00');
    assert.deepEqual(stored(timed.data.issue.issue_key), {
      start_date: '2026-12-01',
      start_time: '09:30',
      due_date: '2026-12-12',
      due_time: '18:00',
    });

    const plain = await create({ due_date: '2026-12-12' });
    assert.equal(plain.status, 201);
    assert.equal(plain.data.issue.start_time, '');
    assert.equal(plain.data.issue.due_time, '');
  });

  it('refuses a time that is not HH:MM, and a time without its date', async () => {
    const { create, patch } = await workspace();
    for (const due_time of ['25:00', '9:30', '18:00:00', '18時']) {
      const res = await create({ due_date: '2026-12-12', due_time });
      assert.equal(res.status, 400, due_time);
      assert.equal(res.data.error.code, 'INVALID_TIME');
      assert.equal(res.data.error.message, '時刻は HH:MM の形式で入力してください（例: 09:30）');
    }
    const noDate = await create({ start_time: '09:30' });
    assert.equal(noDate.status, 400);
    assert.equal(noDate.data.error.code, 'TIME_WITHOUT_DATE');
    assert.equal(noDate.data.error.message, '開始時刻を付けるには開始日を入力してください');

    const issue = (await create({})).data.issue;
    const later = await patch(issue.issue_key, { due_time: '18:00' });
    assert.equal(later.status, 400);
    assert.equal(later.data.error.code, 'TIME_WITHOUT_DATE');
    assert.equal(later.data.error.message, '期限時刻を付けるには期限日を入力してください');
  });

  it('takes the time off with its date, keeps it when only the date moves, and logs each change', async () => {
    const { create, patch, stored, changes } = await workspace();
    const { issue_key: key } = (await create({ start_date: '2026-12-01', start_time: '09:30', due_date: '2026-12-12', due_time: '18:00' }))
      .data.issue;

    const moved = await patch(key, { start_date: '2026-12-02', due_date: '2026-12-13' });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    assert.deepEqual(stored(key), { start_date: '2026-12-02', start_time: '09:30', due_date: '2026-12-13', due_time: '18:00' });
    assert.deepEqual(changes(moved), [
      ['開始日', '2026-12-01', '2026-12-02'],
      ['期限日', '2026-12-12', '2026-12-13'],
    ]);

    const cleared = await patch(key, { due_date: '' });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
    assert.deepEqual(stored(key), { start_date: '2026-12-02', start_time: '09:30', due_date: '', due_time: '' });
    assert.deepEqual(changes(cleared), [
      ['期限日', '2026-12-13', '未設定'],
      ['期限時刻', '18:00', '未設定'],
    ]);

    const offTime = await patch(key, { start_time: '' });
    assert.deepEqual(stored(key), { start_date: '2026-12-02', start_time: '', due_date: '', due_time: '' });
    assert.deepEqual(changes(offTime), [['開始時刻', '09:30', '未設定']]);

    const onTime = await patch(key, { due_date: '2026-12-20', due_time: '07:45' });
    assert.deepEqual(changes(onTime), [
      ['期限日', '未設定', '2026-12-20'],
      ['期限時刻', '未設定', '07:45'],
    ]);
    assert.equal(onTime.data.issue.due_time, '07:45');
  });

  it('adds no time from the batch form', async () => {
    const { app, admin, stored } = await workspace();
    const res = await app.request('/api/projects/TASK/issues/batch', {
      method: 'POST',
      headers: admin,
      body: { issues: [{ summary: '一括の課題', due_date: '2026-12-12', due_time: '18:00' }] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(stored(res.data.issueKeys[0]), { start_date: '', start_time: '', due_date: '2026-12-12', due_time: '' });
  });

  it('gives checklist items the same rules', async () => {
    const { app, admin, create } = await workspace();
    const { issue_key: key } = (await create({})).data.issue;
    const list = await app.request(`/api/issues/${key}/checklists`, { method: 'POST', headers: admin, body: { title: '準備' } });
    const added = await app.request(`/api/issues/${key}/checklists/${list.data.checklist.id}/items`, {
      method: 'POST',
      headers: admin,
      body: { content: '会議室を取る', due_date: '2026-12-10', due_time: '10:00' },
    });
    assert.equal(added.status, 201, JSON.stringify(added.data));
    assert.equal(added.data.item.due_time, '10:00');
    const item = `/api/issues/${key}/checklist-items/${added.data.item.id}`;

    const noDate = await app.request(item, { method: 'PATCH', headers: admin, body: { start_time: '09:00' } });
    assert.equal(noDate.status, 400);
    assert.equal(noDate.data.error.code, 'TIME_WITHOUT_DATE');
    const bad = await app.request(item, { method: 'PATCH', headers: admin, body: { due_time: '10:00:00' } });
    assert.equal(bad.data.error.code, 'INVALID_TIME');

    const moved = await app.request(item, { method: 'PATCH', headers: admin, body: { due_date: '2026-12-11' } });
    assert.deepEqual([moved.data.item.due_date, moved.data.item.due_time], ['2026-12-11', '10:00']);
    const ticked = await app.request(item, { method: 'PATCH', headers: admin, body: { checked: true } });
    assert.equal(ticked.data.item.due_time, '10:00');
    const cleared = await app.request(item, { method: 'PATCH', headers: admin, body: { due_date: '' } });
    assert.deepEqual([cleared.data.item.due_date, cleared.data.item.due_time], ['', '']);

    const detail = await app.request(`/api/issues/${key}`, { headers: admin });
    assert.deepEqual(
      Object.keys(detail.data.checklists[0].items[0]).filter((k) => k.endsWith('_time')),
      ['start_time', 'due_time']
    );
  });

  it('leaves no time on a date another edit emptied while a time-only edit was under way', async () => {
    const { DB, app, admin, create, patch, stored } = await workspace();
    const { issue_key: key } = (await create({ due_date: '2026-12-12' })).data.issue;
    const hold = holdNextWrite(DB, /UPDATE issues SET/);
    const timeOnly = patch(key, { due_time: '09:00' });
    await hold.parked;
    assert.equal((await patch(key, { due_date: '' })).status, 200);
    hold.release();
    assert.equal((await timeOnly).status, 200);
    assert.deepEqual([stored(key).due_date, stored(key).due_time], ['', '']);

    const list = await app.request(`/api/issues/${key}/checklists`, { method: 'POST', headers: admin, body: { title: '準備' } });
    const added = await app.request(`/api/issues/${key}/checklists/${list.data.checklist.id}/items`, {
      method: 'POST',
      headers: admin,
      body: { content: '会議室を取る', start_date: '2026-12-10' },
    });
    const item = `/api/issues/${key}/checklist-items/${added.data.item.id}`;
    const itemHold = holdNextWrite(DB, /UPDATE issue_checklist_items SET/);
    const itemTimeOnly = app.request(item, { method: 'PATCH', headers: admin, body: { start_time: '09:00' } });
    await itemHold.parked;
    assert.equal((await app.request(item, { method: 'PATCH', headers: admin, body: { start_date: '' } })).status, 200);
    itemHold.release();
    const last = await itemTimeOnly;
    assert.equal(last.status, 200);
    assert.deepEqual([last.data.item.start_date, last.data.item.start_time], ['', '']);
  });

  it('takes the time off with the date when a time-only edit lands after the date was read', async () => {
    const { DB, create, patch, stored, changes } = await workspace();
    for (const [date, time] of [
      ['due_date', 'due_time'],
      ['start_date', 'start_time'],
    ]) {
      const { issue_key: key } = (await create({ [date]: '2026-12-12' })).data.issue;
      const hold = holdNextWrite(DB, /UPDATE issues SET/);
      const clearing = patch(key, { [date]: '' });
      await hold.parked;
      assert.equal((await patch(key, { [time]: '09:00' })).status, 200);
      hold.release();
      const cleared = await clearing;
      assert.equal(cleared.status, 200);
      assert.deepEqual([stored(key)[date], stored(key)[time]], ['', '']);
      // The change log tells what this edit saw: the date went, and there was no time to take off.
      assert.deepEqual(changes(cleared), [[date === 'due_date' ? '期限日' : '開始日', '2026-12-12', '未設定']]);
    }
  });

  it('checks the time of a checklist item against the date as it is stored, blanks taken as no date', async () => {
    const { app, admin, create } = await workspace();
    const { issue_key: key } = (await create({})).data.issue;
    const list = await app.request(`/api/issues/${key}/checklists`, { method: 'POST', headers: admin, body: { title: '準備' } });
    const items = `/api/issues/${key}/checklists/${list.data.checklist.id}/items`;
    const blank = await app.request(items, {
      method: 'POST',
      headers: admin,
      body: { content: '空白の日付', due_date: '  ', due_time: '09:00' },
    });
    assert.deepEqual([blank.status, blank.data.error?.code], [400, 'TIME_WITHOUT_DATE']);
    const added = await app.request(items, {
      method: 'POST',
      headers: admin,
      body: { content: '日付あり', due_date: '2026-12-10', due_time: '09:00' },
    });
    const item = `/api/issues/${key}/checklist-items/${added.data.item.id}`;
    const blanked = await app.request(item, { method: 'PATCH', headers: admin, body: { due_date: ' ', due_time: '10:00' } });
    assert.deepEqual([blanked.status, blanked.data.error?.code], [400, 'TIME_WITHOUT_DATE']);
    const cleared = await app.request(item, { method: 'PATCH', headers: admin, body: { due_date: ' ' } });
    assert.deepEqual([cleared.status, cleared.data.item.due_date, cleared.data.item.due_time], [200, '', '']);
  });

  it('orders a day by its times: a start without a time first, a due date without a time last', async () => {
    const { app, admin, create } = await workspace();
    const day = '2031-05-05';
    const made: Record<string, string> = {};
    for (const [name, time] of [
      ['なし', ''],
      ['朝', '09:00'],
      ['夕', '18:00'],
    ]) {
      const res = await create({ summary: `並び${name}`, start_date: day, start_time: time, due_date: day, due_time: time });
      made[res.data.issue.issue_key] = name;
    }
    const names = (issues: { issue_key: string }[]) => issues.flatMap((i) => made[i.issue_key] ?? []);
    const list = async (sort: string) =>
      names((await app.request(`/api/projects/TASK/issues?sort=${sort}&order=asc`, { headers: admin })).data.issues);
    const search = async (sort: string) =>
      names((await app.request(`/api/search/issues?count=100&sort=${sort}&order=asc`, { headers: admin })).data.issues);

    assert.deepEqual(await list('due_date'), ['朝', '夕', 'なし']);
    assert.deepEqual(await list('start_date'), ['なし', '朝', '夕']);
    assert.deepEqual(await search('dueDate'), ['朝', '夕', 'なし']);
    assert.deepEqual(await search('startDate'), ['なし', '朝', '夕']);
  });

  it('writes the two time columns after every other column of both CSV exports', async () => {
    const { app, admin, create } = await workspace();
    const key = (await create({ start_date: '2026-12-01', start_time: '09:30', due_date: '2026-12-12', due_time: '18:00' })).data.issue
      .issue_key;
    const rowsOf = (text: string) =>
      text
        .slice(1)
        .split('\r\n')
        .map((line) => line.split(','));

    const list = rowsOf((await app.request('/api/projects/TASK/issues?format=csv', { headers: admin })).data);
    assert.deepEqual(list[0].slice(-3), ['更新日', '開始時刻', '期限時刻']);
    const listRow = list.find((r) => r[0] === key)!;
    assert.deepEqual(listRow.slice(-2), ['09:30', '18:00']);
    assert.equal(listRow[list[0].indexOf('期限日')], '2026-12-12');

    const search = rowsOf((await app.request('/api/search/issues?format=csv&comments=true', { headers: admin })).data);
    assert.deepEqual(search[0].slice(-2), ['開始時刻', '期限時刻']);
    assert.deepEqual(search.find((r) => r[0] === key)!.slice(-2), ['09:30', '18:00']);
  });

  it('reads the time columns of a CSV by name and warns about the ones it cannot use', async () => {
    const { app, admin, sqlite } = await workspace();
    const csv = [
      '件名,開始日,期限日,期限時刻,開始時刻',
      'CSV時刻つき,2026/12/1,2026-12-12,18:00,9:30',
      'CSV時刻の形違い,,2026-12-12,18時,',
      'CSV日付なし,,,18:00,09:00',
    ].join('\n');
    const res = await app.request('/api/projects/TASK/import/csv', { method: 'POST', headers: admin, body: { csv } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(res.data.ignoredColumns, []);
    assert.deepEqual(res.data.warnings, [
      '期限時刻「18時」は時刻として読めないため空欄にしました（1件）',
      '開始時刻「09:00」は開始日が無いため空欄にしました（1件）',
      '期限時刻「18:00」は期限日が無いため空欄にしました（1件）',
    ]);
    const rows = sqlite
      .prepare("SELECT summary, start_date, start_time, due_date, due_time FROM issues WHERE summary LIKE 'CSV%' ORDER BY id")
      .all()
      .map((r) => ({ ...(r as object) }));
    assert.deepEqual(rows, [
      { summary: 'CSV時刻つき', start_date: '2026-12-01', start_time: '09:30', due_date: '2026-12-12', due_time: '18:00' },
      { summary: 'CSV時刻の形違い', start_date: '', start_time: '', due_date: '2026-12-12', due_time: '' },
      { summary: 'CSV日付なし', start_date: '', start_time: '', due_date: '', due_time: '' },
    ]);
  });

  it('leaves a custom field named like a time column to that field', async () => {
    const { app, admin, sqlite } = await workspace();
    const project = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number };
    sqlite
      .prepare("INSERT INTO custom_fields (project_id, name, field_type, options_json) VALUES (?, '開始時刻', 'text', '[]')")
      .run(project.id);
    const csv = ['件名,開始日,開始時刻', '項目の時刻,2026-12-01,午前'].join('\n');
    const res = await app.request('/api/projects/TASK/import/csv', { method: 'POST', headers: admin, body: { csv } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(res.data.warnings, []);
    const row = sqlite.prepare("SELECT start_time, custom_fields_json FROM issues WHERE summary = '項目の時刻'").get() as {
      start_time: string;
      custom_fields_json: string;
    };
    assert.equal(row.start_time, '');
    assert.deepEqual(Object.values(JSON.parse(row.custom_fields_json)), ['午前']);
  });

  it('carries the times of issues and checklist items through a bundle, and imports a bundle without them', async () => {
    const { app, admin, create, sqlite } = await workspace();
    const { issue_key: key } = (await create({ summary: '束の課題', due_date: '2026-12-12', due_time: '18:00' })).data.issue;
    const list = await app.request(`/api/issues/${key}/checklists`, { method: 'POST', headers: admin, body: { title: '準備' } });
    await app.request(`/api/issues/${key}/checklists/${list.data.checklist.id}/items`, {
      method: 'POST',
      headers: admin,
      body: { content: '会議室を取る', start_date: '2026-12-10', start_time: '10:00' },
    });
    const bundle = (await app.request('/api/projects/TASK/export/json', { headers: admin })).data;
    const exported = bundle.issues.find((i: { issue_key: string }) => i.issue_key === key);
    assert.deepEqual([exported.start_time, exported.due_time], ['', '18:00']);
    assert.deepEqual([exported.checklists[0].items[0].start_time, exported.checklists[0].items[0].due_time], ['10:00', '']);

    const imported = await app.request('/api/migration/json/import', { method: 'POST', headers: admin, body: bundle });
    assert.equal(imported.status, 201, JSON.stringify(imported.data));
    const copyKey = imported.data.project.project_key;
    const times = (sql: string) => ({ ...(sqlite.prepare(sql).get(copyKey, '束の課題') as object) });
    const issueSql = `SELECT i.due_date, i.due_time FROM issues i JOIN projects p ON p.id = i.project_id
      WHERE p.project_key = ? AND i.summary = ?`;
    const itemSql = `SELECT it.start_date, it.start_time FROM issue_checklist_items it JOIN issue_checklists cl ON cl.id = it.checklist_id
      JOIN issues i ON i.id = cl.issue_id JOIN projects p ON p.id = i.project_id WHERE p.project_key = ? AND i.summary = ?`;
    assert.deepEqual(times(issueSql), { due_date: '2026-12-12', due_time: '18:00' });
    assert.deepEqual(times(itemSql), { start_date: '2026-12-10', start_time: '10:00' });

    const strip = (o: Record<string, unknown>) => {
      delete o.start_time;
      delete o.due_time;
    };
    for (const issue of bundle.issues) {
      strip(issue);
      for (const cl of issue.checklists ?? []) for (const it of cl.items) strip(it);
    }
    bundle.project.project_key = 'OLDB';
    const old = await app.request('/api/migration/json/import', { method: 'POST', headers: admin, body: bundle });
    assert.equal(old.status, 201, JSON.stringify(old.data));
    const oldTimes = (sql: string) => ({ ...(sqlite.prepare(sql).get(old.data.project.project_key, '束の課題') as object) });
    assert.deepEqual(oldTimes(issueSql), { due_date: '2026-12-12', due_time: '' });
    assert.deepEqual(oldTimes(itemSql), { start_date: '2026-12-10', start_time: '' });
  });

  it('names the due time in the calendar title and leaves an issue without one as before', async () => {
    const { app, admin, create, sqlite } = await workspace();
    const me = sqlite.prepare("SELECT id FROM users WHERE user_id = 'admin'").get() as { id: number };
    const timed = (await create({ summary: '暦の時刻つき', assignee_id: me.id, due_date: '2026-12-12', due_time: '18:00' })).data.issue;
    const plain = (await create({ summary: '暦の時刻なし', assignee_id: me.id, due_date: '2026-12-13' })).data.issue;
    const ics: string = (await app.request('/api/dashboard/calendar.ics', { headers: admin })).data;
    const lines = ics.split('\r\n');
    assert.ok(lines.includes(`SUMMARY:[${timed.issue_key}] 暦の時刻つき（期限 18:00）`));
    assert.ok(lines.includes(`SUMMARY:[${plain.issue_key}] 暦の時刻なし`));
    assert.ok(lines.includes('DTSTART;VALUE=DATE:20261212'));
  });

  it('returns the times with search hits and the dashboard issues', async () => {
    const { app, admin, create, sqlite } = await workspace();
    const me = sqlite.prepare("SELECT id FROM users WHERE user_id = 'admin'").get() as { id: number };
    const { issue_key: key } = (await create({ assignee_id: me.id, due_date: '2026-12-12', due_time: '18:00' })).data.issue;
    const hit = (await app.request('/api/search/issues?count=100', { headers: admin })).data.issues.find(
      (i: { issue_key: string }) => i.issue_key === key
    );
    assert.deepEqual([hit.start_time, hit.due_time], ['', '18:00']);
    const dashboard = (await app.request('/api/dashboard', { headers: admin })).data;
    const mine = dashboard.myIssues.find((i: { issue_key: string }) => i.issue_key === key);
    assert.deepEqual([mine.start_time, mine.due_time], ['', '18:00']);
  });
});
