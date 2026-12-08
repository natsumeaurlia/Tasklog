import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as checklistItemRoute from '../../routes/api/issues/[key]/checklist-items/[id].ts';
import * as checklistItemsRoute from '../../routes/api/issues/[key]/checklists/[id]/items.ts';
import * as checklistsRoute from '../../routes/api/issues/[key]/checklists/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as batchRoute from '../../routes/api/projects/[key]/issues/batch.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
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
  return { sqlite, app, admin, create, patch, stored, changes };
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
});
