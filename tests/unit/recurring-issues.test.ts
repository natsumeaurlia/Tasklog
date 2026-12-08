import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import scheduledRecurringCron, { cron as recurringCronExpr } from '../../crons/recurring-issues.ts';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as recurringItemRoute from '../../routes/api/projects/[key]/recurring-issues/[id]/index.ts';
import * as recurringRunRoute from '../../routes/api/projects/[key]/recurring-issues/[id]/run.ts';
import * as recurringListRoute from '../../routes/api/projects/[key]/recurring-issues/index.ts';
import { runDueRecurringIssues } from '../../server/recurring.ts';
import type { Env } from '../../server/types.ts';
import { createBackgroundContext, createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function setupWorkspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });

  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });

  const taskProject = sqlite.prepare("SELECT id, project_key FROM projects WHERE project_key = 'TASK'").get() as {
    id: number;
    project_key: string;
  };
  const webProject = sqlite.prepare("SELECT id, project_key FROM projects WHERE project_key = 'WEB'").get() as {
    id: number;
    project_key: string;
  };

  // Add a space-level guest user to TASK, plus a project-level guest member to TASK.
  const spaceGuestId = (
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, avatar_color) VALUES ('guest_space', 'guest-space@example.com', 'スペースゲスト', '', 'guest', '#666') RETURNING id"
      )
      .get() as { id: number }
  ).id;
  sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')").run(taskProject.id, spaceGuestId);

  const projectGuestId = (
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, avatar_color) VALUES ('guest_proj', 'guest-proj@example.com', 'プロジェクトゲスト', '', 'member', '#777') RETURNING id"
      )
      .get() as { id: number }
  ).id;
  sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'guest')").run(taskProject.id, projectGuestId);

  // Add an outsider who does not belong to TASK.
  const outsiderId = (
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, avatar_color) VALUES ('outsider', 'outsider@example.com', '部外者', '', 'member', '#888') RETURNING id"
      )
      .get() as { id: number }
  ).id;
  sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')").run(webProject.id, outsiderId);

  const env = { DB, APP_URL: 'http://localhost:8787' } as unknown as Env;
  const app = createRouteApp(env, {
    '/api/projects/:key/recurring-issues': recurringListRoute,
    '/api/projects/:key/recurring-issues/:id': recurringItemRoute,
    '/api/projects/:key/recurring-issues/:id/run': recurringRunRoute,
  });

  return { DB, sqlite, env, app, idOf, as, taskProject, webProject, spaceGuestId, projectGuestId, outsiderId };
}

describe('recurring issues CRUD API', () => {
  it('supports create, list, update (with next_run_at recalculation), and delete for project members', async () => {
    const w = await setupWorkspace();
    const suzuki = w.as('suzuki'); // non-guest project member of TASK
    const suzukiId = w.idOf('suzuki');
    const issueType = w.sqlite.prepare('SELECT id FROM issue_types WHERE project_id = ? LIMIT 1').get(w.taskProject.id) as { id: number };
    const category = w.sqlite
      .prepare("INSERT INTO categories (project_id, name) VALUES (?, '定例') RETURNING id")
      .get(w.taskProject.id) as { id: number };
    const milestone = w.sqlite.prepare("INSERT INTO milestones (project_id, name) VALUES (?, 'Q2') RETURNING id").get(w.taskProject.id) as {
      id: number;
    };

    const emptyList = await w.app.request('/api/projects/TASK/recurring-issues', { headers: suzuki });
    assert.equal(emptyList.status, 200);
    assert.deepEqual(emptyList.data.rules, []);

    const created = await w.app.request('/api/projects/TASK/recurring-issues', {
      method: 'POST',
      headers: suzuki,
      body: {
        name: '週次ミーティング準備',
        summary_template: '[週次] {{date}} ({{weekday}}) アジェンダ準備',
        description_template: '担当 @suzuki で議事録テンプレートを用意する',
        issue_type_id: issueType.id,
        priority_id: 2,
        assignee_id: suzukiId,
        category_id: category.id,
        milestone_id: milestone.id,
        frequency: 'weekly',
        interval_value: 1,
        day_of_week: 1,
        run_hour: 9,
        timezone: 'Asia/Tokyo',
        due_offset_days: 2,
      },
    });
    assert.equal(created.status, 201);
    const rule = created.data.rule;
    assert.equal(rule.name, '週次ミーティング準備');
    assert.equal(rule.frequency, 'weekly');
    assert.equal(rule.day_of_week, 1);
    assert.equal(rule.day_of_month, null);
    assert.equal(rule.due_offset_days, 2);
    assert.equal(rule.active, 1);
    assert.equal(rule.category_name, '定例');
    assert.equal(rule.milestone_name, 'Q2');
    assert.match(rule.next_run_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // Updating non-schedule fields preserves next_run_at.
    const renamed = await w.app.request(`/api/projects/TASK/recurring-issues/${rule.id}`, {
      method: 'PATCH',
      headers: suzuki,
      body: { name: '週次定例準備 (改)' },
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.data.rule.name, '週次定例準備 (改)');
    assert.equal(renamed.data.rule.next_run_at, rule.next_run_at);

    // Updating schedule fields recomputes next_run_at and clears unused weekday/day_of_month.
    const rescheduled = await w.app.request(`/api/projects/TASK/recurring-issues/${rule.id}`, {
      method: 'PATCH',
      headers: suzuki,
      body: { frequency: 'monthly', day_of_month: 31, run_hour: 18, active: false },
    });
    assert.equal(rescheduled.status, 200);
    assert.equal(rescheduled.data.rule.frequency, 'monthly');
    assert.equal(rescheduled.data.rule.day_of_week, null);
    assert.equal(rescheduled.data.rule.day_of_month, 31);
    assert.equal(rescheduled.data.rule.active, 0);
    assert.notEqual(rescheduled.data.rule.next_run_at, rule.next_run_at);

    // Re-activating a paused rule with a stale past next_run_at recomputes next_run_at into the future.
    w.sqlite.prepare("UPDATE recurring_issues SET next_run_at = '2020-01-01 00:00:00' WHERE id = ?").run(rule.id);
    const reactivated = await w.app.request(`/api/projects/TASK/recurring-issues/${rule.id}`, {
      method: 'PATCH',
      headers: suzuki,
      body: { active: true },
    });
    assert.equal(reactivated.status, 200);
    assert.equal(reactivated.data.rule.active, 1);
    assert.ok(reactivated.data.rule.next_run_at > '2025-01-01 00:00:00');

    // Cross-project deletion is rejected with 404.
    const crossDel = await w.app.request(`/api/projects/WEB/recurring-issues/${rule.id}`, {
      method: 'DELETE',
      headers: w.as('admin'),
    });
    assert.equal(crossDel.status, 404);

    // Delete removes the rule; second delete returns 404.
    const deleted = await w.app.request(`/api/projects/TASK/recurring-issues/${rule.id}`, {
      method: 'DELETE',
      headers: suzuki,
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.data.ok, true);

    const deletedAgain = await w.app.request(`/api/projects/TASK/recurring-issues/${rule.id}`, {
      method: 'DELETE',
      headers: suzuki,
    });
    assert.equal(deletedAgain.status, 404);
  });

  it('rejects malformed payloads and cross-project references', async () => {
    const w = await setupWorkspace();
    const admin = w.as('admin');
    const webType = w.sqlite.prepare('SELECT id FROM issue_types WHERE project_id = ? LIMIT 1').get(w.webProject.id) as { id: number };

    const badBodies: Record<string, unknown>[] = [
      { name: '', summary_template: 'x', frequency: 'daily' },
      { name: 'x', summary_template: '', frequency: 'daily' },
      { name: 'x', summary_template: 'y', frequency: 'yearly' },
      { name: 'x', summary_template: 'y', frequency: 'daily', interval_value: 0 },
      { name: 'x', summary_template: 'y', frequency: 'daily', interval_value: 53 },
      { name: 'x', summary_template: 'y', frequency: 'weekly', day_of_week: 7 },
      { name: 'x', summary_template: 'y', frequency: 'monthly', day_of_month: 32 },
      { name: 'x', summary_template: 'y', frequency: 'daily', run_hour: 24 },
      { name: 'x', summary_template: 'y', frequency: 'daily', timezone: 'Not/A_Zone' },
      { name: 'x', summary_template: 'y', frequency: 'daily', due_offset_days: -1 },
      { name: 'x', summary_template: 'y', frequency: 'daily', issue_type_id: webType.id },
      { name: 'x', summary_template: 'y', frequency: 'daily', assignee_id: w.outsiderId },
    ];
    for (const body of badBodies) {
      const res = await w.app.request('/api/projects/TASK/recurring-issues', { method: 'POST', headers: admin, body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }

    // Invalid route ids return 404
    const nonDigit = await w.app.request('/api/projects/TASK/recurring-issues/abc', { method: 'DELETE', headers: admin });
    assert.equal(nonDigit.status, 404);
    const zeroId = await w.app.request('/api/projects/TASK/recurring-issues/0', { method: 'DELETE', headers: admin });
    assert.equal(zeroId.status, 404);
  });

  it('enforces guest, non-member, and unauthenticated permissions', async () => {
    const w = await setupWorkspace();
    const admin = w.as('admin');
    const created = await w.app.request('/api/projects/TASK/recurring-issues', {
      method: 'POST',
      headers: admin,
      body: { name: '権限テスト', summary_template: 'テスト {{date}}', frequency: 'daily' },
    });
    assert.equal(created.status, 201);
    const ruleId = created.data.rule.id;

    // Unauthenticated -> 401
    assert.equal((await w.app.request('/api/projects/TASK/recurring-issues')).status, 401);

    // Non-member -> 404
    assert.equal((await w.app.request('/api/projects/TASK/recurring-issues', { headers: w.as('outsider') })).status, 404);

    // Both space-level guests and project-level guests can GET (200) but are forbidden from mutating or running (403).
    for (const guestHandle of ['guest_space', 'guest_proj']) {
      const headers = w.as(guestHandle);
      const list = await w.app.request('/api/projects/TASK/recurring-issues', { headers });
      assert.equal(list.status, 200, `${guestHandle} should view`);
      assert.equal(list.data.rules.length, 1);

      const post = await w.app.request('/api/projects/TASK/recurring-issues', {
        method: 'POST',
        headers,
        body: { name: 'ゲスト作成', summary_template: 'NG', frequency: 'daily' },
      });
      assert.equal(post.status, 403, `${guestHandle} POST`);

      const patch = await w.app.request(`/api/projects/TASK/recurring-issues/${ruleId}`, {
        method: 'PATCH',
        headers,
        body: { name: 'ゲスト編集' },
      });
      assert.equal(patch.status, 403, `${guestHandle} PATCH`);

      const run = await w.app.request(`/api/projects/TASK/recurring-issues/${ruleId}/run`, { method: 'POST', headers });
      assert.equal(run.status, 403, `${guestHandle} RUN`);

      const del = await w.app.request(`/api/projects/TASK/recurring-issues/${ruleId}`, { method: 'DELETE', headers });
      assert.equal(del.status, 403, `${guestHandle} DELETE`);
    }
  });
});

describe('manual run and scheduled cron execution', () => {
  it('manual run creates an issue immediately without changing next_run_at', async () => {
    const w = await setupWorkspace();
    const suzuki = w.as('suzuki');
    const created = await w.app.request('/api/projects/TASK/recurring-issues', {
      method: 'POST',
      headers: suzuki,
      body: {
        name: '手動テストルール',
        summary_template: '手動起票 {{date}} ({{weekday}})',
        description_template: 'テスト本文 {{year}}/{{month}}/{{day}}',
        frequency: 'monthly',
        day_of_month: 15,
        run_hour: 9,
        timezone: 'Asia/Tokyo',
        due_offset_days: 3,
        priority_id: 2,
      },
    });
    assert.equal(created.status, 201);
    const originalNextRun = created.data.rule.next_run_at;
    const ruleId = created.data.rule.id;

    const run = await w.app.request(`/api/projects/TASK/recurring-issues/${ruleId}/run`, {
      method: 'POST',
      headers: suzuki,
    });
    assert.equal(run.status, 201);
    assert.match(run.data.issue.issue_key, /^TASK-\d+$/);
    assert.match(run.data.issue.summary, /^手動起票 \d{4}-\d{2}-\d{2} \([日月火水木金土]\)$/);
    assert.match(run.data.issue.due_date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(run.data.issue.priority_id, 2);
    // Schedule remains untouched; last_issue_key and last_run_at are updated.
    assert.equal(run.data.rule.next_run_at, originalNextRun);
    assert.equal(run.data.rule.last_issue_key, run.data.issue.issue_key);
    assert.ok(run.data.rule.last_run_at);
  });

  it('runDueRecurringIssues executes due rules end-to-end, chooses first open status, notifies assignee, and bounds per tick', async () => {
    const w = await setupWorkspace();
    const adminId = w.idOf('admin');
    const satoId = w.idOf('sato');

    // Insert a closed status with display_order = 0 to prove the runner selects the first OPEN status instead.
    w.sqlite
      .prepare("INSERT INTO statuses (project_id, name, color, display_order, is_closed) VALUES (?, '先頭完了', '#000', 0, 1)")
      .run(w.taskProject.id);
    const firstOpenStatus = w.sqlite
      .prepare('SELECT id FROM statuses WHERE project_id = ? AND is_closed = 0 ORDER BY display_order ASC, id ASC LIMIT 1')
      .get(w.taskProject.id) as { id: number };

    // 1) Due active rule (self-assigned to admin, mentions @sato, due_offset_days = 4)
    const dueRuleId = (
      w.sqlite
        .prepare(
          `INSERT INTO recurring_issues (
            project_id, name, summary_template, description_template,
            priority_id, assignee_id, frequency, interval_value, day_of_month, run_hour,
            timezone, due_offset_days, active, next_run_at, created_by
          ) VALUES (?, '月末締め', '[経理] {{year}}-{{month}} 締め作業 ({{date}})', '確認お願いします @sato',
                    2, ?, 'monthly', 1, 31, 9, 'Asia/Tokyo', 4, 1, '2026-01-31 00:00:00', ?) RETURNING id`
        )
        .get(w.taskProject.id, adminId, adminId) as { id: number }
    ).id;

    // 2) Paused due rule -> must NOT run
    w.sqlite
      .prepare(
        `INSERT INTO recurring_issues (
          project_id, name, summary_template, frequency, interval_value, run_hour, timezone, active, next_run_at, created_by
        ) VALUES (?, '停止中', '実行されない', 'daily', 1, 9, 'Asia/Tokyo', 0, '2026-01-31 00:00:00', ?)`
      )
      .run(w.taskProject.id, adminId);

    // 3) Future active rule -> must NOT run
    w.sqlite
      .prepare(
        `INSERT INTO recurring_issues (
          project_id, name, summary_template, frequency, interval_value, run_hour, timezone, active, next_run_at, created_by
        ) VALUES (?, '未来予定', 'まだ実行されない', 'daily', 1, 9, 'Asia/Tokyo', 1, '2026-02-01 00:00:00', ?)`
      )
      .run(w.taskProject.id, adminId);

    // 4) Two more due rules on WEB to test per-tick bounding (limit = 2)
    for (const label of ['WEB定期A', 'WEB定期B']) {
      w.sqlite
        .prepare(
          `INSERT INTO recurring_issues (
            project_id, name, summary_template, frequency, interval_value, run_hour, timezone, active, next_run_at, created_by
          ) VALUES (?, ?, ?, 'daily', 1, 9, 'Asia/Tokyo', 1, '2026-01-31 00:00:00', ?)`
        )
        .run(w.webProject.id, label, `${label} {{date}}`, adminId);
    }

    const tickNow = new Date('2026-01-31T00:00:00Z'); // 2026-01-31 09:00 JST
    const tick1 = await runDueRecurringIssues(w.DB, tickNow, { limit: 2 });
    assert.equal(tick1.checked, 2);
    assert.equal(tick1.created, 2);
    assert.equal(tick1.failed, 0);

    // Verify first rule's created issue, status, due date, activity, notifications, and Feb 28 clamped next_run_at.
    const updatedRule = w.sqlite.prepare('SELECT * FROM recurring_issues WHERE id = ?').get(dueRuleId) as {
      next_run_at: string;
      last_run_at: string;
      last_issue_key: string;
    };
    assert.equal(updatedRule.next_run_at, '2026-02-28 00:00:00');
    assert.equal(updatedRule.last_run_at, '2026-01-31 00:00:00');
    assert.match(updatedRule.last_issue_key, /^TASK-\d+$/);

    const createdIssue = w.sqlite.prepare('SELECT * FROM issues WHERE issue_key = ?').get(updatedRule.last_issue_key) as {
      id: number;
      summary: string;
      status_id: number;
      due_date: string;
      assignee_id: number;
      priority_id: number;
    };
    assert.equal(createdIssue.summary, '[経理] 2026-01 締め作業 (2026-01-31)');
    assert.equal(createdIssue.status_id, firstOpenStatus.id);
    assert.equal(createdIssue.due_date, '2026-02-04');
    assert.equal(createdIssue.assignee_id, adminId);
    assert.equal(createdIssue.priority_id, 2);

    const activity = w.sqlite.prepare('SELECT type, content_json FROM activities WHERE issue_id = ?').get(createdIssue.id) as
      { type: number; content_json: string } | undefined;
    assert.ok(activity);
    assert.equal(activity.type, 1);

    const notifiedUsers = (
      w.sqlite.prepare('SELECT user_id FROM notifications WHERE issue_id = ? ORDER BY user_id ASC').all(createdIssue.id) as {
        user_id: number;
      }[]
    ).map((r) => r.user_id);
    assert.deepEqual(
      notifiedUsers,
      [adminId, satoId].sort((a, b) => a - b)
    );

    // Second tick via the Void scheduled cron handler picks up the 3rd bounded due rule (WEB定期B) and nothing else.
    assert.equal(recurringCronExpr, '0 * * * *');
    const bg = createBackgroundContext();
    const controller = {
      cron: recurringCronExpr,
      scheduledTime: tickNow.getTime(),
      noRetry() {},
    } as unknown as ScheduledController;
    await scheduledRecurringCron(controller, w.env, {
      waitUntil: (p: Promise<unknown>) => bg.waitUntil(p),
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext);
    await bg.flush();

    const remainingDue = (
      w.sqlite.prepare("SELECT COUNT(*) AS n FROM recurring_issues WHERE active = 1 AND next_run_at <= '2026-01-31 00:00:00'").get() as {
        n: number;
      }
    ).n;
    assert.equal(remainingDue, 0);
  });

  it('keeps its hourly work going on a database that has no CLI sign-in table yet', async () => {
    // A deploy with --skip-migrations runs the new code on the schema as it was.
    const w = await setupWorkspace();
    w.sqlite.exec('DROP TABLE cli_auth_requests');
    w.sqlite.prepare("INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES ('old', 1, '2000-01-01 00:00:00')").run();
    const logged = console.error;
    console.error = () => {};
    try {
      await scheduledRecurringCron({ cron: recurringCronExpr, scheduledTime: Date.now(), noRetry() {} }, w.env, {
        waitUntil() {},
        passThroughOnException() {},
        props: {},
      } as unknown as ExecutionContext);
    } finally {
      console.error = logged;
    }
    assert.equal((w.sqlite.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE bucket_key = 'old'").get() as { n: number }).n, 0);
  });

  it('fails its hourly run when the rate limit cleanup fails, as it always did, after the CLI cleanup ran too', async () => {
    const w = await setupWorkspace();
    w.sqlite.exec('DROP TABLE rate_limits');
    w.sqlite
      .prepare("INSERT INTO cli_auth_requests (device_code_hash, user_code_hash, expires_at) VALUES ('d', 'u', '2000-01-01 00:00:00')")
      .run();
    const logged = console.error;
    console.error = () => {};
    try {
      await assert.rejects(async () => {
        await scheduledRecurringCron({ cron: recurringCronExpr, scheduledTime: Date.now(), noRetry() {} }, w.env, {
          waitUntil() {},
          passThroughOnException() {},
          props: {},
        } as unknown as ExecutionContext);
      }, /rate_limits/);
    } finally {
      console.error = logged;
    }
    assert.equal((w.sqlite.prepare('SELECT COUNT(*) AS n FROM cli_auth_requests').get() as { n: number }).n, 0);
  });
});
