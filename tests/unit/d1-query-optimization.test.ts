import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { ASSIGNED_ISSUE_IDS } from '../../server/issue-selection.ts';
import { hashPassword, sha256Hex, verifyHmacSha256 } from '../../server/auth.ts';
import type { Env } from '../../server/types.ts';
import * as bootstrapRoute from '../../routes/api/bootstrap.ts';
import * as calendarRoute from '../../routes/api/dashboard/calendar.ics.ts';
import * as dashboardRoute from '../../routes/api/dashboard/index.ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as projectIssuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import * as exportJsonRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as searchIssuesRoute from '../../routes/api/search/issues.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as issueDetailRoute from '../../routes/api/issues/[key]/index.ts';
import * as auditLogsRoute from '../../routes/api/org/audit-logs.ts';
import * as githubWebhookRoute from '../../routes/api/webhooks/github.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

function queryPlanDetails(sqlite: DatabaseSync, sql: string, ...params: SQLInputValue[]): string[] {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
  return rows.map((r) => r.detail);
}

function queryRows(sqlite: DatabaseSync, sql: string, ...params: SQLInputValue[]): Record<string, unknown>[] {
  return (sqlite.prepare(sql).all(...params) as Record<string, unknown>[]).map((r) => ({ ...r }));
}

describe('D1 query optimization & index plans', () => {
  it('uses range indexes for global cleanup and both assignment indexes for cross-project search', () => {
    const { sqlite } = createMemoryDb();
    for (const [table, column, index] of [
      ['mcp_grants', 'expires_at', 'mcp_grants_expiry'],
      ['mcp_subscriptions', 'expires_at', 'mcp_subscriptions_expiry'],
      ['mfa_challenges', 'created_at', 'idx_mfa_challenges_created'],
    ]) {
      const plan = queryPlanDetails(sqlite, `DELETE FROM ${table} WHERE ${column}<=?`, 1);
      assert.ok(
        plan.some((step) => step.includes('SEARCH ' + table) && step.includes(index)),
        plan.join('\n')
      );
    }
    const plan = queryPlanDetails(sqlite, `SELECT i.id FROM issues i WHERE i.id IN (${ASSIGNED_ISSUE_IDS})`, '[1,2]', '[1,2]');
    assert.ok(
      plan.some((step) => step.includes('SEARCH issues USING COVERING INDEX idx_issues_assignee')),
      plan.join('\n')
    );
    assert.ok(
      plan.some((step) => step.includes('SEARCH issue_assignees USING COVERING INDEX idx_issue_assignees_user')),
      plan.join('\n')
    );
    assert.ok(!plan.some((step) => /^SCAN (i|issues|issue_assignees)\b/.test(step)), plan.join('\n'));
  });

  it('keeps access, counts and pagination for both sparse and heavily assigned users', async () => {
    const { DB, sqlite } = createMemoryDb();
    sqlite.exec(`
      INSERT INTO users(id, user_id, email, name, password_hash, role) VALUES
        (1,'owner','a@example.invalid','A','h','admin'), (2,'member','b@example.invalid','B','h','member');
      INSERT INTO projects(id, project_key, name) VALUES (1,'ONE','One'),(2,'TWO','Two'),(3,'EMPTY','Empty');
      INSERT INTO project_members(project_id,user_id) VALUES (1,2),(3,2);
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<610)
      INSERT INTO issues(id,project_id,key_id,issue_key,summary,assignee_id,created_by)
        SELECT n, CASE WHEN n<=520 THEN 1 ELSE 2 END, n, 'T-'||n, 'Task '||n, 1, 1 FROM seq;
      INSERT INTO issue_assignees(issue_id,user_id,role) VALUES
        (1,1,'assignee'), (1,2,'assignee'), (2,2,'assignee'), (600,2,'assignee');
      INSERT INTO issue_assignees(issue_id,user_id,role) SELECT id,2,'reviewer' FROM issues;
      INSERT INTO issue_ball_holders(issue_id,user_id) SELECT id,2 FROM issues;
    `);
    const app = createRouteApp({ DB } as unknown as Env, { '/api/search/issues': searchIssuesRoute, '/api/projects': projectsRoute });
    const headers = { 'X-API-Key': issueApiKey(sqlite, 2) };
    const search = async (query: string) => {
      const res = await app.request('/api/search/issues?sort=key&order=asc&count=3&' + query, { headers });
      assert.equal(res.status, 200);
      return { total: res.data.total, ids: res.data.issues.map((row: { id: number }) => row.id) };
    };
    for (const query of ['assigneeId=1', 'reviewerId=2', 'ballHolderId=2', 'assigneeId=1&assigneeId=2&reviewerId=2']) {
      assert.deepEqual(await search(query + '&offset=518'), { total: 520, ids: [519, 520] });
    }
    assert.deepEqual(await search('assigneeId=2&offset=1'), { total: 2, ids: [2] });
    assert.deepEqual(await search('assigneeId=1&offset=520'), { total: 520, ids: [] });
    assert.deepEqual(await search('projectId=2&assigneeId=1'), { total: 0, ids: [] });
    assert.deepEqual(await search('projectId=1&assigneeId=2&assigneeId=none'), { total: 2, ids: [1, 2] });
    const projects = await app.request('/api/projects', { headers });
    assert.equal(projects.status, 200);
    const totals = projects.data.projects.map((p: { id: number; total_issues: number; open_issues: number }) => [
      p.id,
      p.total_issues,
      p.open_issues,
    ]);
    assert.deepEqual(totals.sort(), [
      [1, 520, 520],
      [3, 0, 0],
    ]);
  });

  it('returns ordered dashboard, calendar and gantt pages on both sides of the assignment probe', async () => {
    const { DB, sqlite } = createMemoryDb();
    sqlite.exec(`
      INSERT INTO users(id, user_id, email, name, password_hash, role) VALUES (1,'owner','a@example.invalid','A','h','admin');
      INSERT INTO projects(id, project_key, name) VALUES (1,'ONE','One');
      INSERT INTO issues(id,project_id,key_id,issue_key,summary,assignee_id,created_by,due_date,due_time) VALUES
        (1,1,3,'ONE-3','C',1,1,'2026-05-02',''),
        (2,1,1,'ONE-1','A',1,1,'2026-05-01','14:00'),
        (3,1,2,'ONE-2','B',1,1,'2026-05-01','09:00');
      UPDATE issues SET parent_issue_id=3 WHERE id=2;
      PRAGMA reverse_unordered_selects=ON;
    `);
    const app = createRouteApp({ DB } as unknown as Env, {
      '/api/dashboard': dashboardRoute,
      '/api/dashboard/calendar.ics': calendarRoute,
      '/api/gantt': ganttRoute,
    });
    const headers = { 'X-API-Key': issueApiKey(sqlite, 1) };
    async function verify() {
      const dash = await app.request('/api/dashboard?myFilter=assigned', { headers });
      assert.equal(dash.status, 200);
      assert.deepEqual(
        dash.data.myIssues.slice(0, 3).map((row: { id: number }) => row.id),
        [3, 2, 1]
      );
      assert.ok(!('updated_at' in dash.data.myIssues[0]));
      const cal = await app.request('/api/dashboard/calendar.ics', { headers });
      assert.equal(cal.status, 200);
      assert.match(cal.data, /UID:ONE-1@.*UID:ONE-2@.*UID:ONE-3@/s);
      const bars = await app.request('/api/gantt?assigneeId=me', { headers });
      assert.equal(bars.status, 200);
      assert.deepEqual(
        bars.data.issues.map((row: { id: number }) => row.id),
        [1, 3, 2]
      );
      assert.ok(!('key_id' in bars.data.issues[0]));
    }
    await verify();
    sqlite.exec(`WITH RECURSIVE seq(n) AS (VALUES(4) UNION ALL SELECT n+1 FROM seq WHERE n<510)
      INSERT INTO issues(id,project_id,key_id,issue_key,summary,assignee_id,created_by)
        SELECT n,1,n,'ONE-'||n,'Task '||n,1,1 FROM seq;`);
    await verify();
  });

  it('uses composite/covering/expression indexes instead of full scans or temp B-trees', () => {
    const { sqlite } = createMemoryDb();

    // Populate representative data so SQLite's planner evaluates index selectivity realistically.
    sqlite
      .prepare(
        "INSERT INTO users (id, user_id, email, name, password_hash, role, status) VALUES (1, 'admin', 'admin@example.com', 'Admin', 'h', 'admin', 'active'), (2, 'dev1', 'dev1@example.com', 'Dev', 'h', 'member', 'active')"
      )
      .run();
    sqlite.prepare("INSERT INTO projects (id, project_key, name, created_by) VALUES (1, 'OPT', 'Opt Project', 1)").run();
    sqlite
      .prepare("INSERT INTO statuses (id, project_id, name, display_order, is_closed) VALUES (1, 1, '未対応', 1, 0), (2, 1, '完了', 2, 1)")
      .run();
    sqlite
      .prepare(
        "INSERT INTO milestones (id, project_id, name, start_date, release_due_date) VALUES (1, 1, 'M1', '2026-12-01', '2026-12-31')"
      )
      .run();
    sqlite.prepare("INSERT INTO categories (id, project_id, name) VALUES (1, 1, 'Backend')").run();

    const insertIssue = sqlite.prepare(
      `INSERT INTO issues (project_id, key_id, issue_key, summary, status_id, milestone_id, category_id, assignee_id, created_by, due_date, created_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (let k = 1; k <= 80; k++) {
      insertIssue.run(
        k,
        `OPT-${k}`,
        `Issue ${k}`,
        k % 3 === 0 ? 2 : 1,
        k % 2 === 0 ? 1 : null,
        k % 4 === 0 ? 1 : null,
        k % 5 === 0 ? 2 : 1,
        k % 2 === 0 ? 2 : 1,
        k % 10 === 0 ? '2026-12-10' : '',
        `2026-12-01 00:00:${String(k % 60).padStart(2, '0')}`,
        `2026-12-02 00:00:${String(k % 60).padStart(2, '0')}`
      );
    }
    sqlite.prepare('INSERT INTO issue_watchers (issue_id, user_id) VALUES (1, 1), (2, 1)').run();
    const insertAudit = sqlite.prepare(
      "INSERT INTO audit_logs (actor_id, action, category, target, created_at) VALUES (?, 'test', ?, 't', ?)"
    );
    for (let a = 1; a <= 50; a++) {
      insertAudit.run(a % 2 === 0 ? 2 : 1, a % 2 === 0 ? 'auth' : 'issue', `2026-12-01 00:00:${String(a % 60).padStart(2, '0')}`);
    }
    sqlite.exec('ANALYZE;');

    const issuePlan = queryPlanDetails(sqlite, 'SELECT * FROM issues WHERE issue_key = UPPER(?)', 'opt-1');
    assert.ok(
      issuePlan.some((d) => /USING INDEX sqlite_autoindex_issues_1/.test(d)),
      `Unexpected issue lookup plan: ${issuePlan.join(' | ')}`
    );

    const createdPlan = queryPlanDetails(
      sqlite,
      'SELECT COUNT(*) as c FROM issues i LEFT JOIN statuses st ON st.id = i.status_id WHERE COALESCE(st.is_closed, 0) = 0 AND i.created_by = ?',
      1
    );
    assert.ok(
      createdPlan.some((d) => /idx_issues_created_by_status/.test(d)),
      `Unexpected createdCnt plan: ${createdPlan.join(' | ')}`
    );
    assert.ok(!createdPlan.some((d) => /SCAN i\b|SCAN issues\b/.test(d)), `createdCnt scanned issues: ${createdPlan.join(' | ')}`);

    const watchingPlan = queryPlanDetails(
      sqlite,
      'SELECT COUNT(*) as c FROM issue_watchers w JOIN issues i ON i.id = w.issue_id LEFT JOIN statuses st ON st.id = i.status_id WHERE w.user_id = ? AND COALESCE(st.is_closed, 0) = 0',
      1
    );
    assert.ok(
      watchingPlan.some((d) => /idx_issue_watchers_user/.test(d)),
      `Unexpected watchingCnt plan: ${watchingPlan.join(' | ')}`
    );

    const homeStatsPlan = queryPlanDetails(
      sqlite,
      'SELECT status_id, milestone_id, category_id, COUNT(*) as cnt FROM issues WHERE project_id = ? GROUP BY status_id, milestone_id, category_id',
      1
    );
    assert.ok(
      homeStatsPlan.some((d) => /USING COVERING INDEX idx_issues_proj_stats/.test(d)),
      `Unexpected home stats plan: ${homeStatsPlan.join(' | ')}`
    );

    const searchPagePlan = queryPlanDetails(
      sqlite,
      'SELECT i.id FROM issues i JOIN projects p ON p.id = i.project_id WHERE p.archived = 0 ORDER BY i.updated_at DESC, i.id DESC LIMIT 20 OFFSET 0'
    );
    assert.ok(
      searchPagePlan.some((d) => /idx_issues_updated_id/.test(d)),
      `Unexpected search sort plan: ${searchPagePlan.join(' | ')}`
    );
    assert.ok(
      !searchPagePlan.some((d) => /USE TEMP B-TREE FOR ORDER BY/.test(d)),
      `Search used temp B-tree: ${searchPagePlan.join(' | ')}`
    );

    const projListPagePlan = queryPlanDetails(
      sqlite,
      'SELECT i.id FROM issues i WHERE i.project_id = ? ORDER BY i.key_id DESC LIMIT 100 OFFSET 0',
      1
    );
    assert.ok(
      projListPagePlan.some((d) => /idx_issues_project_key/.test(d)),
      `Unexpected project issues plan: ${projListPagePlan.join(' | ')}`
    );
    assert.ok(
      !projListPagePlan.some((d) => /USE TEMP B-TREE FOR ORDER BY/.test(d)),
      `Project issues used temp B-tree: ${projListPagePlan.join(' | ')}`
    );

    const auditPagePlan = queryPlanDetails(sqlite, 'SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT 50 OFFSET 0');
    assert.ok(
      auditPagePlan.some((d) => /idx_audit_logs_created_id/.test(d)),
      `Unexpected audit plan: ${auditPagePlan.join(' | ')}`
    );
    assert.ok(!auditPagePlan.some((d) => /USE TEMP B-TREE FOR ORDER BY/.test(d)), `Audit used temp B-tree: ${auditPagePlan.join(' | ')}`);

    const actorsPlan = queryPlanDetails(
      sqlite,
      'SELECT id, user_id, name FROM users u WHERE EXISTS (SELECT 1 FROM audit_logs a WHERE a.actor_id = u.id) ORDER BY u.name ASC'
    );
    assert.ok(
      !actorsPlan.some((d) => /SCAN a\b|SCAN audit_logs\b/.test(d)),
      `Audit actors full-scanned audit_logs: ${actorsPlan.join(' | ')}`
    );

    const ghEventsPlan = queryPlanDetails(
      sqlite,
      'SELECT ge.* FROM github_event_issues gei JOIN github_events ge ON ge.id = gei.event_id WHERE gei.project_id = ? AND gei.issue_key = UPPER(?) ORDER BY ge.created_at DESC LIMIT 20',
      1,
      'opt-1'
    );
    assert.ok(
      !ghEventsPlan.some((d) => /SCAN ge\b|SCAN github_events\b/.test(d)),
      `Issue detail scanned github_events: ${ghEventsPlan.join(' | ')}`
    );
  });

  it('supports D1 batch() with mixed reads/writes and rolls back on failure', async () => {
    const { DB } = createMemoryDb();
    const [insRes, selRes] = await DB.batch([
      DB.prepare("INSERT INTO projects (project_key, name) VALUES ('BATCH1', 'Batch One')"),
      DB.prepare('SELECT id, project_key FROM projects WHERE project_key = ?').bind('BATCH1'),
    ]);
    assert.equal(insRes.meta.changes, 1);
    assert.equal((selRes.results[0] as { project_key: string }).project_key, 'BATCH1');

    await assert.rejects(() =>
      DB.batch([
        DB.prepare("INSERT INTO projects (project_key, name) VALUES ('BATCH_ROLLBACK', 'Should Rollback')"),
        DB.prepare('INSERT INTO non_existent_table (x) VALUES (1)'),
      ])
    );
    const rolledBack = await DB.prepare("SELECT id FROM projects WHERE project_key = 'BATCH_ROLLBACK'").first();
    assert.equal(rolledBack, null);
  });

  it('keeps Project Home zero-count stats, NULL statuses, Search dates, Middleware gates, and github_event_issues exact', async () => {
    const { DB, sqlite } = createMemoryDb();
    const pwHash = await hashPassword('TasklogPass123!');
    sqlite
      .prepare(
        "INSERT INTO users (id, user_id, email, name, password_hash, role, status) VALUES (1, 'admin', 'admin@example.com', '管理者', ?, 'admin', 'active'), (2, 'member1', 'member1@example.com', 'メンバー', ?, 'member', 'active')"
      )
      .run(pwHash, pwHash);

    const adminToken = 'session_admin_tok';
    const memberToken = 'session_member_tok';
    sqlite
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, expires_at, auth_method) VALUES (?, 1, datetime('now', '+1 day'), 'password'), (?, 2, datetime('now', '+1 day'), 'password')"
      )
      .run(await sha256Hex(adminToken), await sha256Hex(memberToken));

    sqlite.prepare("INSERT INTO projects (id, project_key, name, chart_enabled, created_by) VALUES (1, 'HOM', 'Home Proj', 1, 1)").run();
    sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (1, 1, 'admin'), (1, 2, 'member')").run();
    sqlite
      .prepare(
        "INSERT INTO statuses (id, project_id, name, display_order, is_closed) VALUES (1, 1, '未対応', 1, 0), (2, 1, '空状態', 2, 0), (3, 1, '完了', 3, 1)"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO milestones (id, project_id, name, start_date, release_due_date) VALUES (1, 1, 'M1', '2026-12-01', '2026-12-31'), (2, 1, 'M_EMPTY', '2026-12-01', '2026-12-31')"
      )
      .run();
    sqlite.prepare("INSERT INTO categories (id, project_id, name) VALUES (1, 1, 'CatA'), (2, 1, 'CatEmpty')").run();
    sqlite
      .prepare(
        `INSERT INTO issues (id, project_id, key_id, issue_key, summary, status_id, milestone_id, category_id, assignee_id, created_by, due_date, created_at, updated_at) VALUES
         (1, 1, 1, 'HOM-1', 'Open 1', 1, 1, 1, 2, 1, '2026-12-10', '2026-12-05 10:00:00', '2026-12-06 10:00:00'),
         (2, 1, 2, 'HOM-2', 'Closed 1', 3, 1, 1, 1, 1, '', '2026-12-06 11:00:00', '2026-12-07 10:00:00'),
         (3, 1, 3, 'HOM-3', 'Null status', NULL, 1, NULL, NULL, 2, '', '2026-12-07 12:00:00', '2026-12-07 12:00:00')`
      )
      .run();

    // Test migration backfill of github_event_issues from linked_issue_keys_json
    const backfillSql = fs
      .readFileSync(path.join(import.meta.dirname, '../../db/migrations/0002_d1_query_optimization.sql'), 'utf8')
      .split('INSERT OR IGNORE INTO github_event_issues')[1];
    sqlite
      .prepare(
        "INSERT INTO github_events (id, project_id, event_type, title, body, author, state, linked_issue_keys_json, created_at) VALUES (10, 1, 'push', 'Initial commit', 'HOM-1 fix', 'dev', 'pushed', '[\"HOM-1\"]', '2026-12-05 12:00:00')"
      )
      .run();
    sqlite.exec(`INSERT OR IGNORE INTO github_event_issues${backfillSql}`);

    const adminKey = issueApiKey(sqlite, 1);
    const app = createRouteApp({ DB } as unknown as Env, {
      '/api/bootstrap': bootstrapRoute,
      '/api/dashboard': dashboardRoute,
      '/api/projects/:key/home': homeRoute,
      '/api/projects/:key/issues': projectIssuesRoute,
      '/api/search/issues': searchIssuesRoute,
      '/api/issues/:key': issueDetailRoute,
      '/api/webhooks/github': githubWebhookRoute,
    });

    // 1. Project Home zero-count rows + NULL status handling
    const home = await app.request('/api/projects/HOM/home', { headers: { Cookie: `tasklog_session=${adminToken}` } });
    assert.equal(home.status, 200);
    assert.equal(home.data.statusStats.find((s: { name: string }) => s.name === '空状態').count, 0);
    const m1 = home.data.milestoneStats.find((m: { name: string }) => m.name === 'M1');
    const mEmpty = home.data.milestoneStats.find((m: { name: string }) => m.name === 'M_EMPTY');
    assert.deepEqual({ total: m1.total_count, closed: m1.closed_count }, { total: 3, closed: 1 });
    assert.deepEqual({ total: mEmpty.total_count, closed: mEmpty.closed_count }, { total: 0, closed: 0 });
    assert.equal(home.data.categoryStats.find((c: { name: string }) => c.name === 'CatEmpty').total_count, 0);
    assert.deepEqual(home.data.uncategorized, { total_count: 1, closed_count: 0 });
    assert.equal(home.data.burndown.remaining, 2);

    // The 未設定 row of the home links to `categoryId=none`, alone or with category ids.
    const listKeys = async (query: string) =>
      (
        await app.request(`/api/projects/HOM/issues?statusId=&${query}`, { headers: { Cookie: `tasklog_session=${adminToken}` } })
      ).data.issues
        .map((i: { issue_key: string }) => i.issue_key)
        .sort();
    assert.deepEqual(await listKeys('categoryId=none'), ['HOM-3']);
    assert.deepEqual(await listKeys('categoryId=1,none'), ['HOM-1', 'HOM-2', 'HOM-3']);
    assert.deepEqual(await listKeys('categoryId=2'), []);

    // 2. Search sargable date ranges + nullable sort + API key middleware path
    const searchDated = await app.request('/api/search/issues?createdSince=2026/12/06&createdUntil=2026/12/06&sort=assignee&order=asc', {
      headers: { 'X-API-Key': adminKey },
    });
    assert.equal(searchDated.status, 200);
    assert.equal(searchDated.data.total, 1);
    assert.equal(searchDated.data.issues[0].issue_key, 'HOM-2');

    // Nullable sort puts NULL due_date last even in ASC order
    const searchNullable = await app.request('/api/search/issues?sort=dueDate&order=asc', {
      headers: { 'X-API-Key': adminKey },
    });
    assert.equal(searchNullable.status, 200);
    assert.equal(searchNullable.data.issues[0].issue_key, 'HOM-1');

    // 3. Issue detail reads backfilled github_event_issues AND webhook-inserted events
    const det1 = await app.request('/api/issues/hom-1', { headers: { Cookie: `tasklog_session=${adminToken}` } });
    assert.equal(det1.status, 200);
    assert.equal(det1.data.githubEvents.length, 1);
    assert.equal(det1.data.githubEvents[0].title, 'Initial commit');

    // Simulate signed webhook push referencing HOM-2
    sqlite
      .prepare("INSERT INTO github_repos (project_id, owner, repo, webhook_secret, default_branch) VALUES (1, 'org', 'app', 'sec', 'main')")
      .run();
    const ghPayload = {
      repository: { full_name: 'org/app' },
      ref: 'refs/heads/main',
      commits: [
        {
          id: 'abc123456789',
          message: 'refs HOM-2 update',
          url: 'https://github.com/org/app/commit/abc123456789',
          author: { name: 'Dev' },
        },
      ],
    };
    const ghBody = JSON.stringify(ghPayload);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('sec'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ghBody));
    const sig = 'sha256=' + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
    assert.equal(await verifyHmacSha256('sec', ghBody, sig), true);

    const wh = await app.request('/api/webhooks/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sig },
      body: ghPayload,
    });
    assert.equal(wh.status, 200);
    assert.equal(wh.data.processed, 1);
    const det2 = await app.request('/api/issues/HOM-2', { headers: { Cookie: `tasklog_session=${adminToken}` } });
    assert.equal(det2.status, 200);
    assert.equal(det2.data.githubEvents.length, 1);
    assert.equal(det2.data.githubEvents[0].title, 'refs HOM-2 update');

    // 4. Middleware gate: forced MFA blocks password session until MFA is on, leaves API key alone, and IP block denies 403
    sqlite.prepare('UPDATE org_settings SET require_mfa = 1 WHERE id = 1').run();
    const blocked = await app.request('/api/dashboard', { headers: { Cookie: `tasklog_session=${memberToken}` } });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.error.code, 'MFA_SETUP_REQUIRED');

    const bootBlocked = await app.request('/api/bootstrap', { headers: { Cookie: `tasklog_session=${memberToken}` } });
    assert.equal(bootBlocked.status, 200);
    assert.equal(bootBlocked.data.mfaSetupRequired, true);

    const keyAllowed = await app.request('/api/dashboard', { headers: { 'X-API-Key': adminKey } });
    assert.equal(keyAllowed.status, 200);

    sqlite.prepare('UPDATE org_settings SET ip_restriction_enabled = 1, allowed_ips_json = ? WHERE id = 1').run('["203.0.113.0/24"]');
    const ipDenied = await app.request('/api/dashboard', { headers: { 'X-API-Key': adminKey, 'CF-Connecting-IP': '198.51.100.1' } });
    assert.equal(ipDenied.status, 403);
    assert.equal(ipDenied.data.error.code, 'IP_NOT_ALLOWED');
  });

  it('produces identical results to legacy SQL across edge cases (NULL status, empty dates, midnight boundaries, self-relations)', async () => {
    const { DB, sqlite } = createMemoryDb();
    sqlite
      .prepare(
        "INSERT INTO users (id, user_id, email, name, password_hash, role, status) VALUES (1, 'admin', 'admin@example.com', '管理者', 'h', 'admin', 'active'), (2, 'mem', 'mem@example.com', '一般', 'h', 'member', 'active'), (3, 'other', 'other@example.com', '他者', 'h', 'member', 'active')"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO projects (id, project_key, name, chart_enabled, wiki_enabled, created_by) VALUES (1, 'EQ1', 'Eq One', 1, 1, 1), (2, 'EQ2', 'Eq Two', 1, 1, 3), (3, 'ARC', 'Archived', 1, 1, 1)"
      )
      .run();
    sqlite.prepare('UPDATE projects SET archived = 1 WHERE id = 3').run();
    sqlite
      .prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (1, 1, 'admin'), (1, 2, 'member'), (2, 3, 'member')")
      .run();
    sqlite
      .prepare(
        "INSERT INTO statuses (id, project_id, name, display_order, is_closed) VALUES (1, 1, '未対応', 1, 0), (2, 1, '空状態', 2, 0), (3, 1, '完了', 3, 1), (4, 2, '未対応', 1, 0)"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO milestones (id, project_id, name, start_date, release_due_date) VALUES (1, 1, 'M1', '2026-12-01', '2026-12-31'), (2, 1, 'M_ZERO', '2026-12-01', '2026-12-31')"
      )
      .run();
    sqlite.prepare("INSERT INTO categories (id, project_id, name) VALUES (1, 1, 'C1'), (2, 1, 'C_ZERO')").run();

    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

    sqlite
      .prepare(
        `INSERT INTO issues (id, project_id, key_id, issue_key, parent_issue_id, summary, status_id, priority_id, assignee_id, category_id, milestone_id, start_date, due_date, created_by, created_at, updated_at) VALUES
         (1, 1, 1, 'EQ1-1', NULL, 'Midnight start', 1, 2, 2, 1, 1, '2026-12-01', ?, 1, '2026-12-06 00:00:00', '2026-12-06 23:59:59'),
         (2, 1, 2, 'EQ1-2', 1, 'Null status & empty due', NULL, 3, 2, NULL, 1, '', '', 2, '2026-12-06 23:59:59', '2026-12-06 00:00:00'),
         (3, 1, 3, 'EQ1-3', 1, 'Closed & overdue ignored', 3, 4, 2, 1, 1, ?, ?, 1, '2026-12-07 00:00:00', '2026-12-07 12:00:00'),
         (4, 1, 4, 'EQ1-4', NULL, 'Due tomorrow', 1, 3, 2, NULL, NULL, '', ?, 1, '2026-12-05 12:00:00', '2026-12-05 12:00:00'),
         (5, 2, 1, 'EQ2-1', NULL, 'Secret proj', 4, 2, 3, NULL, NULL, '', ?, 3, '2026-12-06 10:00:00', '2026-12-06 10:00:00'),
         (6, 3, 1, 'ARC-1', NULL, 'Archived proj', NULL, 3, 2, NULL, NULL, '', ?, 1, '2026-12-06 10:00:00', '2026-12-06 10:00:00')`
      )
      .run(today, yesterday, yesterday, tomorrow, yesterday, tomorrow);

    sqlite.prepare('INSERT INTO issue_watchers (issue_id, user_id) VALUES (1, 2), (2, 2), (5, 2)').run();
    sqlite
      .prepare("INSERT INTO attachments (project_id, issue_id, filename, size_bytes) VALUES (1, 1, 'a.png', 100), (1, 1, 'b.png', 200)")
      .run();
    sqlite
      .prepare(
        "INSERT INTO wikis (project_id, name, content, tags_json, created_by, updated_by) VALUES (1, 'Home', 'Hello world', '[\"doc\",\"spec\"]', 1, 1), (1, 'Alpha', 'Other', '[\"doc\"]', 1, 1)"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO issue_relations (id, issue_id, related_issue_id, relation_type) VALUES (1, 1, 2, 'relates'), (2, 4, 1, 'blocks'), (3, 1, 1, 'relates')"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO audit_logs (actor_id, actor_name, action, category, target, created_at) VALUES (2, '一般', 'x', 'issue', 'EQ1-1', '2026-12-06 00:00:00')"
      )
      .run();

    const adminKey = issueApiKey(sqlite, 1);
    const memberKey = issueApiKey(sqlite, 2);
    const app = createRouteApp({ DB } as unknown as Env, {
      '/api/dashboard': dashboardRoute,
      '/api/projects': projectsRoute,
      '/api/projects/:key/home': homeRoute,
      '/api/projects/:key/issues': projectIssuesRoute,
      '/api/projects/:key/wikis': wikisRoute,
      '/api/projects/:key/export/json': exportJsonRoute,
      '/api/search/issues': searchIssuesRoute,
      '/api/gantt': ganttRoute,
      '/api/issues/:key': issueDetailRoute,
      '/api/org/audit-logs': auditLogsRoute,
    });

    // Projects list counts match direct reference SQL for admin
    const projAdmin = await app.request('/api/projects', { headers: { 'X-API-Key': adminKey } });
    const refProjAdmin = queryRows(
      sqlite,
      `SELECT p.project_key,
              (SELECT COUNT(*) FROM issues i LEFT JOIN statuses s ON s.id = i.status_id WHERE i.project_id = p.id AND COALESCE(s.is_closed, 0) = 0) AS open_issues,
              (SELECT COUNT(*) FROM issues i WHERE i.project_id = p.id) AS total_issues
       FROM projects p LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = 1
       WHERE p.archived = 0 ORDER BY COALESCE(pm.pinned, 0) DESC, p.created_at ASC`
    );
    assert.deepEqual(
      projAdmin.data.projects.map((p: { project_key: string; open_issues: number; total_issues: number }) => ({
        project_key: p.project_key,
        open_issues: p.open_issues,
        total_issues: p.total_issues,
      })),
      refProjAdmin
    );

    // Dashboard counts and myFilter=watching match reference SQL for member (user 2)
    for (const mf of ['assigned', 'created', 'watching']) {
      const dash = await app.request(`/api/dashboard?myFilter=${mf}&tz=0`, { headers: { 'X-API-Key': memberKey } });
      assert.equal(dash.status, 200);
      const visSql = 'i.project_id IN (SELECT project_id FROM project_members WHERE user_id = 2)';
      const mfSql =
        mf === 'assigned'
          ? 'i.assignee_id = 2'
          : mf === 'created'
            ? 'i.created_by = 2'
            : 'EXISTS (SELECT 1 FROM issue_watchers w WHERE w.issue_id = i.id AND w.user_id = 2)';
      const legacyDue = sqlite
        .prepare(
          `SELECT COUNT(*) AS cnt,
                  SUM(CASE WHEN i.due_date != '' AND i.due_date >= ? AND i.due_date <= ? THEN 1 ELSE 0 END) AS due4days,
                  SUM(CASE WHEN i.due_date = ? THEN 1 ELSE 0 END) AS dueToday,
                  SUM(CASE WHEN i.due_date != '' AND i.due_date < ? THEN 1 ELSE 0 END) AS overdue
           FROM issues i LEFT JOIN statuses st ON st.id = i.status_id
           WHERE COALESCE(st.is_closed, 0) = 0 AND ${visSql} AND ${mfSql}`
        )
        .get(today, new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10), today, today) as Record<string, number | null>;
      assert.equal(dash.data.counts[mf], legacyDue.cnt || 0);
      assert.equal(dash.data.counts.due4days, Number(legacyDue.due4days || 0));
      assert.equal(dash.data.counts.dueToday, Number(legacyDue.dueToday || 0));
      assert.equal(dash.data.counts.overdue, Number(legacyDue.overdue || 0));
    }

    // Project Home stats match direct GROUP BY reference SQL (EQ1)
    const home = await app.request('/api/projects/EQ1/home', { headers: { 'X-API-Key': adminKey } });
    assert.deepEqual(
      home.data.statusStats.map((s: { name: string; count: number }) => ({ name: s.name, count: s.count })),
      queryRows(
        sqlite,
        'SELECT s.name, COUNT(i.id) AS count FROM statuses s LEFT JOIN issues i ON i.status_id = s.id AND i.project_id = s.project_id WHERE s.project_id = 1 GROUP BY s.id ORDER BY s.display_order ASC'
      )
    );
    assert.deepEqual(
      home.data.milestoneStats.map((m: { name: string; total_count: number; closed_count: number }) => ({
        name: m.name,
        total_count: m.total_count,
        closed_count: m.closed_count,
      })),
      queryRows(
        sqlite,
        'SELECT m.name, COUNT(i.id) AS total_count, SUM(CASE WHEN COALESCE(s.is_closed, 0) = 1 THEN 1 ELSE 0 END) AS closed_count FROM milestones m LEFT JOIN issues i ON i.milestone_id = m.id LEFT JOIN statuses s ON s.id = i.status_id WHERE m.project_id = 1 AND m.archived = 0 GROUP BY m.id ORDER BY m.release_due_date ASC, m.id ASC'
      )
    );
    assert.deepEqual(
      home.data.categoryStats.map((c: { name: string; total_count: number; closed_count: number }) => ({
        name: c.name,
        total_count: c.total_count,
        closed_count: c.closed_count,
      })),
      queryRows(
        sqlite,
        'SELECT c.name, COUNT(i.id) AS total_count, SUM(CASE WHEN COALESCE(s.is_closed, 0) = 1 THEN 1 ELSE 0 END) AS closed_count FROM categories c LEFT JOIN issues i ON i.category_id = c.id LEFT JOIN statuses s ON s.id = i.status_id WHERE c.project_id = 1 GROUP BY c.id ORDER BY c.name ASC'
      )
    );

    // Search date boundaries (createdSince/createdUntil across 23:59:59 & 00:00:00) + attachment sort + CSV match reference SQL
    const searchBoundary = await app.request('/api/search/issues?createdSince=2026/12/06&createdUntil=2026/12/06&sort=dueDate&order=asc', {
      headers: { 'X-API-Key': memberKey },
    });
    const legacyBoundary = sqlite
      .prepare(
        `SELECT i.issue_key FROM issues i JOIN projects p ON p.id = i.project_id
         WHERE p.archived = 0 AND i.project_id IN (SELECT project_id FROM project_members WHERE user_id = 2)
           AND substr(i.created_at, 1, 10) >= '2026-12-06' AND substr(i.created_at, 1, 10) <= '2026-12-06'
         ORDER BY (NULLIF(i.due_date, '')) IS NULL, NULLIF(i.due_date, '') ASC, i.id ASC`
      )
      .all() as { issue_key: string }[];
    assert.deepEqual(
      searchBoundary.data.issues.map((i: { issue_key: string }) => i.issue_key),
      legacyBoundary.map((i) => i.issue_key)
    );

    const searchAtt = await app.request('/api/search/issues?sort=attachment&order=desc', { headers: { 'X-API-Key': adminKey } });
    assert.equal(searchAtt.data.issues[0].issue_key, 'EQ1-1');
    assert.equal(searchAtt.data.issues[0].attachment_count, 2);

    const searchCsv = await app.request('/api/search/issues?projectId=1&format=csv', { headers: { 'X-API-Key': adminKey } });
    assert.equal(searchCsv.status, 200);
    assert.ok((searchCsv.data as string).includes('EQ1-1'));

    // Self-relation deduplication: UNION ALL with r.issue_id != r.related_issue_id matches single-pass OR
    const det = await app.request('/api/issues/EQ1-1', { headers: { 'X-API-Key': adminKey } });
    assert.deepEqual(det.data.relations.map((r: { relation_id: number }) => r.relation_id).sort(), [1, 2, 3]);

    // Audit actors + logs
    const audit = await app.request('/api/org/audit-logs', { headers: { 'X-API-Key': adminKey } });
    assert.deepEqual(
      audit.data.actors.map((a: { id: number }) => a.id),
      [2]
    );

    // Wikis tag counts without filter vs with filter match
    const wikiAll = await app.request('/api/projects/EQ1/wikis', { headers: { 'X-API-Key': adminKey } });
    const wikiFiltered = await app.request('/api/projects/EQ1/wikis?q=Hello', { headers: { 'X-API-Key': adminKey } });
    assert.deepEqual(wikiAll.data.tags, wikiFiltered.data.tags);

    // Gantt child_count + dated/undated exact match
    const gantt = await app.request('/api/gantt?projects=EQ1', { headers: { 'X-API-Key': adminKey } });
    assert.equal(gantt.data.datedCount, 3);
    assert.equal(gantt.data.undatedCount, 1);
    assert.equal(gantt.data.issues.find((i: { issue_key: string }) => i.issue_key === 'EQ1-1').child_count, 2);

    // Export JSON users list exact
    const exp = await app.request('/api/projects/EQ1/export/json', { headers: { 'X-API-Key': adminKey } });
    assert.deepEqual(exp.data.users.map((u: { name: string }) => u.name).sort(), ['一般', '管理者']);
  });
});
