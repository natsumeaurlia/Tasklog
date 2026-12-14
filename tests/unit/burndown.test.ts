import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function sprint(start: string, release: string) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, { '/api/projects/:key/home': homeRoute });
  sqlite.exec("UPDATE milestones SET archived = 1; UPDATE projects SET chart_enabled = 1 WHERE project_key = 'TASK'");
  const ms = sqlite
    .prepare("INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (1, 'スプリント', ?, ?) RETURNING id")
    .get(start, release) as { id: number };
  const addIssue = (key: number, createdAt: string) =>
    (
      sqlite
        .prepare(
          "INSERT INTO issues (project_id, key_id, issue_key, summary, milestone_id, created_at) VALUES (1, ?, ?, 'x', ?, ?) RETURNING id"
        )
        .get(key, `TASK-${key}`, ms.id, createdAt) as { id: number }
    ).id;
  const change = (issueId: number, at: string, from: string, to: string) =>
    sqlite
      .prepare('INSERT INTO issue_comments (issue_id, change_log_json, created_at) VALUES (?, ?, ?)')
      .run(issueId, JSON.stringify([{ field: 'status_id', label: '状態', old: from, new: to }]), at);
  const series = async () =>
    (await app.request('/api/projects/TASK/home', { headers: { 'X-API-Key': seededApiKey(sqlite, 'admin') } })).data.burndown.series;
  return { addIssue, change, series };
}

describe('burndown chart', () => {
  it('counts an issue from the day it was added, in the state of the last status change listed by each day', async () => {
    const s = await sprint('2025-01-01', '2025-01-04');
    const reopened = s.addIssue(901, '2025-01-01 09:00:00');
    s.change(reopened, '2025-01-02 10:00:00', '未対応', '完了');
    s.change(reopened, '2025-01-02 11:00:00', '完了', '処理中');
    s.change(reopened, '2025-01-03 10:00:00', '処理中', '完了');
    const closedBeforeAdded = s.addIssue(902, '2025-01-03 09:00:00');
    s.change(closedBeforeAdded, '2025-01-01 10:00:00', '未対応', '完了');
    const renamedStatus = s.addIssue(903, '2025-01-02 09:00:00');
    s.change(renamedStatus, '2025-01-02 12:00:00', '旧状態', '消えた状態');

    assert.deepEqual(await s.series(), [
      { date: '2025-01-01', remaining: 1 },
      { date: '2025-01-02', remaining: 2 },
      { date: '2025-01-03', remaining: 1 },
      { date: '2025-01-04', remaining: 1 },
    ]);
  });

  it('compares the days as strings even where year 10000 puts them out of order', async () => {
    const s = await sprint('+009999-12-30', '+010000-01-02');
    s.addIssue(901, '9999-12-31 09:00:00');

    assert.deepEqual(await s.series(), [
      { date: '9999-12-30', remaining: 0 },
      { date: '9999-12-31', remaining: 1 },
      { date: '+010000-01', remaining: 0 },
      { date: '+010000-01', remaining: 0 },
    ]);
  });
});
