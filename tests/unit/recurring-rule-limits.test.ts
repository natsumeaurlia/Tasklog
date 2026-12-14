import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as recurringRuleRoute from '../../routes/api/projects/[key]/recurring-issues/[id]/index.ts';
import * as recurringRoute from '../../routes/api/projects/[key]/recurring-issues/index.ts';
import { runDueRecurringIssues } from '../../server/recurring.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB } as unknown as Env, {
    '/api/projects/:key/recurring-issues': recurringRoute,
    '/api/projects/:key/recurring-issues/:id': recurringRuleRoute,
  });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  const admin = as('admin');
  const create = () =>
    app.request('/api/projects/TASK/recurring-issues', {
      method: 'POST',
      headers: admin,
      body: { name: '週次', summary_template: '週次レポート', frequency: 'daily', run_hour: 9 },
    });
  const insertDue = sqlite.prepare(
    `INSERT INTO recurring_issues (project_id, name, summary_template, frequency, run_hour, timezone, active, next_run_at, created_at, updated_at)
     SELECT id, 'r', ?, 'daily', 9, 'Asia/Tokyo', 1, ?, datetime('now'), datetime('now') FROM projects WHERE project_key = ?`
  );
  const due = (projectKey: string, summary: string, nextRunAt = '2000-01-01 00:00:00') => insertDue.run(summary, nextRunAt, projectKey);
  return { DB, sqlite, app, idOf, as, create, due };
}

describe('recurring rules', () => {
  it('create their issues in the name of whoever last changed them, and stop at 100 per project', async () => {
    const w = await workspace();
    const kept = (await w.create()).data.rule.id as number;
    const created = await w.create();
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const ruleId = created.data.rule.id as number;
    const edited = await w.app.request(`/api/projects/TASK/recurring-issues/${ruleId}`, {
      method: 'PATCH',
      headers: w.as('sato'),
      body: { description_template: '書き換えた本文' },
    });
    assert.equal(edited.status, 200);
    assert.deepEqual([created.data.rule.updated_by, edited.data.rule.updated_by], [null, w.idOf('sato')]);
    w.sqlite.prepare("UPDATE recurring_issues SET next_run_at = '2000-01-01 00:00:00'").run();
    await runDueRecurringIssues(w.DB, new Date());
    const creatorOf = (id: number) =>
      (
        w.sqlite
          .prepare('SELECT i.created_by FROM issues i JOIN recurring_issues r ON r.last_issue_key = i.issue_key WHERE r.id = ?')
          .get(id) as { created_by: number }
      ).created_by;
    assert.equal(creatorOf(ruleId), w.idOf('sato'));
    assert.equal(creatorOf(kept), w.idOf('admin'));

    for (let n = 2; n < 100; n++) assert.equal((await w.create()).status, 201);
    const over = await w.create();
    assert.deepEqual([over.status, over.data.error.code], [400, 'LIMIT_EXCEEDED']);
  });

  it('take at most 10 rules of one project per tick, so other projects are not held up', async () => {
    const w = await workspace();
    for (let n = 0; n < 60; n++) w.due('TASK', `flood ${n}`);
    w.due('WEB', 'web rule', '2000-01-02 00:00:00');
    const tick = await runDueRecurringIssues(w.DB, new Date());
    assert.ok(w.sqlite.prepare("SELECT 1 FROM issues WHERE summary = 'web rule'").get() !== undefined);
    assert.equal(tick.created, 11);
  });

  it('keep running and stay editable in a project that already has more than 100, which only refuses another one', async () => {
    const w = await workspace();
    for (let n = 0; n < 105; n++) w.due('TASK', `old ${n}`);
    const over = await w.create();
    assert.deepEqual([over.status, over.data.error.code], [400, 'LIMIT_EXCEEDED']);
    const { id } = w.sqlite.prepare("SELECT id FROM recurring_issues WHERE summary_template = 'old 0'").get() as { id: number };
    const edited = await w.app.request(`/api/projects/TASK/recurring-issues/${id}`, {
      method: 'PATCH',
      headers: w.as('sato'),
      body: { name: '書き換え' },
    });
    assert.equal(edited.status, 200);
    assert.equal((await runDueRecurringIssues(w.DB, new Date())).created, 10);
  });
});
