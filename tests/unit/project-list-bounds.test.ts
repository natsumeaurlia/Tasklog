import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as milestonesRoute from '../../routes/api/projects/[key]/milestones/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

/** The demo space (admin; sato, suzuki and tanaka as members of TASK) behind the routes these tests call. */
async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/projects/:key/categories': categoriesRoute,
    '/api/projects/:key/home': homeRoute,
    '/api/projects/:key/milestones': milestonesRoute,
  });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  const row = <T>(sql: string, ...params: (string | number)[]) => sqlite.prepare(sql).get(...params) as T;
  const insert = (sql: string, ...params: (string | number)[]) => row<{ id: number }>(`${sql} RETURNING id`, ...params).id;
  const projectId = row<{ id: number }>("SELECT id FROM projects WHERE project_key = 'TASK'").id;
  return { app, sqlite, idOf, as, row, insert, projectId };
}

describe('milestones and the burndown', () => {
  it('stores a milestone date only as a day that exists in YYYY-MM-DD, or as no date', async () => {
    const w = await workspace();
    const add = (dates: Record<string, unknown>) =>
      w.app.request('/api/projects/TASK/milestones', { method: 'POST', headers: w.as('suzuki'), body: { name: 'x', ...dates } });
    for (const start_date of ['-100000-01-01', '2026/12/24', '2026-02-30', 'tomorrow']) {
      assert.equal((await add({ start_date })).status, 400, start_date);
      assert.equal((await add({ release_due_date: start_date })).status, 400, start_date);
    }
    const ok = await add({ start_date: '2026-12-01', release_due_date: '2026-12-24' });
    assert.equal(ok.status, 201);
    assert.deepEqual([ok.data.milestone.start_date, ok.data.milestone.release_due_date], ['2026-12-01', '2026-12-24']);
    assert.equal((await add({ start_date: '', release_due_date: null })).status, 201);
    assert.equal((await add({})).status, 201);
  });

  it('walks at most two years of days for a milestone stored with an extreme start date', async () => {
    const w = await workspace();
    w.sqlite.prepare('UPDATE milestones SET archived = 1 WHERE project_id = ?').run(w.projectId);
    const milestone = w.insert(
      "INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (?, 'old', '-100000-01-01', '2999-12-31')",
      w.projectId
    );
    w.sqlite.prepare("UPDATE issues SET milestone_id = ? WHERE issue_key = 'TASK-1'").run(milestone);
    const home = await w.app.request('/api/projects/TASK/home', { headers: w.as('suzuki') });
    assert.equal(home.status, 200);
    const series = home.data.burndown.series as { date: string }[];
    assert.equal(series.length, 731);
    assert.equal(series.at(-1)!.date, new Date().toISOString().slice(0, 10));
  });

  it('builds a guest’s burndown from public status changes only', async () => {
    const w = await workspace();
    w.sqlite.prepare('UPDATE milestones SET archived = 1 WHERE project_id = ?').run(w.projectId);
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const milestone = w.insert(
      "INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (?, 'now', ?, '2999-12-31')",
      w.projectId,
      yesterday
    );
    const status = (closed: 0 | 1) =>
      w.row<{ id: number; name: string }>(
        'SELECT id, name FROM statuses WHERE project_id = ? AND is_closed = ? ORDER BY id LIMIT 1',
        w.projectId,
        closed
      );
    const issue = w.row<{ id: number }>(
      "UPDATE issues SET milestone_id = ?, status_id = ?, created_at = ? WHERE issue_key = 'TASK-1' RETURNING id",
      milestone,
      status(1).id,
      `${yesterday} 00:00:00`
    ).id;
    const change = JSON.stringify([{ field: 'status_id', old: status(0).name, new: status(1).name }]);
    w.sqlite
      .prepare(
        'INSERT INTO issue_comments (issue_id, content, change_log_json, is_internal, created_by, created_at) VALUES (?, ?, ?, 1, ?, ?)'
      )
      .run(issue, '', change, w.idOf('admin'), `${today} 01:00:00`);
    w.sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = 'tanaka'").run();
    const remaining = async (handle: string) => {
      const home = await w.app.request('/api/projects/TASK/home', { headers: w.as(handle) });
      return (home.data.burndown.series as { remaining: number }[]).map((p) => p.remaining);
    };
    // Only the internal note says when the issue was closed, so a guest sees it closed from the start.
    assert.deepEqual(await remaining('tanaka'), [0, 0]);
    assert.deepEqual(await remaining('sato'), [1, 0]);
  });
});

describe('the milestone and category lists every project page loads', () => {
  it('bounds the length of a milestone’s name and description and of a category’s name', async () => {
    const w = await workspace();
    const post = (list: string, body: Record<string, unknown>) =>
      w.app.request(`/api/projects/TASK/${list}`, { method: 'POST', headers: w.as('suzuki'), body });
    assert.equal((await post('milestones', { name: 'm'.repeat(101) })).status, 400);
    assert.equal((await post('milestones', { name: 'x', description: 'あ'.repeat(1001) })).status, 400);
    assert.equal((await post('categories', { name: 'c'.repeat(101) })).status, 400);
    assert.equal((await post('milestones', { name: 'm'.repeat(100), description: 'あ'.repeat(1000) })).status, 201);
    assert.equal((await post('categories', { name: ` ${'c'.repeat(100)} ` })).status, 201);
  });

  it('refuses the 301st milestone or category of a project, and keeps the lists already longer', async () => {
    const w = await workspace();
    for (const [list, error, stats] of [
      ['milestones', 'マイルストーン', 'milestoneStats'],
      ['categories', 'カテゴリー', 'categoryStats'],
    ]) {
      const fill = w.sqlite.prepare(`INSERT INTO ${list} (project_id, name) VALUES (?, 'filler')`);
      const count = () => w.row<{ n: number }>(`SELECT COUNT(*) AS n FROM ${list} WHERE project_id = ?`, w.projectId).n;
      for (let i = count(); i < 299; i++) fill.run(w.projectId);
      const add = () =>
        w.app.request(`/api/projects/TASK/${list}`, { method: 'POST', headers: w.as('suzuki'), body: { name: 'one more' } });
      assert.equal((await add()).status, 201);
      const over = await add();
      assert.equal(over.status, 400);
      assert.equal(over.data.error.code, 'LIMIT_EXCEEDED');
      assert.ok(over.data.error.message.includes(error));
      assert.equal(count(), 300);

      fill.run(w.projectId);
      const home = await w.app.request('/api/projects/TASK/home', { headers: w.as('suzuki') });
      assert.equal(home.data[stats].length, 301);
    }
  });
});
