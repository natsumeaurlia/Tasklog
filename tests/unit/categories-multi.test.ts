import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as ballRoute from '../../routes/api/issues/[key]/ball.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as categoryRoute from '../../routes/api/projects/[key]/categories/[id].ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as exportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as csvImportRoute from '../../routes/api/projects/[key]/import/csv.ts';
import * as batchRoute from '../../routes/api/projects/[key]/issues/batch.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as recurringRunRoute from '../../routes/api/projects/[key]/recurring-issues/[id]/run.ts';
import * as recurringListRoute from '../../routes/api/projects/[key]/recurring-issues/index.ts';
import * as searchIssuesRoute from '../../routes/api/search/issues.ts';
import { notifyUsersAndEmail } from '../../server/db.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

type Row = Record<string, unknown>;
const ORIGIN = 'https://tasklog.example.net';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp(
    { DB, APP_URL: ORIGIN } as unknown as Env,
    {
      '/api/gantt': ganttRoute,
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/ball': ballRoute,
      '/api/migration/json/import': jsonImportRoute,
      '/api/projects/:key/categories': categoriesRoute,
      '/api/projects/:key/categories/:id': categoryRoute,
      '/api/projects/:key/export/json': exportRoute,
      '/api/projects/:key/home': homeRoute,
      '/api/projects/:key/import/csv': csvImportRoute,
      '/api/projects/:key/issues': issuesRoute,
      '/api/projects/:key/issues/batch': batchRoute,
      '/api/projects/:key/recurring-issues': recurringListRoute,
      '/api/projects/:key/recurring-issues/:id/run': recurringRunRoute,
      '/api/search/issues': searchIssuesRoute,
    },
    { origin: ORIGIN }
  );
  const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
    app.request(path, { method, headers: admin, body });
  const addCategory = async (name: string) => {
    const res = await call('POST', '/api/projects/TASK/categories', { name });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.category.id as number;
  };
  return { DB, sqlite, app, call, addCategory };
}

describe('multiple categories per issue', () => {
  it('supports multi-category create/update, validation, change logs, and single category_id compatibility', async () => {
    const { sqlite, call, addCategory } = await workspace();
    const [design, review, ops] = [await addCategory('設計'), await addCategory('レビュー'), await addCategory('運用')];

    const created = await call('POST', '/api/projects/TASK/issues', {
      summary: '複数カテゴリー',
      category_id: design,
      category_ids: [review, design, review],
    });
    assert.equal(created.status, 201);
    const issue = created.data.issue;
    assert.equal(issue.category_id, review);
    assert.deepEqual(issue.category_ids, [review, design]);
    assert.deepEqual(issue.categories, [
      { id: review, name: 'レビュー' },
      { id: design, name: '設計' },
    ]);

    const key = issue.issue_key as string;
    // Saving what the issue has writes nothing, with categories or with none.
    const same = await call('PATCH', `/api/issues/${key}`, { category_ids: [review, design] });
    assert.deepEqual([same.data.commentId, same.data.issue.updated_at], [null, issue.updated_at]);
    const bare = (await call('POST', '/api/projects/TASK/issues', { summary: 'カテゴリーなし' })).data.issue;
    for (const body of [{ category_ids: [] }, { category_id: null }])
      assert.equal((await call('PATCH', `/api/issues/${bare.issue_key}`, body)).data.issue.updated_at, bare.updated_at);

    const reordered = await call('PATCH', `/api/issues/${key}`, { category_ids: [ops, review] });
    assert.equal(reordered.data.issue.category_id, ops);
    assert.deepEqual(reordered.data.issue.category_ids, [ops, review]);
    assert.deepEqual(reordered.data.changeLog[0], {
      field: 'category_id',
      label: 'カテゴリー',
      old: 'レビュー、設計',
      new: '運用、レビュー',
    });

    const ballPassed = await call('PATCH', `/api/issues/${key}/ball`, { ball_holder_id: created.data.issue.created_by });
    assert.equal(ballPassed.status, 200);
    assert.ok(ballPassed.data.issue.updated_at > reordered.data.issue.updated_at);
    assert.deepEqual(ballPassed.data.issue.category_ids, [ops, review]);

    const stale = await call('PATCH', `/api/issues/${key}`, { category_ids: [], expected_updated_at: issue.updated_at });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.data.current.category_ids, [ops, review]);

    const staleCommentSameCats = await call('PATCH', `/api/issues/${key}`, {
      category_ids: [ops, review],
      comment: '遅れたコメント',
      expected_updated_at: reordered.data.issue.updated_at,
    });
    assert.equal(staleCommentSameCats.status, 409);

    const cleared = await call('PATCH', `/api/issues/${key}`, { category_ids: [] });
    assert.deepEqual([cleared.data.issue.category_id, cleared.data.issue.category_ids], [null, []]);
    // History names them in the order the issue lists them, which is SQLite's: a surrogate pair after U+FF21.
    const face = '\u{1F600}';
    const [wide, emoji] = [await addCategory('Ａ'), await addCategory(face)];
    const set = await call('PATCH', `/api/issues/${key}`, { category_ids: [ops, emoji, wide, design, review] });
    assert.deepEqual(
      [set.data.issue.category_ids, set.data.changeLog[0].new],
      [[ops, review, design, wide, emoji], `運用、レビュー、設計、Ａ、${face}`]
    );

    const single = await call('POST', '/api/projects/TASK/issues', { summary: '単一', category_id: design });
    assert.deepEqual(single.data.issue.category_ids, [design]);
    await call('PATCH', `/api/issues/${single.data.issue.issue_key}`, { category_id: '' });
    assert.deepEqual((await call('GET', `/api/issues/${single.data.issue.issue_key}`)).data.issue.category_ids, []);

    const otherProj = sqlite.prepare("INSERT INTO projects (project_key, name, created_by) VALUES ('OTHER', '別プロジェクト', 1)").run();
    const foreignId = Number(
      sqlite.prepare("INSERT INTO categories (project_id, name) VALUES (?, '他プロジェクト分類')").run(otherProj.lastInsertRowid)
        .lastInsertRowid
    );
    for (const bad of [{ category_ids: 'bad' }, { category_ids: [0] }, { category_ids: [design, foreignId] }]) {
      assert.equal((await call('POST', '/api/projects/TASK/issues', { summary: 'x', ...bad })).status, 400);
    }
  });

  it('promotes the next category when the primary category is deleted', async () => {
    const { sqlite, call, addCategory } = await workspace();
    const [a, b, c] = [await addCategory('A主分類'), await addCategory('B副分類'), await addCategory('C副分類')];
    const [y, m, z] = [await addCategory('Y'), await addCategory('M'), await addCategory('Z')];
    const both = await call('POST', '/api/projects/TASK/issues', { summary: '両方', category_ids: [a, b, c] });
    const several = await call('POST', '/api/projects/TASK/issues', { summary: '複数', category_ids: [a, y, m, z] });
    const onlyA = await call('POST', '/api/projects/TASK/issues', { summary: 'Aのみ', category_ids: [a] });

    assert.equal((await call('DELETE', `/api/projects/TASK/categories/${c}`)).status, 200);
    const staleAfterSecondaryDelete = await call('PATCH', `/api/issues/${both.data.issue.issue_key}`, {
      summary: '古い版',
      category_ids: [a, b, c],
      expected_updated_at: both.data.issue.updated_at,
    });
    assert.equal(staleAfterSecondaryDelete.status, 409);
    assert.deepEqual(staleAfterSecondaryDelete.data.current.category_ids, [a, b]);
    assert.equal((await call('DELETE', `/api/projects/TASK/categories/${a}`)).status, 200);

    const bothAfter = (await call('GET', `/api/issues/${both.data.issue.issue_key}`)).data.issue;
    const onlyAAfter = (await call('GET', `/api/issues/${onlyA.data.issue.issue_key}`)).data.issue;
    assert.deepEqual([bothAfter.category_id, bothAfter.category_ids], [b, [b]]);
    assert.deepEqual([onlyAAfter.category_id, onlyAAfter.category_ids], [null, []]);
    // The next one by name, which is neither the first nor the last that was made.
    assert.deepEqual((await call('GET', `/api/issues/${several.data.issue.issue_key}`)).data.issue.category_ids, [m, y, z]);

    const indexed = sqlite.prepare("SELECT updated_at FROM search_index_meta WHERE entity_type = 'issue' AND entity_id = ?");
    assert.ok(bothAfter.updated_at > both.data.issue.updated_at && onlyAAfter.updated_at > onlyA.data.issue.updated_at);
    assert.deepEqual(
      [bothAfter, onlyAAfter].map((issue) => (indexed.get(issue.id) as Row).updated_at),
      [bothAfter.updated_at, onlyAAfter.updated_at]
    );

    // The promoted category left the rows of the others, so an old Worker that clears it is not answered from there.
    sqlite.prepare('UPDATE issues SET category_id = NULL WHERE id = ?').run(bothAfter.id);
    assert.deepEqual((await call('GET', `/api/issues/${both.data.issue.issue_key}`)).data.issue.category_ids, []);
  });

  it('filters across project issues, search, gantt, and counts every category on project home', async () => {
    const { sqlite, call, addCategory } = await workspace();
    const [alpha, beta] = [await addCategory('Alpha分類'), await addCategory('Beta分類')];
    const created = await call('POST', '/api/projects/TASK/issues', {
      summary: '横断確認課題',
      category_ids: [alpha, beta],
      start_date: '2026-12-01',
      due_date: '2026-12-05',
    });
    const key = created.data.issue.issue_key as string;
    const keys = (items: Row[]) => items.map((i) => i.issue_key);

    assert.deepEqual(keys((await call('GET', `/api/projects/TASK/issues?categoryId=${beta}`)).data.issues), [key]);
    assert.deepEqual(keys((await call('GET', `/api/search/issues?categoryId=${beta}`)).data.issues), [key]);
    assert.deepEqual(keys((await call('GET', `/api/gantt?projects=TASK&categoryId=${beta}`)).data.issues), [key]);
    const counts = async () => {
      const stats = (await call('GET', '/api/projects/TASK/home')).data.categoryStats as Row[];
      return [alpha, beta].map((id) => stats.find((c) => c.id === id)!.total_count);
    };
    assert.deepEqual(await counts(), [1, 1]);
    // An old Worker that makes a category the issue already has the primary leaves the row of it. It counts once.
    sqlite.prepare('UPDATE issues SET category_id = ? WHERE id = ?').run(beta, created.data.issue.id);
    assert.deepEqual(await counts(), [0, 1]);
  });

  it('reads the category of recurring runs and CSV import, and keeps several through a JSON export/import round trip', async () => {
    const { sqlite, call, addCategory } = await workspace();
    const [cat1, cat2, dup1, dup2] = [
      await addCategory('定例分類'),
      await addCategory('副分類'),
      await addCategory('Review'),
      await addCategory('Review'),
    ];

    const ruleRes = await call('POST', '/api/projects/TASK/recurring-issues', {
      name: '定期',
      summary_template: '定期 {{date}}',
      frequency: 'daily',
      interval_value: 1,
      run_hour: 9,
      priority_id: 3,
      category_id: cat1,
    });
    const runRes = await call('POST', `/api/projects/TASK/recurring-issues/${ruleRes.data.rule.id}/run`);
    assert.deepEqual((await call('GET', `/api/issues/${runRes.data.issue.issue_key}`)).data.issue.category_ids, [cat1]);

    assert.equal((await call('POST', '/api/projects/TASK/import/csv', { csv: '件名,カテゴリー\nCSV課題,定例分類\n' })).status, 201);
    const csvRow = sqlite.prepare("SELECT issue_key FROM issues WHERE summary = 'CSV課題'").get() as { issue_key: string };
    assert.deepEqual((await call('GET', `/api/issues/${csvRow.issue_key}`)).data.issue.category_ids, [cat1]);

    const multi = await call('POST', '/api/projects/TASK/issues', { summary: 'JSON往復', category_ids: [cat2, cat1, dup1, dup2] });
    // A category saved with a blank name is not copied, as on main, and the issue that has it goes in without it.
    const blank = sqlite.prepare("INSERT INTO categories (project_id, name) SELECT project_id, '' FROM categories WHERE id = ?").run(cat1);
    await call('POST', '/api/projects/TASK/issues', { summary: '空名', category_ids: [Number(blank.lastInsertRowid), cat1] });
    const exp = await call('GET', '/api/projects/TASK/export/json');
    assert.deepEqual(exp.data.issues.find((i: Row) => i.issue_key === multi.data.issue.issue_key).category_names, [
      '副分類',
      'Review',
      'Review',
      '定例分類',
    ]);

    const imp = await call('POST', '/api/migration/json/import', exp.data);
    assert.equal(imp.status, 201, JSON.stringify(imp.data));
    const copied = (await call('GET', `/api/projects/${imp.data.project.project_key}/issues`)).data.issues;
    const restored = copied.find((i: Row) => i.summary === 'JSON往復');
    assert.deepEqual(
      copied.find((i: Row) => i.summary === '空名').categories.map((c: { name: string }) => c.name),
      ['定例分類']
    );
    assert.equal(restored.category_name, '副分類');
    assert.deepEqual(
      restored.categories.map((c: { name: string }) => c.name),
      ['副分類', 'Review', 'Review', '定例分類']
    );
    // The copy keeps its primary in the issue alone, as an issue made here does.
    sqlite.prepare('UPDATE issues SET category_id = NULL WHERE id = ?').run(restored.id);
    const cleared = (await call('GET', `/api/issues/${restored.issue_key}`)).data.issue;
    assert.deepEqual(
      cleared.categories.map((c: { name: string }) => c.name),
      ['Review', 'Review', '定例分類']
    );
  });

  it('keeps legacy single-column issues in sync without resurrection, rejects unknown category_refs, and guards batch/delete/ball races', async () => {
    const { DB, sqlite, call, addCategory } = await workspace();
    const [catA, catB, catC] = [await addCategory('移行A'), await addCategory('移行B'), await addCategory('移行C')];

    // 1. Issues carrying only issues.category_id (e.g. written by old Worker during deploy rollout) export and clear cleanly.
    const legacyRes = sqlite
      .prepare(
        "INSERT INTO issues (project_id, key_id, issue_key, summary, category_id, created_by, updated_by) VALUES (1, 900, 'TASK-900', '移行中課題', ?, 1, 1)"
      )
      .run(catA);
    const legacyId = Number(legacyRes.lastInsertRowid);
    const expLegacy = await call('GET', '/api/projects/TASK/export/json');
    assert.deepEqual(expLegacy.data.issues.find((i: Row) => i.issue_key === 'TASK-900').category_names, ['移行A']);
    sqlite.prepare('UPDATE issues SET category_id = NULL WHERE id = ?').run(legacyId);
    assert.deepEqual((await call('GET', '/api/issues/TASK-900')).data.issue.category_ids, []);

    // What an old Worker clears or replaces also holds on an issue this version wrote: the primary has no row of its own.
    for (const write of ['POST', 'PATCH'] as const) {
      const afterOldWorker = async (category_ids: number[], set: number | null) => {
        const made = (await call('POST', '/api/projects/TASK/issues', { summary: '旧版が更新', ...(write === 'POST' && { category_ids }) }))
          .data.issue;
        if (write === 'PATCH') await call('PATCH', `/api/issues/${made.issue_key}`, { category_ids });
        sqlite.prepare('UPDATE issues SET category_id = ? WHERE id = ?').run(set, made.id);
        return (await call('GET', `/api/issues/${made.issue_key}`)).data.issue.category_ids;
      };
      assert.deepEqual(
        [await afterOldWorker([catA], null), await afterOldWorker([catA], catB), await afterOldWorker([catA, catC], catB)],
        [[], [catB], [catB, catC]]
      );
      // The others stay when the primary of several is cleared.
      assert.deepEqual(await afterOldWorker([catA, catC], null), [catC]);
    }
    // Naming the category that is left makes it the primary again. The list reads the same, so the history gets no entry.
    for (const body of [{ category_id: catC }, { category_ids: [catC] }]) {
      const made = (await call('POST', '/api/projects/TASK/issues', { summary: '主を戻す', category_ids: [catA, catC] })).data.issue;
      sqlite.prepare('UPDATE issues SET category_id = NULL WHERE id = ?').run(made.id);
      const named = (await call('PATCH', `/api/issues/${made.issue_key}`, body)).data.issue;
      const others = sqlite.prepare('SELECT category_id FROM issue_categories WHERE issue_id = ?').all(made.id);
      const logs = sqlite.prepare('SELECT change_log_json FROM issue_comments WHERE issue_id = ?').all(made.id);
      assert.deepEqual([named.category_id, named.category_ids, others, logs], [catC, [catC], [], []]);
    }
    // A change between two categories of one name is a change, and the history shows that name on both sides.
    const [twinA, twinB] = [await addCategory('同名'), await addCategory('同名')];
    const twin = (await call('POST', '/api/projects/TASK/issues', { summary: '同名へ', category_id: twinA })).data.issue;
    const moved = (await call('PATCH', `/api/issues/${twin.issue_key}`, { category_id: twinB })).data;
    assert.deepEqual(
      [moved.issue.category_id, moved.changeLog],
      [twinB, [{ field: 'category_id', label: 'カテゴリー', old: '同名', new: '同名' }]]
    );

    // 2. JSON import rejects unknown category_refs with 400 before creating users or projects.
    const usersBefore = (sqlite.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    const projectsBefore = (sqlite.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n;
    const badImport = await call('POST', '/api/migration/json/import', {
      project: { project_key: 'BADCAT', name: 'Bad Cat' },
      categories: [{ ref: 'b', name: '移行B' }],
      users: [{ ref: 'u1', name: 'New Invitee', email: 'new-invitee@example.com', role: 'member' }],
      issues: [{ key_id: 1, summary: 'broken', category_refs: ['missing', 'b'] }],
    });
    assert.equal(badImport.status, 400);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, usersBefore);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n, projectsBefore);

    // 3. Batch create writes people atomically inside the creation batch and leaves zero orphan rows when refused.
    const satoId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
    const suzukiId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'suzuki'").get() as { id: number }).id;
    const batchRes = await call('POST', '/api/projects/TASK/issues/batch', {
      issues: [
        { summary: '一括担当者', category_ids: [catB], assignee_ids: [satoId, suzukiId], reviewer_ids: [satoId], ball_holder_id: suzukiId },
      ],
    });
    assert.equal(batchRes.status, 201);
    const batchKey = batchRes.data.issueKeys[0] as string;
    const batchIssue = (await call('GET', `/api/issues/${batchKey}`)).data.issue;
    assert.deepEqual(batchIssue.assignee_ids, [satoId, suzukiId]);
    assert.deepEqual(batchIssue.reviewer_ids, [satoId]);
    assert.equal(batchIssue.ball_holder_id, suzukiId);

    const withBatchHook = async (
      hook: (stmts: D1PreparedStatement[], run: () => Promise<D1Result[]>) => Promise<D1Result[]>,
      fn: () => Promise<void>
    ) => {
      const orig = DB.batch.bind(DB);
      DB.batch = ((stmts: D1PreparedStatement[]) => hook(stmts, () => orig(stmts))) as D1Database['batch'];
      try {
        await fn();
      } finally {
        DB.batch = orig;
      }
    };

    const issuesCountBefore = (sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n;
    const assigneesCountBefore = (sqlite.prepare('SELECT COUNT(*) AS n FROM issue_assignees').get() as { n: number }).n;
    const ballCountBefore = (sqlite.prepare('SELECT COUNT(*) AS n FROM issue_ball_holders').get() as { n: number }).n;
    /** Runs `fn` with `before` called as a statement that matches `sql` is about to be written, after every check. */
    const asWritten = async (sql: RegExp, before: () => void, fn: () => Promise<void>) => {
      const prepare = DB.prepare.bind(DB);
      let fired = 0;
      DB.prepare = (text: string) => {
        if (sql.test(text) && ++fired === 1) before();
        return prepare(text);
      };
      try {
        await fn();
      } finally {
        DB.prepare = prepare;
      }
      assert.ok(fired > 0);
    };
    // The category that vanishes is the primary of the row, then one of its others, then that of a single create.
    for (const [name, others, path] of [
      ['一括削除競合', [], '/issues/batch'],
      ['一括削除競合2', [catB], '/issues/batch'],
      ['作成削除競合', [], '/issues'],
    ] as const) {
      const raceCat = await addCategory(name);
      const row = { summary: '拒否', category_ids: [...others, raceCat], assignee_ids: [satoId], ball_holder_id: suzukiId };
      await asWritten(
        /^insert into "issues"/i,
        () => sqlite.prepare('DELETE FROM categories WHERE id = ?').run(raceCat),
        async () => {
          const refused = await call('POST', `/api/projects/TASK${path}`, path === '/issues' ? row : { issues: [row] });
          assert.equal(refused.status, 400);
        }
      );
    }
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n, issuesCountBefore);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM issue_assignees').get() as { n: number }).n, assigneesCountBefore);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM issue_ball_holders').get() as { n: number }).n, ballCountBefore);

    // A PATCH that lands while a creation is finishing keeps its categories: the creation wrote its own with the issue.
    let patched: number[] | undefined;
    let patching = false;
    await withBatchHook(
      async (_stmts, run) => {
        const made = sqlite.prepare("SELECT issue_key FROM issues WHERE summary = '作成中に編集'").get() as
          { issue_key: string } | undefined;
        if (made && !patching) {
          patching = true;
          patched = (await call('PATCH', `/api/issues/${made.issue_key}`, { category_ids: [catB, catA] })).data.issue.category_ids;
        }
        return run();
      },
      async () => {
        const made = await call('POST', '/api/projects/TASK/issues', {
          summary: '作成中に編集',
          category_ids: [catA, catC],
          assignee_ids: [satoId],
        });
        const read = await call('GET', `/api/issues/${made.data.issue.issue_key}`);
        assert.deepEqual([made.status, patched, read.data.issue.category_ids], [201, [catB, catA], [catB, catA]]);
      }
    );

    // 4. GET deleted mid-batch returns 404, and notifyUsersAndEmail ignores concurrently deleted issue/activity without 500.
    let deleteOnce = true;
    await withBatchHook(
      async (stmts, run) => {
        if (deleteOnce && stmts.length > 5) {
          deleteOnce = false;
          sqlite.prepare('DELETE FROM issues WHERE id = ?').run(batchIssue.id);
        }
        return run();
      },
      async () => {
        const deletedDetail = await call('GET', `/api/issues/${batchKey}`);
        assert.deepEqual([deletedDetail.status, deleteOnce], [404, false]);
      }
    );
    const adminUser = sqlite.prepare("SELECT * FROM users WHERE user_id = 'admin'").get() as never;
    const emailed = await notifyUsersAndEmail(
      { DB, APP_URL: ORIGIN } as unknown as Env,
      { waitUntil: () => {} },
      {
        userIds: [satoId],
        sender: adminUser,
        origin: ORIGIN,
        projectId: 1,
        issueId: batchIssue.id,
        issueKey: batchKey,
        summary: 'deleted',
        reason: 'ball',
        ballHolderId: satoId,
      }
    );
    assert.deepEqual(emailed, []);

    // 5. PATCH /ball returns the ball_holder_id captured in the mutation batch even if another /ball runs before hydration finishes.
    const raceIssue = (await call('POST', '/api/projects/TASK/issues', { summary: 'ボールスナップショット' })).data.issue;
    const raceKey = raceIssue.issue_key as string;
    let flipAfterBallBatch = true;
    await withBatchHook(
      async (stmts, run) => {
        const res = await run();
        if (flipAfterBallBatch && stmts.length === 4) {
          flipAfterBallBatch = false;
          sqlite.prepare('UPDATE issue_ball_holders SET user_id = ? WHERE issue_id = ?').run(suzukiId, raceIssue.id);
        }
        return res;
      },
      async () => {
        const ballSnap = await call('PATCH', `/api/issues/${raceKey}/ball`, { ball_holder_id: satoId });
        assert.deepEqual([ballSnap.status, ballSnap.data.issue.ball_holder_id, flipAfterBallBatch], [200, satoId, false]);
      }
    );
    assert.equal((sqlite.prepare('SELECT user_id FROM issue_ball_holders WHERE issue_id = ?').get(raceIssue.id) as Row).user_id, suzukiId);

    // 6. An edit that lands as a PATCH is about to write refuses it, and its categories stay with the row.
    const kept = (await call('POST', '/api/projects/TASK/issues', { summary: '同時更新', category_ids: [catA, catB] })).data.issue;
    await asWritten(
      /^delete from "issue_categories"/i,
      () => sqlite.prepare("UPDATE issues SET updated_at = '2999-01-01 00:00:00' WHERE id = ?").run(kept.id),
      async () => {
        const late = await call('PATCH', `/api/issues/${kept.issue_key}`, { category_ids: [catB], expected_updated_at: kept.updated_at });
        assert.deepEqual([late.status, late.data.current.category_ids], [409, [catA, catB]]);
      }
    );
    const keptRows = sqlite.prepare('SELECT category_id FROM issue_categories WHERE issue_id = ?').all(kept.id) as Row[];
    assert.deepEqual(
      keptRows.map((row) => row.category_id),
      [catB]
    );
    // An edit that lands before the categories are read is seen too: the primary is read with the list, not taken
    // from the row the request read first.
    const swapped = (await call('POST', '/api/projects/TASK/issues', { summary: '主の入れ替え', category_id: catA })).data.issue;
    await asWritten(
      /^SELECT i\.id AS issue_id, c\.id, c\.name/,
      () => {
        sqlite.prepare("UPDATE issues SET category_id = ?, updated_at = '2999-01-01 00:00:00' WHERE id = ?").run(catB, swapped.id);
        sqlite.prepare('INSERT INTO issue_categories (issue_id, category_id) VALUES (?, ?)').run(swapped.id, catA);
      },
      async () => {
        const body = { category_ids: [catA, catB], expected_updated_at: swapped.updated_at };
        const late = await call('PATCH', `/api/issues/${swapped.issue_key}`, body);
        assert.deepEqual([late.status, late.data.current.category_ids], [409, [catB, catA]]);
      }
    );
    // So is one that stores what this request names: nothing is left to write, and the version it read is still stale.
    const matched = (await call('POST', '/api/projects/TASK/issues', { summary: '同じ変更', category_id: catA })).data.issue;
    await asWritten(
      /^SELECT i\.id AS issue_id, c\.id, c\.name/,
      () => sqlite.prepare("UPDATE issues SET category_id = ?, updated_at = '2999-01-01 00:00:00' WHERE id = ?").run(catB, matched.id),
      async () => {
        const body = { category_id: catB, comment: '同時', expected_updated_at: matched.updated_at };
        const late = await call('PATCH', `/api/issues/${matched.issue_key}`, body);
        const comments = sqlite.prepare('SELECT COUNT(*) AS n FROM issue_comments WHERE issue_id = ?').get(matched.id) as Row;
        assert.deepEqual([late.status, late.data.current.category_ids, comments.n], [409, [catB], 0]);
      }
    );
    // A deletion in between is not an issue without categories: clearing them is refused, with or without a version.
    const gone = (await call('POST', '/api/projects/TASK/issues', { summary: '削除', category_id: catA })).data.issue;
    await asWritten(
      /^SELECT i\.id AS issue_id, c\.id, c\.name/,
      () => sqlite.prepare('DELETE FROM issues WHERE id = ?').run(gone.id),
      async () => assert.equal((await call('PATCH', `/api/issues/${gone.issue_key}`, { category_id: null, comment: '同時' })).status, 409)
    );
  });
});
