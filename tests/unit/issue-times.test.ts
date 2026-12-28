import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as calendarRoute from '../../routes/api/dashboard/calendar.ics.ts';
import * as dashboardRoute from '../../routes/api/dashboard/index.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as jsonExportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as csvImportRoute from '../../routes/api/projects/[key]/import/csv.ts';
import * as batchRoute from '../../routes/api/projects/[key]/issues/batch.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as searchRoute from '../../routes/api/search/issues.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ORIGIN = 'https://tasklog.example.net';
const apiPath = '../../src/api.ts';
type Stmt = { sql?: string; bind(this: void, ...p: unknown[]): Stmt };

/** Parks the next write to `issues` until `release`, so another request can land between its read and its write. */
function holdNextIssueWrite(DB: D1Database) {
  const db = DB as unknown as { prepare(this: void, sql: string): Stmt; batch(this: void, stmts: Stmt[]): Promise<unknown> };
  const parked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let armed = true;
  const { prepare, batch } = db;
  const wrap = (s: Stmt, sql: string): Stmt => ({ ...s, sql, bind: (...p) => wrap(s.bind(...p), sql) });
  db.prepare = (sql) => wrap(prepare(sql), sql);
  db.batch = async (stmts) => {
    if (armed && stmts.some((s) => s.sql?.startsWith('update "issues"'))) {
      armed = false;
      parked.resolve();
      await gate.promise;
    }
    return batch(stmts);
  };
  return { parked: parked.promise, release: () => gate.resolve() };
}

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: ORIGIN } as unknown as Env,
    {
      '/api/projects/:key/issues': issuesRoute,
      '/api/projects/:key/issues/batch': batchRoute,
      '/api/issues/:key': issueRoute,
      '/api/projects/:key/import/csv': csvImportRoute,
      '/api/projects/:key/export/json': jsonExportRoute,
      '/api/migration/json/import': jsonImportRoute,
      '/api/search/issues': searchRoute,
      '/api/dashboard': dashboardRoute,
      '/api/dashboard/calendar.ics': calendarRoute,
      '/api/gantt': ganttRoute,
    },
    { origin: ORIGIN }
  );
  const headers = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const req = (path: string, method = 'GET', body?: unknown) => app.request(path, { method, headers, body });
  const create = (b: Record<string, unknown>) => req('/api/projects/TASK/issues', 'POST', { summary: '時刻', ...b });
  const patch = (k: string, b: Record<string, unknown>) => req(`/api/issues/${k}`, 'PATCH', b);
  const one = (sql: string, ...p: (string | number)[]) => sqlite.prepare(sql).get(...p) as Record<string, string | number>;
  const times = (k: string) => {
    const r = one('SELECT start_date, start_time, due_date, due_time FROM issues WHERE issue_key = ?', k);
    return [r.start_date, r.start_time, r.due_date, r.due_time];
  };
  return { DB, sqlite, req, create, patch, one, times };
}

describe('issue times', () => {
  it('rejects an inverted same-day schedule, including when a date-only edit keeps existing times', async () => {
    const { create, patch, times } = await workspace();
    const overnight = { start_date: '2026-04-09', start_time: '18:00', due_date: '2026-04-10', due_time: '09:00' };
    const key = (await create(overnight)).data.issue.issue_key;
    assert.equal((await patch(key, { due_date: overnight.start_date })).status, 400);
    assert.equal((await patch(key, { start_date: overnight.due_date })).status, 400);
    assert.deepEqual(times(key), ['2026-04-09', '18:00', '2026-04-10', '09:00']);
    assert.equal((await create({ ...overnight, due_date: overnight.start_date })).status, 400);
    assert.equal((await patch(key, { due_date: overnight.start_date, due_time: '18:00' })).status, 200);
    assert.equal((await patch(key, { start_time: '18:01' })).status, 400);
    assert.equal((await patch(key, { due_time: '' })).status, 200);
  });

  it('takes HH:MM on a real date, clears the time with its date, and leaves batch times out', async () => {
    const { req, create, patch, times, sqlite } = await workspace();
    for (const due_time of ['25:00', '9:30', '18:00:00', '18時'])
      assert.equal((await create({ due_date: '2026-12-12', due_time })).data.error.code, 'INVALID_TIME');
    for (const b of [
      { start_time: '09:30' },
      { due_date: false, due_time: '09:30' },
      { due_date: ' 2026-12-12', due_time: '09:30' },
      { due_date: '2026-02-30', due_time: '09:30' },
    ])
      assert.equal((await create(b)).data.error.code, 'TIME_WITHOUT_DATE');
    assert.equal((await create({ due_date: '2024-02-29', due_time: '09:30' })).status, 201);
    const batch = await req('/api/projects/TASK/issues/batch', 'POST', {
      issues: [{ summary: '一括', due_date: '2026-12-12', due_time: '18:00' }],
    });
    assert.equal(times(batch.data.issueKeys[0])[3], '');

    const key = (await create({ start_date: '2026-12-01', start_time: '09:30', due_date: '2026-12-12', due_time: '18:00' })).data.issue
      .issue_key as string;
    assert.equal((await patch(key, { start_date: '2026-12-02', due_date: '2026-12-13' })).status, 200);
    assert.deepEqual(times(key), ['2026-12-02', '09:30', '2026-12-13', '18:00']);
    const cleared = await patch(key, { due_date: '' });
    assert.deepEqual(times(key), ['2026-12-02', '09:30', '', '']);
    assert.deepEqual(
      cleared.data.changeLog.map((c: { label: string; old: string; new: string }) => `${c.label}:${c.old}->${c.new}`),
      ['期限日:2026-12-13->未設定', '期限時刻:18:00->未設定']
    );
    assert.equal((await patch(key, { due_time: '18:00' })).data.error.code, 'TIME_WITHOUT_DATE');
    assert.equal((await patch(key, { start_time: null })).data.issue.start_time, '');
    await patch(key, { due_date: '2026-12-20', due_time: '07:45' });
    assert.equal((await patch(key, { due_date: 0 })).status, 200);
    assert.deepEqual(times(key).slice(2), ['', '']);
    await patch(key, { due_date: '2026-12-20', due_time: '18:00' });
    for (const badDate of ['not-a-date', '2026-02-30', '2025-02-29'])
      assert.equal((await patch(key, { due_date: badDate })).data.error.code, 'TIME_WITHOUT_DATE');
    assert.deepEqual(times(key).slice(2), ['2026-12-20', '18:00']);

    // A date saved before times existed may not be a plain YYYY-MM-DD: it takes a time once it is entered again.
    sqlite.prepare("UPDATE issues SET due_date = ' 2031-05-05 ', due_time = '' WHERE issue_key = ?").run(key);
    assert.equal((await patch(key, { due_time: '18:30' })).data.error.code, 'TIME_WITHOUT_DATE');
    assert.equal((await patch(key, { due_date: '2031-05-05', due_time: '18:30' })).status, 200);
  });

  it('answers 409 only when the half of a pair that a write relies on changed after it was read', async () => {
    const { DB, create, patch, times } = await workspace();
    const race = async (init: Record<string, unknown>, held: Record<string, unknown>, between: Record<string, unknown>, status: number) => {
      const { issue_key: key } = (await create(init)).data.issue;
      const hold = holdNextIssueWrite(DB);
      const inflight = patch(key, held);
      await hold.parked;
      assert.equal((await patch(key, between)).status, 200);
      hold.release();
      assert.equal((await inflight).status, status);
      return times(key);
    };
    assert.deepEqual((await race({ due_date: '2026-12-12' }, { due_time: '09:00' }, { due_date: '' }, 409)).slice(2), ['', '']);
    assert.deepEqual((await race({ due_date: '2026-12-12' }, { due_date: 'someday' }, { due_time: '09:00' }, 409)).slice(2), [
      '2026-12-12',
      '09:00',
    ]);
    assert.deepEqual((await race({ due_date: '2026-12-12' }, { due_date: '2026-12-13' }, { due_date: '2026-12-14' }, 200)).slice(2), [
      '2026-12-13',
      '',
    ]);
    const timed = { due_date: '2026-12-12', due_time: '09:00' };
    assert.deepEqual((await race(timed, { due_date: '2026-12-13' }, { due_date: '2026-12-14' }, 200)).slice(2), ['2026-12-13', '09:00']);
    assert.deepEqual((await race(timed, { due_time: '' }, { due_date: '' }, 200)).slice(2), ['', '']);
    const bothPairs = { start_date: '2026-12-10', start_time: '08:00', due_date: '2026-12-12', due_time: '17:00' };
    assert.deepEqual(await race(bothPairs, { due_date: '2026-12-10' }, { start_time: '18:00' }, 409), [
      '2026-12-10',
      '18:00',
      '2026-12-12',
      '17:00',
    ]);
    assert.deepEqual(await race(bothPairs, { start_time: '09:00' }, { due_time: '18:00' }, 200), [
      '2026-12-10',
      '09:00',
      '2026-12-12',
      '18:00',
    ]);
  });

  it('leaves the people of an issue as they were when a write is refused for its date', async () => {
    const { DB, sqlite, create, patch, one } = await workspace();
    const { id, issue_key: key } = (await create({ due_date: '2026-12-12' })).data.issue;
    const people = () => sqlite.prepare('SELECT user_id, role FROM issue_assignees WHERE issue_id = ?').all(id);
    const hold = holdNextIssueWrite(DB);
    const inflight = patch(key, { due_time: '09:00', assignee_ids: [one('SELECT id FROM users WHERE user_id = ?', 'sato').id] });
    await hold.parked;
    assert.equal((await patch(key, { due_date: '' })).status, 200);
    hold.release();
    assert.equal((await inflight).status, 409);
    assert.deepEqual(people(), []);
  });

  it('sorts by time within a day and carries times through CSV and JSON', async () => {
    const { req, create, one, sqlite } = await workspace();
    const pid = one("SELECT id FROM projects WHERE project_key = 'TASK'").id;
    const byKey: Record<string, string> = {};
    for (const spec of ['なし||', '朝|09:30|09:30', '夕|18:45|18:45']) {
      const [name, s, d] = spec.split('|');
      byKey[
        (
          await create({ summary: `並び${name}`, start_date: '2031-05-05', start_time: s, due_date: '2031-05-05', due_time: d })
        ).data.issue.issue_key
      ] = name;
    }
    const order = (issues: { issue_key: string }[]) => issues.flatMap((i) => byKey[i.issue_key] ?? []);
    assert.deepEqual(order((await req('/api/projects/TASK/issues?sort=due_date&order=asc')).data.issues), ['朝', '夕', 'なし']);
    assert.deepEqual(order((await req('/api/projects/TASK/issues?sort=due_date&order=desc')).data.issues), ['夕', '朝', 'なし']);
    assert.deepEqual(order((await req('/api/projects/TASK/issues?sort=start_date&order=asc')).data.issues), ['なし', '朝', '夕']);
    assert.deepEqual(order((await req('/api/search/issues?count=100&sort=dueDate&order=desc')).data.issues), ['夕', '朝', 'なし']);
    assert.deepEqual(order((await req('/api/search/issues?count=100&sort=startDate&order=asc')).data.issues), ['なし', '朝', '夕']);

    await create({ summary: '往復', start_date: '2031-06-01', start_time: '08:15', due_date: '2031-06-02', due_time: '19:45' });
    const copies = () =>
      (
        sqlite.prepare("SELECT start_time, due_time, custom_fields_json FROM issues WHERE summary = '往復' ORDER BY id").all() as Record<
          string,
          string
        >[]
      )
        .slice(1)
        .map((r) => `${r.start_time}|${r.due_time}|${r.custom_fields_json}`);
    const searchCsv = await req(`/api/search/issues?projectId=${pid}&keyword=往復&format=csv`);
    const searchImp = await req('/api/projects/TASK/import/csv', 'POST', { csv: searchCsv.data });
    assert.deepEqual([searchImp.status, searchImp.data.imported, searchImp.data.warnings], [201, 1, []]);
    assert.deepEqual(copies(), ['08:15|19:45|{}']);

    // A project export puts a custom field named like a time column before the time column itself.
    const field = sqlite.prepare("INSERT INTO custom_fields (project_id, name, field_type) VALUES (?, '開始時刻', 'text')").run(pid);
    const fieldJson = JSON.stringify({ [Number(field.lastInsertRowid)]: '早番' });
    sqlite.prepare("UPDATE issues SET custom_fields_json = ? WHERE summary = '往復'").run(fieldJson);
    const projCsv = await req('/api/projects/TASK/issues?keyword=往復&format=csv');
    assert.ok(String(projCsv.data).split('\r\n')[0].endsWith(',開始時刻,開始時刻,期限時刻'));
    assert.equal((await req('/api/projects/TASK/import/csv', 'POST', { csv: projCsv.data })).data.imported, 2);
    assert.deepEqual(copies().slice(1), Array(2).fill(`08:15|19:45|${fieldJson}`));

    const edgeCsv = await req('/api/projects/TASK/import/csv', 'POST', {
      csv: '件名,期限日,Due Time\n秒つき,2026-12-12,9:30:00\n読めない,2026-12-12,09:30:99\n日付なし,,09:00\n無い日,2026-02-30,09:00',
    });
    assert.deepEqual(edgeCsv.data.warnings, [
      '期限時刻「09:30:99」は時刻として読めないため空欄にしました（1件）',
      '期限時刻「09:00」は期限日が無いため空欄にしました（2件）',
    ]);
    assert.equal(one("SELECT due_time FROM issues WHERE summary = '秒つき'").due_time, '09:30');

    const exp = await req('/api/projects/TASK/export/json');
    exp.data.issues.push({
      key_id: 999,
      summary: '不正時刻',
      start_date: '2026-02-30',
      start_time: '09:00',
      due_date: '2026-12-12',
      due_time: 'bad',
    });
    const jsonImp = await req('/api/migration/json/import', 'POST', exp.data);
    const rows = sqlite
      .prepare(
        "SELECT DISTINCT summary, start_time, due_time FROM issues WHERE project_id = ? AND summary IN ('往復', '不正時刻') ORDER BY summary"
      )
      .all(jsonImp.data.project.id) as Record<string, string>[];
    assert.deepEqual(
      rows.map((r) => `${r.summary}|${r.start_time}|${r.due_time}`),
      ['不正時刻||', '往復|08:15|19:45']
    );
  });

  it('formats ICS summaries, dashboard/gantt data, and client view dates with times', async () => {
    const { req, create, one } = await workspace();
    const { formatDateWithTime } = (await import(apiPath)) as { formatDateWithTime: (d: unknown, t: unknown) => string };
    const me = one("SELECT id FROM users WHERE user_id = 'admin'");
    const timed = (await create({ summary: '時刻あり', assignee_id: me.id, due_date: '2026-12-12', due_time: '18:00' })).data.issue;
    await create({ summary: '時刻なし', assignee_id: me.id, due_date: '2026-12-13' });

    const ics = String((await req('/api/dashboard/calendar.ics')).data).split('\r\n');
    assert.ok(ics.includes(`SUMMARY:[${timed.issue_key}] 時刻あり（期限 18:00）`) && ics.some((l) => l.endsWith('] 時刻なし')));
    const dash = (await req('/api/dashboard')).data.myIssues.find((i: { issue_key: string }) => i.issue_key === timed.issue_key);
    const gantt = (await req('/api/gantt?projects=TASK')).data.issues.find((i: { issue_key: string }) => i.issue_key === timed.issue_key);
    assert.deepEqual([dash.due_time, gantt.due_time], ['18:00', '18:00']);
    assert.equal(formatDateWithTime('2026-12-12', '18:00'), '2026/12/12 18:00');
    assert.deepEqual([formatDateWithTime('2026-12-12', ''), formatDateWithTime('', '18:00')], ['2026/12/12', '']);
  });
});
