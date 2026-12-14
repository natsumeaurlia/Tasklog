import { afterEach, beforeEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createEmailTestHarness } from 'void/email/testing';
import type { EmailTestHarness } from 'void/email/testing';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as dashboardRoute from '../../routes/api/dashboard/index.ts';
import * as ballRoute from '../../routes/api/issues/[key]/ball.ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as searchIssuesRoute from '../../routes/api/search/issues.ts';
import { hydrateIssuesWithPeople } from '../../server/assignees.ts';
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
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/ball': ballRoute,
      '/api/issues/:key/comments': commentsRoute,
      '/api/dashboard': dashboardRoute,
      '/api/search/issues': searchIssuesRoute,
    },
    { origin: ORIGIN }
  );
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const userId = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  return { DB, sqlite, app, as, userId };
}

describe('multi-assignees, reviewers, and explicit ball holder', () => {
  let inbox: EmailTestHarness;
  beforeEach(() => {
    inbox = createEmailTestHarness();
  });
  afterEach(() => inbox.dispose());

  it('syncs assignee_ids with issues.assignee_id bidirectionally and supports reviewers and ball holder on create and update', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const admin = as('admin');
    const adminId = userId('admin');
    const satoId = userId('sato');
    const suzukiId = userId('suzuki');
    const tanakaId = userId('tanaka');

    // Create with multiple assignees, reviewers, and explicit ball holder
    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: {
        summary: '複数担当と確認者つき課題',
        assignee_ids: [satoId, suzukiId, satoId],
        reviewer_ids: [tanakaId],
        ball_holder_id: tanakaId,
      },
    });
    assert.equal(created.status, 201);
    const key = created.data.issue.issue_key;
    assert.equal(created.data.issue.assignee_id, satoId);
    assert.deepEqual(created.data.issue.assignee_ids, [satoId, suzukiId]);
    assert.deepEqual(created.data.issue.reviewer_ids, [tanakaId]);
    assert.equal(created.data.issue.ball_holder_id, tanakaId);
    assert.equal(created.data.issue.ball_holder_name, '田中 彩花');
    assert.deepEqual(
      created.data.issue.assignees.map((u: { id: number; user_id: string }) => [u.id, u.user_id]),
      [
        [satoId, 'sato'],
        [suzukiId, 'suzuki'],
      ]
    );
    assert.deepEqual(
      created.data.issue.reviewers.map((u: { id: number; user_id: string }) => [u.id, u.user_id]),
      [[tanakaId, 'tanaka']]
    );

    // Issue detail hydrates assignees, reviewers, and ball holder
    const detail = await app.request(`/api/issues/${key}`, { headers: admin });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.data.issue.assignee_ids, [satoId, suzukiId]);
    assert.deepEqual(detail.data.issue.reviewer_ids, [tanakaId]);
    assert.equal(detail.data.issue.ball_holder_id, tanakaId);

    // Single assignee_id update replaces issue_assignees and keeps issues.assignee_id synced
    const singleUpdate = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: admin,
      body: { assignee_id: suzukiId },
    });
    assert.equal(singleUpdate.status, 200);
    assert.equal(singleUpdate.data.issue.assignee_id, suzukiId);
    assert.deepEqual(singleUpdate.data.issue.assignee_ids, [suzukiId]);
    const dbAssigneeRows = sqlite
      .prepare("SELECT user_id FROM issue_assignees WHERE issue_id = ? AND role = 'assignee' ORDER BY rowid ASC")
      .all(created.data.issue.id) as { user_id: number }[];
    assert.deepEqual(
      dbAssigneeRows.map((r) => r.user_id),
      [suzukiId]
    );
    assert.deepEqual(singleUpdate.data.changeLog, [
      { field: 'assignee_id', label: '担当者', old: '佐藤 美咲, 鈴木 健太', new: '鈴木 健太' },
    ]);

    // Multi-assignee update changes primary assignee, adds reviewers, and updates ball holder
    const multiUpdate = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: admin,
      body: {
        assignee_ids: [adminId, satoId],
        reviewer_ids: [suzukiId, tanakaId],
        ball_holder_id: satoId,
      },
    });
    assert.equal(multiUpdate.status, 200);
    assert.equal(multiUpdate.data.issue.assignee_id, adminId);
    assert.deepEqual(multiUpdate.data.issue.assignee_ids, [adminId, satoId]);
    assert.deepEqual(multiUpdate.data.issue.reviewer_ids, [suzukiId, tanakaId]);
    assert.equal(multiUpdate.data.issue.ball_holder_id, satoId);
    assert.equal(multiUpdate.data.changeLog.length, 3);

    // Clearing assignees via empty array sets issues.assignee_id = null and empties rows
    const cleared = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: admin,
      body: { assignee_ids: [], reviewer_ids: [], ball_holder_id: null },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.issue.assignee_id, null);
    assert.deepEqual(cleared.data.issue.assignee_ids, []);
    assert.deepEqual(cleared.data.issue.reviewer_ids, []);
    assert.equal(cleared.data.issue.ball_holder_id, null);

    // No-op update records no comment
    const noop = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: admin,
      body: { assignee_ids: [], reviewer_ids: [], ball_holder_id: null },
    });
    assert.equal(noop.status, 200);
    assert.equal(noop.data.commentId, null);

    // Comment endpoint preserves and updates multi-assignees, reviewers, and ball holder
    const commented = await app.request(`/api/issues/${key}/comments`, {
      method: 'POST',
      headers: admin,
      body: {
        content: 'レビュー依頼します',
        assignee_ids: [satoId, suzukiId],
        reviewer_ids: [tanakaId],
        ball_holder_id: tanakaId,
      },
    });
    assert.equal(commented.status, 200);
    assert.deepEqual(commented.data.issue.assignee_ids, [satoId, suzukiId]);
    assert.deepEqual(commented.data.issue.reviewer_ids, [tanakaId]);
    assert.equal(commented.data.issue.ball_holder_id, tanakaId);
  });

  it('supports 1-click ball pass via PATCH /api/issues/:key/ball with activity, change log, notification, and audit log', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const admin = as('admin');
    const satoId = userId('sato');
    const suzukiId = userId('suzuki');

    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: 'ボール受け渡しテスト', assignee_ids: [satoId] },
    });
    const key = created.data.issue.issue_key;
    const issueId = created.data.issue.id;
    inbox.clear();

    // Missing field returns 400
    const missing = await app.request(`/api/issues/${key}/ball`, { method: 'PATCH', headers: admin, body: {} });
    assert.equal(missing.status, 400);

    // Pass ball to suzuki
    const passed = await app.request(`/api/issues/${key}/ball`, {
      method: 'PATCH',
      headers: admin,
      body: { ball_holder_id: suzukiId },
    });
    assert.equal(passed.status, 200);
    assert.equal(passed.data.ball_holder_id, suzukiId);
    assert.equal(passed.data.ball_holder_name, '鈴木 健太');
    assert.ok(passed.data.commentId !== null);
    assert.deepEqual(passed.data.changeLog, [{ field: 'ball_holder_id', label: 'ボール持ち', old: '未設定', new: '鈴木 健太' }]);

    // Verify notification with reason = 'ball' and email delivery
    const notif = sqlite
      .prepare("SELECT reason, sender_id FROM notifications WHERE issue_id = ? AND user_id = ? AND reason = 'ball'")
      .get(issueId, suzukiId) as { reason: string; sender_id: number } | undefined;
    assert.equal(notif?.reason, 'ball');
    assert.ok(inbox.messages.some((m) => m.to[0].email === 'suzuki@tasklog.example' && (m.text ?? '').includes('ボールを渡しました')));

    // Verify activity recorded
    const act = sqlite
      .prepare('SELECT type, content_json FROM activities WHERE issue_id = ? AND comment_id = ?')
      .get(issueId, passed.data.commentId) as { type: number; content_json: string } | undefined;
    assert.ok(act);
    assert.equal(act.type, 2);
    assert.equal(JSON.parse(act.content_json).change_log[0].field, 'ball_holder_id');

    // Verify audit log recorded
    const audit = sqlite.prepare("SELECT action, target FROM audit_logs WHERE action = 'ボール持ちを変更' AND target = ?").get(key) as
      { action: string; target: string } | undefined;
    assert.deepEqual(audit ? { ...audit } : null, { action: 'ボール持ちを変更', target: key });

    // Repeating same ball holder is a no-op
    inbox.clear();
    const repeat = await app.request(`/api/issues/${key}/ball`, {
      method: 'PATCH',
      headers: admin,
      body: { ball_holder_id: suzukiId },
    });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.commentId, null);
    assert.equal(inbox.messages.length, 0);

    // Clearing ball holder works
    const cleared = await app.request(`/api/issues/${key}/ball`, {
      method: 'PATCH',
      headers: admin,
      body: { ball_holder_id: null },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.ball_holder_id, null);
    assert.deepEqual(cleared.data.changeLog, [{ field: 'ball_holder_id', label: 'ボール持ち', old: '鈴木 健太', new: '未設定' }]);
  });

  it('rejects non-members for assignees, reviewers, and ball holder while allowing space admins', async () => {
    const { app, as, userId } = await workspace();
    const admin = as('admin');
    const adminId = userId('admin');
    const satoId = userId('sato');
    const suzukiId = userId('suzuki'); // suzuki is NOT a member of WEB

    const badAssignee = await app.request('/api/projects/WEB/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '非メンバー担当', assignee_ids: [satoId, suzukiId] },
    });
    assert.equal(badAssignee.status, 400);
    assert.equal(badAssignee.data.error.message, '担当者にはこのプロジェクトのメンバーを指定してください');

    const badReviewer = await app.request('/api/projects/WEB/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '非メンバー確認者', reviewer_ids: [suzukiId] },
    });
    assert.equal(badReviewer.status, 400);
    assert.equal(badReviewer.data.error.message, '確認者にはこのプロジェクトのメンバーを指定してください');

    const badBall = await app.request('/api/projects/WEB/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '非メンバーボール', ball_holder_id: suzukiId },
    });
    assert.equal(badBall.status, 400);
    assert.equal(badBall.data.error.message, 'ボール持ちにはこのプロジェクトのメンバーを指定してください');

    // Space admin is allowed even on projects without explicit membership, and valid member passes
    const valid = await app.request('/api/projects/WEB/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '有効メンバー', assignee_ids: [satoId, adminId], reviewer_ids: [adminId], ball_holder_id: adminId },
    });
    assert.equal(valid.status, 201);
    const webKey = valid.data.issue.issue_key;

    // Non-member rejected on PATCH and PATCH /ball
    const patchBadReviewer = await app.request(`/api/issues/${webKey}`, {
      method: 'PATCH',
      headers: admin,
      body: { reviewer_ids: [suzukiId] },
    });
    assert.equal(patchBadReviewer.status, 400);

    const passBadBall = await app.request(`/api/issues/${webKey}/ball`, {
      method: 'PATCH',
      headers: admin,
      body: { ball_holder_id: suzukiId },
    });
    assert.equal(passBadBall.status, 400);

    // Non-member cannot call PATCH /ball on an issue they cannot access
    const forbidden = await app.request(`/api/issues/${webKey}/ball`, {
      method: 'PATCH',
      headers: as('suzuki'),
      body: { ball_holder_id: satoId },
    });
    assert.equal(forbidden.status, 404);
  });

  it('surfaces secondary assignees, reviewers, and ball holders on dashboard, issue list, and cross-project search', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const admin = as('admin');
    const satoId = userId('sato');
    const suzukiId = userId('suzuki');
    const tanakaId = userId('tanaka');
    const today = new Date().toISOString().slice(0, 10);

    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: {
        summary: 'ダッシュボード可視性テスト',
        assignee_ids: [satoId, suzukiId],
        reviewer_ids: [tanakaId],
        ball_holder_id: tanakaId,
        due_date: today,
      },
    });
    assert.equal(created.status, 201);
    const key = created.data.issue.issue_key;

    // Secondary assignee (suzuki) sees the issue in dashboard myFilter=assigned
    const suzukiDash = await app.request('/api/dashboard?myFilter=assigned', { headers: as('suzuki') });
    assert.equal(suzukiDash.status, 200);
    const suzukiHit = suzukiDash.data.myIssues.find((i: { issue_key: string }) => i.issue_key === key);
    assert.ok(suzukiHit, 'Secondary assignee should see issue on dashboard');
    assert.deepEqual(suzukiHit.assignee_ids, [satoId, suzukiId]);
    assert.equal(suzukiHit.ball_holder_id, tanakaId);

    // Reviewer and ball holder (tanaka) sees counts and filtered lists for reviewing and ball_holder
    const tanakaReviewDash = await app.request('/api/dashboard?myFilter=reviewing', { headers: as('tanaka') });
    assert.equal(tanakaReviewDash.status, 200);
    assert.equal(tanakaReviewDash.data.reviewCount, 1);
    assert.equal(tanakaReviewDash.data.ballCount, 1);
    assert.equal(tanakaReviewDash.data.counts.reviewing, 1);
    assert.equal(tanakaReviewDash.data.counts.ball_holder, 1);
    assert.equal(tanakaReviewDash.data.counts.dueToday, 1);
    assert.deepEqual(
      tanakaReviewDash.data.myIssues.map((i: { issue_key: string }) => i.issue_key),
      [key]
    );

    const tanakaBallDash = await app.request('/api/dashboard?myFilter=ball_holder', { headers: as('tanaka') });
    assert.equal(tanakaBallDash.status, 200);
    assert.deepEqual(
      tanakaBallDash.data.myIssues.map((i: { issue_key: string }) => i.issue_key),
      [key]
    );
    assert.equal(tanakaBallDash.data.myIssues[0].ball_holder_name, '田中 彩花');

    // Closed issues are excluded from reviewing and ball_holder counts
    const closedStatus = sqlite
      .prepare("SELECT id FROM statuses WHERE project_id = (SELECT id FROM projects WHERE project_key = 'TASK') AND is_closed = 1 LIMIT 1")
      .get() as { id: number };
    const closedCreated = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '完了済み確認課題', status_id: closedStatus.id, reviewer_ids: [tanakaId], ball_holder_id: tanakaId },
    });
    assert.equal(closedCreated.status, 201);
    const tanakaAfterClosed = await app.request('/api/dashboard?myFilter=reviewing', { headers: as('tanaka') });
    assert.equal(tanakaAfterClosed.data.reviewCount, 1);
    assert.equal(tanakaAfterClosed.data.ballCount, 1);

    // Project issue list filters by secondary assignee, reviewer, and ball holder
    const bySecondary = await app.request(`/api/projects/TASK/issues?assigneeId=${suzukiId}`, { headers: admin });
    assert.ok(bySecondary.data.issues.some((i: { issue_key: string }) => i.issue_key === key));

    const byReviewer = await app.request(`/api/projects/TASK/issues?reviewerId=${tanakaId}`, { headers: admin });
    assert.ok(byReviewer.data.issues.some((i: { issue_key: string }) => i.issue_key === key));

    const byBall = await app.request(`/api/projects/TASK/issues?ballHolderId=${tanakaId}`, { headers: admin });
    assert.ok(byBall.data.issues.some((i: { issue_key: string }) => i.issue_key === key));

    // CSV export lists all assignees
    const csv = await app.request(`/api/projects/TASK/issues?reviewerId=${tanakaId}&format=csv`, { headers: admin });
    assert.equal(csv.status, 200);
    assert.ok(String(csv.data).includes('佐藤 美咲, 鈴木 健太'));

    // Cross-project search finds secondary assignees, reviewers, and ball holders and hydrates fields
    const searchSecondary = await app.request(`/api/search/issues?assigneeId=${suzukiId}&reviewerId=${tanakaId}&ballHolderId=${tanakaId}`, {
      headers: admin,
    });
    assert.equal(searchSecondary.status, 200);
    assert.equal(searchSecondary.data.issues.length, 1);
    assert.equal(searchSecondary.data.issues[0].issue_key, key);
    assert.deepEqual(searchSecondary.data.issues[0].assignee_ids, [satoId, suzukiId]);
    assert.deepEqual(searchSecondary.data.issues[0].reviewer_ids, [tanakaId]);
    assert.equal(searchSecondary.data.issues[0].ball_holder_id, tanakaId);
  });

  it('leaves the issue and its people lists as they were when any statement in the batch fails', async () => {
    for (const trigger of ['BEFORE INSERT ON issue_assignees', 'BEFORE UPDATE ON issues']) {
      const { app, sqlite, as, userId } = await workspace();
      const admin = as('admin');
      const setup = await app.request('/api/issues/TASK-1', {
        method: 'PATCH',
        headers: admin,
        body: {
          assignee_ids: [userId('admin'), userId('suzuki')],
          reviewer_ids: [userId('tanaka')],
          ball_holder_id: userId('tanaka'),
        },
      });
      assert.equal(setup.status, 200);
      const id = setup.data.issue.id as number;
      const snapshot = () => ({
        issue: sqlite.prepare('SELECT summary, assignee_id, updated_at FROM issues WHERE id = ?').get(id),
        assignees: sqlite.prepare('SELECT user_id, role FROM issue_assignees WHERE issue_id = ? ORDER BY role, user_id').all(id) as {
          user_id: number;
          role: string;
        }[],
        ball: sqlite.prepare('SELECT user_id FROM issue_ball_holders WHERE issue_id = ?').get(id),
      });
      const before = snapshot();
      assert.deepEqual(
        before.assignees.filter((r) => r.role === 'assignee').map((r) => r.user_id),
        [userId('admin'), userId('suzuki')]
      );

      sqlite.exec(`CREATE TRIGGER refuse_write ${trigger} BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      const res = await app.request('/api/issues/TASK-1', {
        method: 'PATCH',
        headers: admin,
        body: {
          summary: '書き換えた件名',
          assignee_ids: [userId('sato'), userId('tanaka')],
          reviewer_ids: [userId('sato')],
          ball_holder_id: userId('sato'),
          expected_updated_at: setup.data.issue.updated_at,
        },
      });

      assert.equal(res.status, 500);
      assert.deepEqual(snapshot(), before);
    }
  });

  it('writes none of an edit, people lists included, when the issue changed before the write', async () => {
    const { DB, sqlite, app, as, userId } = await workspace();
    const admin = as('admin');
    const initial = await app.request('/api/issues/TASK-1', { headers: admin });
    const setup = await app.request('/api/issues/TASK-1', {
      method: 'PATCH',
      headers: admin,
      body: {
        assignee_ids: [userId('admin'), userId('suzuki')],
        reviewer_ids: [userId('tanaka')],
        ball_holder_id: userId('tanaka'),
        expected_updated_at: initial.data.issue.updated_at,
      },
    });
    assert.equal(setup.status, 200);
    const issue = setup.data.issue as {
      id: number;
      updated_at: string;
      assignee_ids: number[];
      reviewer_ids: number[];
      ball_holder_id: number | null;
    };
    assert.deepEqual(issue.assignee_ids, [userId('admin'), userId('suzuki')]);
    assert.deepEqual(issue.reviewer_ids, [userId('tanaka')]);
    assert.equal(issue.ball_holder_id, userId('tanaka'));
    const people = () => ({
      assignees: sqlite.prepare('SELECT user_id, role FROM issue_assignees WHERE issue_id = ? ORDER BY role, user_id').all(issue.id) as {
        user_id: number;
        role: string;
      }[],
      ball: sqlite.prepare('SELECT user_id FROM issue_ball_holders WHERE issue_id = ?').get(issue.id),
    });
    const before = people();
    assert.deepEqual(
      before.assignees.filter((r) => r.role === 'assignee').map((r) => r.user_id),
      [userId('admin'), userId('suzuki')]
    );

    let raced = false;
    const realBatch = DB.batch.bind(DB);
    DB.batch = async (stmts) => {
      if (stmts.length > 2) {
        DB.batch = realBatch;
        raced = true;
        const first = await app.request('/api/issues/TASK-1', { method: 'PATCH', headers: admin, body: { summary: '先に入った編集' } });
        assert.equal(first.status, 200);
      }
      return realBatch(stmts);
    };
    try {
      const pending = await app.request('/api/issues/TASK-1', {
        method: 'PATCH',
        headers: admin,
        body: {
          assignee_ids: [userId('sato'), userId('tanaka')],
          reviewer_ids: [userId('sato')],
          ball_holder_id: userId('sato'),
          expected_updated_at: issue.updated_at,
        },
      });
      assert.equal(raced, true);
      assert.equal(pending.status, 409);
      assert.deepEqual(people(), before);
    } finally {
      DB.batch = realBatch;
    }
  });

  it('hydrates many issues with a constant batched D1 query count (no N+1) and backfills existing assignee_id', async () => {
    const { DB, sqlite, app, as, userId } = await workspace();
    const admin = as('admin');
    const satoId = userId('sato');
    const suzukiId = userId('suzuki');
    const tanakaId = userId('tanaka');

    // Verify migration backfill SQL populates issue_assignees from issues.assignee_id
    const migrationSql = fs.readFileSync(path.join(import.meta.dirname, '../../db/migrations/0004_multi_assignees_reviewers.sql'), 'utf8');
    const backfillPart = migrationSql.split('INSERT OR IGNORE INTO issue_assignees')[1];
    sqlite.exec(`INSERT OR IGNORE INTO issue_assignees${backfillPart}`);
    const backfilledCount = (sqlite.prepare("SELECT COUNT(*) AS c FROM issue_assignees WHERE role = 'assignee'").get() as { c: number }).c;
    const issuesWithAssignee = (sqlite.prepare('SELECT COUNT(*) AS c FROM issues WHERE assignee_id IS NOT NULL').get() as { c: number }).c;
    assert.equal(backfilledCount, issuesWithAssignee);

    // Create 20 issues with multiple assignees, reviewers, and ball holders
    const createdIssues: { id: number; assignee_id: number | null }[] = [];
    for (let idx = 0; idx < 20; idx++) {
      const res = await app.request('/api/projects/TASK/issues', {
        method: 'POST',
        headers: admin,
        body: {
          summary: `バッチ検証課題 ${idx + 1}`,
          assignee_ids: [satoId, suzukiId],
          reviewer_ids: [tanakaId],
          ball_holder_id: idx % 2 === 0 ? tanakaId : satoId,
        },
      });
      assert.equal(res.status, 201);
      createdIssues.push({ id: res.data.issue.id, assignee_id: res.data.issue.assignee_id });
    }

    // Instrument D1 batch() / prepare() calls to verify constant query count regardless of issue count
    let batchCalls = 0;
    let preparedStatements = 0;
    const instrumentedDb = {
      prepare(sql: string) {
        preparedStatements += 1;
        return DB.prepare(sql);
      },
      batch(stmts: D1PreparedStatement[]) {
        batchCalls += 1;
        return DB.batch(stmts);
      },
    } as unknown as D1Database;

    const smallHydrated = await hydrateIssuesWithPeople(instrumentedDb, createdIssues.slice(0, 2));
    const smallCounts = { batchCalls, preparedStatements };

    batchCalls = 0;
    preparedStatements = 0;
    const largeHydrated = await hydrateIssuesWithPeople(instrumentedDb, createdIssues);
    const largeCounts = { batchCalls, preparedStatements };

    assert.equal(smallHydrated.length, 2);
    assert.equal(largeHydrated.length, 20);
    assert.equal(smallCounts.batchCalls, 1);
    assert.equal(largeCounts.batchCalls, 1);
    // People, ball holders, and categories: three statements in the one batch.
    assert.equal(smallCounts.preparedStatements, 3);
    assert.equal(largeCounts.preparedStatements, 3);
    assert.ok(largeHydrated.every((i) => i.assignee_ids.length === 2 && i.reviewer_ids.length === 1 && i.ball_holder_id !== null));
  });
});
