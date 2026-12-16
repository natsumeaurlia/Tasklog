import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as authInviteRoute from '../../routes/api/auth/invite.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as orgUserRoute from '../../routes/api/org/users/[id].ts';
import * as orgInviteRoute from '../../routes/api/org/users/[id]/invite.ts';
import * as exportRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as csvImportRoute from '../../routes/api/projects/[key]/import/csv.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as projectMembersRoute from '../../routes/api/projects/[key]/members/index.ts';
import * as webhookRoute from '../../routes/api/projects/[key]/webhooks/[id]/index.ts';
import * as webhooksRoute from '../../routes/api/projects/[key]/webhooks/index.ts';
import * as quickSearchRoute from '../../routes/api/search/quick.ts';
import * as usersRoute from '../../routes/api/users/index.ts';
import { sqliteAsD1 } from '../../scripts/lib/sqlite-d1.ts';
import {
  cleanupInvitedUsers,
  cleanupStaleImports,
  deleteImportedProjects,
  finalizeProjectImports,
  linkBundleUsers,
  stageProjectImports,
} from '../../server/import-export.ts';
import { ensureSearchIndexBackfilled, upsertSearchIndex } from '../../server/jp-search.ts';
import type { AuthUser, Env } from '../../server/types.ts';
import { decodeCsvBytes } from '../../src/csv-encoding.ts';
import { createMemoryDb, issueApiKey, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/auth/invite': authInviteRoute,
    '/api/gantt': ganttRoute,
    '/api/issues/:key': issueRoute,
    '/api/migration/json/import': jsonImportRoute,
    '/api/org/users/:id': orgUserRoute,
    '/api/org/users/:id/invite': orgInviteRoute,
    '/api/projects/:key/export/json': exportRoute,
    '/api/projects/:key/import/csv': csvImportRoute,
    '/api/projects/:key/issues': issuesRoute,
    '/api/projects/:key/members': projectMembersRoute,
    '/api/projects/:key/webhooks': webhooksRoute,
    '/api/projects/:key/webhooks/:id': webhookRoute,
    '/api/search/quick': quickSearchRoute,
    '/api/users': usersRoute,
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/wikis': wikisRoute,
  });
  const as = (handle: string) => {
    return { 'X-API-Key': seededApiKey(sqlite, handle) };
  };
  const userId = (handle: string) => one<{ id: number }>(sqlite, 'SELECT id FROM users WHERE user_id = ?', handle).id;
  return { app, sqlite, DB, as, userId };
}

async function traceBatches<T>(
  DB: D1Database,
  run: () => Promise<T>,
  onBatch?: (batch: { sql: string; params: unknown[] }[]) => void | Promise<void>
): Promise<{ result: T; batches: { sql: string; params: unknown[] }[][]; singles: string[] }> {
  const origPrep = DB.prepare.bind(DB);
  const origBatch = DB.batch.bind(DB);
  const singles: string[] = [];
  const metaMap = new WeakMap<D1PreparedStatement, { sql: string; params: unknown[] }>();
  const batches: { sql: string; params: unknown[] }[][] = [];
  DB.prepare = (sql: string) => {
    const stmt = origPrep(sql);
    metaMap.set(stmt, { sql, params: [] });
    const origBind = stmt.bind.bind(stmt);
    stmt.bind = (...params: unknown[]) => {
      const bound = origBind(...params);
      metaMap.set(bound, { sql, params });
      const run = bound.run.bind(bound);
      bound.run = () => {
        singles.push(sql);
        return run();
      };
      return bound;
    };
    return stmt;
  };
  DB.batch = async <T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
    const entries = stmts.map((s) => metaMap.get(s) ?? { sql: '', params: [] });
    batches.push(entries);
    const res = await origBatch<T>(stmts);
    await onBatch?.(entries);
    return res;
  };
  try {
    return { result: await run(), batches, singles };
  } finally {
    DB.prepare = origPrep;
    DB.batch = origBatch;
  }
}

const one = <T>(sqlite: ReturnType<typeof createMemoryDb>['sqlite'], sql: string, ...params: unknown[]) =>
  sqlite.prepare(sql).get(...(params as never[])) as T;

describe('project JSON export and import', () => {
  it('carry settings, custom fields, resolutions, change logs, relations, wiki dates and member roles', async () => {
    const { app, sqlite, as } = await workspace();
    const pack = one<{ id: number }>(sqlite, "SELECT id FROM projects WHERE project_key = 'TASK'");
    sqlite
      .prepare("UPDATE projects SET icon_color = '#123456', theme = 'emerald', wiki_enabled = 0, git_enabled = 0 WHERE id = ?")
      .run(pack.id);
    const field = sqlite
      .prepare("INSERT INTO custom_fields (project_id, name, field_type, options_json, required) VALUES (?, '顧客', 'select', ?, 0)")
      .run(pack.id, JSON.stringify(['A社', 'B社']));
    const issue1 = one<{ id: number }>(sqlite, "SELECT id FROM issues WHERE issue_key = 'TASK-1'");
    const issue2 = one<{ id: number }>(sqlite, "SELECT id FROM issues WHERE issue_key = 'TASK-2'");
    sqlite
      .prepare('UPDATE issues SET custom_fields_json = ?, resolution_id = 2 WHERE id = ?')
      .run(JSON.stringify({ [String(field.lastInsertRowid)]: 'B社' }), issue1.id);
    sqlite
      .prepare("INSERT INTO issue_relations (issue_id, related_issue_id, relation_type) VALUES (?, ?, 'relates')")
      .run(issue1.id, issue2.id);
    sqlite
      .prepare("UPDATE wikis SET created_at = '2024-01-02 03:04:05', updated_at = '2024-02-03 04:05:06' WHERE project_id = ?")
      .run(pack.id);
    const suzuki = one<{ id: number }>(sqlite, "SELECT id FROM users WHERE user_id = 'suzuki'");
    sqlite.prepare("UPDATE project_members SET role = 'admin' WHERE project_id = ? AND user_id = ?").run(pack.id, suzuki.id);

    const reopened = one<{ id: number }>(
      sqlite,
      'SELECT id FROM statuses WHERE project_id = ? AND is_closed = 0 ORDER BY display_order',
      pack.id
    );
    const patched = await app.request('/api/issues/TASK-1', { method: 'PATCH', headers: as('admin'), body: { status_id: reopened.id } });
    assert.equal(patched.status, 200);

    const exported = await app.request('/api/projects/TASK/export/json', { headers: as('admin') });
    assert.equal(exported.status, 200);
    const bundle = exported.data;
    const imported = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bundle });
    assert.equal(imported.status, 201, JSON.stringify(imported.data));
    const copy = one<Record<string, unknown>>(sqlite, 'SELECT * FROM projects WHERE project_key = ?', imported.data.project.project_key);

    assert.equal(copy.icon_color, '#123456');
    assert.equal(copy.theme, 'emerald');
    assert.equal(copy.wiki_enabled, 0);
    assert.equal(copy.git_enabled, 0);
    assert.equal(copy.chart_enabled, 1);

    const newField = one<{ id: number; field_type: string; options_json: string }>(
      sqlite,
      "SELECT id, field_type, options_json FROM custom_fields WHERE project_id = ? AND name = '顧客'",
      copy.id
    );
    assert.equal(newField.field_type, 'select');
    assert.deepEqual(JSON.parse(newField.options_json), ['A社', 'B社']);
    const newIssue1 = one<{ id: number; custom_fields_json: string; resolution_id: number }>(
      sqlite,
      'SELECT id, custom_fields_json, resolution_id FROM issues WHERE project_id = ? AND key_id = 1',
      copy.id
    );
    assert.deepEqual(JSON.parse(newIssue1.custom_fields_json), { [String(newField.id)]: 'B社' });
    assert.equal(newIssue1.resolution_id, 2);

    const logs = sqlite
      .prepare("SELECT change_log_json FROM issue_comments WHERE issue_id = ? AND change_log_json != '[]'")
      .all(newIssue1.id) as { change_log_json: string }[];
    assert.ok(logs.some((l) => JSON.parse(l.change_log_json).some((c: { field: string }) => c.field === 'status_id')));

    const related = one<{ n: number }>(
      sqlite,
      `SELECT COUNT(*) AS n FROM issue_relations r JOIN issues b ON b.id = r.related_issue_id
         WHERE r.issue_id = ? AND b.project_id = ? AND b.key_id = 2`,
      newIssue1.id,
      copy.id
    );
    assert.equal(related.n, 1);

    const wiki = one<{ created_at: string; updated_at: string }>(
      sqlite,
      'SELECT created_at, updated_at FROM wikis WHERE project_id = ? AND name = ?',
      copy.id,
      bundle.wikis[0].name
    );
    assert.equal(wiki.created_at, '2024-01-02 03:04:05');
    assert.equal(wiki.updated_at, '2024-02-03 04:05:06');

    const role = one<{ role: string }>(sqlite, 'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?', copy.id, suzuki.id);
    assert.equal(role.role, 'admin');

    const fallbackImport = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { ...bundle, project: { ...bundle.project, project_key: 'FALLBACK', theme: 'unknown-theme' } },
    });
    assert.equal(fallbackImport.status, 201);
    const fallbackProject = one<{ theme: string }>(
      sqlite,
      'SELECT theme FROM projects WHERE project_key = ?',
      fallbackImport.data.project.project_key
    );
    assert.equal(fallbackProject.theme, 'indigo');
  });

  it('keeps hours from a bundle only when they are numbers', async () => {
    const { app, as } = await workspace();
    const imported = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('suzuki'),
      body: {
        project: { project_key: 'HRS', name: 'hours' },
        issues: [
          { key_id: 1, summary: 'a', estimated_hours: '<b>8</b>', actual_hours: '2.5' },
          { key_id: 2, summary: 'b', estimated_hours: 3, actual_hours: null },
          { key_id: 3, summary: 'c', estimated_hours: true, actual_hours: ' ' },
        ],
      },
    });
    assert.equal(imported.status, 201, JSON.stringify(imported.data));
    const hours = async (key: string) => {
      const { issue } = (await app.request(`/api/issues/${key}`, { headers: as('suzuki') })).data;
      return [issue.estimated_hours, issue.actual_hours];
    };
    assert.deepEqual(await hours('HRS-1'), [null, 2.5]);
    assert.deepEqual(await hours('HRS-2'), [3, null]);
    assert.deepEqual(await hours('HRS-3'), [null, null]);
  });

  it('round-trips assignees, reviewers, ball holder, watchers, archived, updated_at, and sets no-store', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const satoId = userId('sato');
    const suzukiId = userId('suzuki');
    const tanakaId = userId('tanaka');
    const pack = one<{ id: number }>(sqlite, "SELECT id FROM projects WHERE project_key = 'TASK'");
    sqlite.prepare('UPDATE projects SET archived = 1 WHERE id = ?').run(pack.id);

    const patched = await app.request('/api/issues/TASK-1', {
      method: 'PATCH',
      headers: as('admin'),
      body: {
        assignee_ids: [satoId, tanakaId],
        reviewer_ids: [suzukiId, satoId],
        ball_holder_id: tanakaId,
      },
    });
    assert.equal(patched.status, 200);
    sqlite.prepare("UPDATE issues SET updated_at = '2026-03-04 05:06:07.123' WHERE issue_key = 'TASK-1'").run();
    const task1Id = patched.data.issue.id as number;
    sqlite.prepare("INSERT INTO issue_watchers (issue_id, user_id, created_at) VALUES (?, ?, '2026-01-01 00:00:01')").run(task1Id, satoId);
    sqlite
      .prepare("INSERT INTO issue_watchers (issue_id, user_id, created_at) VALUES (?, ?, '2026-01-01 00:00:02')")
      .run(task1Id, suzukiId);

    const exported = await app.request('/api/projects/TASK/export/json', { headers: as('admin') });
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('cache-control'), 'no-store');
    const bundle = exported.data;
    assert.equal(bundle.project.archived, 1);

    const exp1 = bundle.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-1');
    assert.deepEqual(exp1.assignee_refs, [String(satoId), String(tanakaId)]);
    assert.deepEqual(exp1.reviewer_refs, [String(suzukiId), String(satoId)]);
    assert.equal(exp1.ball_ref, String(tanakaId));
    assert.deepEqual(exp1.watcher_refs, [String(satoId), String(suzukiId)]);
    assert.equal(exp1.updated_at, '2026-03-04 05:06:07.123');

    // Seeded TASK-2 has only issues.assignee_id without issue_assignees rows; export still populates assignee_refs.
    const task2 = one<{ assignee_id: number }>(sqlite, "SELECT assignee_id FROM issues WHERE issue_key = 'TASK-2'");
    const exp2 = bundle.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-2');
    assert.deepEqual(exp2.assignee_refs, [String(task2.assignee_id)]);
    assert.equal(exp2.ball_ref, null);

    const imported = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { ...bundle, project: { ...bundle.project, project_key: 'COPY' } },
    });
    assert.equal(imported.status, 201, JSON.stringify(imported.data));

    const copiedProj = one<{ archived: number }>(sqlite, "SELECT archived FROM projects WHERE project_key = 'COPY'");
    assert.equal(copiedProj.archived, 1);

    const copied1 = await app.request('/api/issues/COPY-1', { headers: as('admin') });
    assert.equal(copied1.status, 200);
    assert.equal(copied1.data.issue.assignee_id, satoId);
    assert.deepEqual(copied1.data.issue.assignee_ids, [satoId, tanakaId]);
    assert.deepEqual(copied1.data.issue.reviewer_ids, [suzukiId, satoId]);
    assert.equal(copied1.data.issue.ball_holder_id, tanakaId);
    assert.equal(copied1.data.issue.updated_at, '2026-03-04 05:06:07.123');
    assert.deepEqual(
      copied1.data.watchers.map((w: { user_id: number }) => w.user_id).sort((a: number, b: number) => a - b),
      [satoId, suzukiId].sort((a, b) => a - b)
    );

    const copied2 = await app.request('/api/issues/COPY-2', { headers: as('admin') });
    assert.deepEqual(copied2.data.issue.assignee_ids, [task2.assignee_id]);
    assert.equal(copied2.data.issue.ball_holder_id, null);
  });

  it('imports legacy bundles, rejects invalid updated_at/archived, and dedupes linked refs', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const satoId = userId('sato');
    const suzukiId = userId('suzuki');
    const tanakaId = userId('tanaka');
    const adminId = userId('admin');
    const beforeImport = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const imported = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'OLD', name: 'Legacy Bundle', archived: 'yes' },
        users: [
          { ref: 'u1', name: '佐藤 美咲', email: 'sato@tasklog.example', role: 'member' },
          { ref: 'u1', name: '佐藤 美咲', email: 'sato@tasklog.example', role: 'member', project_role: 'member' },
          { ref: 'u2', name: '田中 彩花', email: 'tanaka@tasklog.example', role: 'member' },
          { ref: 'u3', name: '重複 参照', email: 'dup@example.com', role: 'member' },
          { ref: 'u_none', name: '元メンバー', email: 'suzuki@tasklog.example', role: 'member', project_role: 'none' },
          { ref: 'u_none_sato', name: '同一人物別ref', email: 'none-sato@example.com', role: 'member', project_role: 'none' },
          { ref: 'u_none_admin', name: '元メンバー管理紐付', email: 'none-admin@example.com', role: 'member', project_role: 'none' },
        ],
        user_links: { u3: satoId, u_none_sato: satoId, u_none_admin: adminId },
        issues: [
          {
            key_id: 1,
            summary: '単一担当のみ',
            assignee_ref: 'u1',
            created_at: '2025-01-02T00:10:00+09:00',
            updated_at: '2025-01-02T00:10:00+09:00',
            comments: [
              { content: 'refなしの旧形式', author: '佐藤 美咲' },
              { content: 'refありだが未紐付け', author: '佐藤 美咲', author_ref: 'missing_ref' },
              { content: '外部ゲスト発言', author: '佐藤 美咲', author_ref: null },
            ],
          },
          { key_id: 2, summary: '不正日時オブジェクト', assignee_ref: 'u1', assignee_refs: [], updated_at: { bad: 1 } },
          {
            key_id: 3,
            summary: '不正日時文字列',
            assignee_ref: null,
            assignee_refs: ['u2', 'u1', 'u3'],
            ball_ref: 'u1',
            updated_at: 'not-a-date',
          },
          { key_id: 4, summary: '存在しない日付', updated_at: '2026-02-30 00:00:00' },
          { key_id: 5, summary: '未来の日時', updated_at: tomorrow },
          {
            key_id: 6,
            summary: 'none参入拒否',
            created_by_ref: 'u_none',
            assignee_refs: ['u_none', 'u_none_sato', 'u_none_admin', 'u1'],
            reviewer_refs: ['u_none', 'u_none_sato', 'u_none_admin'],
            ball_ref: 'u_none_admin',
            watcher_refs: ['u_none', 'u_none_sato', 'u_none_admin'],
          },
          { key_id: 7, summary: '更新日時のみ指定', updated_at: '2026-03-04T14:06:07.250+09:00' },
          {
            key_id: 8,
            summary: 'マイクロ秒とコロンなしオフセット',
            created_at: '2024-01-02T03:04:05.123456Z',
            updated_at: '2024-01-02T03:04:05+0900',
          },
          { key_id: 9, summary: '秒なし・小文字・日付のみ', created_at: '2024-01-02t03:04z', updated_at: '2024-01-02' },
          {
            key_id: 10,
            summary: 'SQLite形式オフセット前スペース',
            created_at: '2024-02-03 12:34:56 +09:00',
            updated_at: '2024-02-03 12:34:56 Z',
          },
        ],
      },
    });
    const afterImport = new Date().toISOString().replace('T', ' ').slice(0, 19);
    assert.equal(imported.status, 201, JSON.stringify(imported.data));
    const proj = one<{ archived: number }>(sqlite, "SELECT archived FROM projects WHERE project_key = 'OLD'");
    assert.equal(proj.archived, 0);

    const old1 = await app.request('/api/issues/OLD-1', { headers: as('admin') });
    assert.equal(old1.data.issue.assignee_id, satoId);
    assert.deepEqual(old1.data.issue.assignee_ids, [satoId]);
    assert.deepEqual(old1.data.issue.reviewer_ids, []);
    assert.equal(old1.data.issue.ball_holder_id, null);
    assert.deepEqual(old1.data.watchers, []);
    assert.equal(old1.data.issue.updated_at, '2025-01-01 15:10:00');
    assert.equal(old1.data.issue.created_at, '2025-01-01 15:10:00');
    assert.deepEqual(
      old1.data.comments.map((cm: { created_by: number }) => cm.created_by),
      [satoId, adminId, adminId]
    );

    for (const key of ['OLD-2', 'OLD-4', 'OLD-5']) {
      const det = await app.request(`/api/issues/${key}`, { headers: as('admin') });
      assert.match(det.data.issue.updated_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, key);
      assert.ok(det.data.issue.updated_at >= beforeImport && det.data.issue.updated_at <= afterImport, key);
    }

    const old3 = await app.request('/api/issues/OLD-3', { headers: as('admin') });
    assert.equal(old3.data.issue.assignee_id, tanakaId);
    assert.deepEqual(old3.data.issue.assignee_ids, [tanakaId, satoId]);
    assert.equal(old3.data.issue.ball_holder_id, satoId);
    assert.ok(old3.data.issue.updated_at >= beforeImport && old3.data.issue.updated_at <= afterImport);

    const old6 = await app.request('/api/issues/OLD-6', { headers: as('admin') });
    assert.equal(old6.data.issue.created_by, suzukiId);
    assert.deepEqual(old6.data.issue.assignee_ids, [satoId]);
    assert.deepEqual(old6.data.issue.reviewer_ids, []);
    assert.equal(old6.data.issue.ball_holder_id, null);
    assert.deepEqual(old6.data.watchers, []);
    const oldMembers = (
      sqlite
        .prepare("SELECT user_id FROM project_members WHERE project_id = (SELECT id FROM projects WHERE project_key = 'OLD')")
        .all() as { user_id: number }[]
    ).map((r) => r.user_id);
    assert.equal(oldMembers.includes(suzukiId), false);

    const old7 = await app.request('/api/issues/OLD-7', { headers: as('admin') });
    assert.equal(old7.data.issue.updated_at, '2026-03-04 05:06:07.250');
    assert.equal(old7.data.issue.created_at, '2026-03-04 05:06:07.250');

    const old8 = await app.request('/api/issues/OLD-8', { headers: as('admin') });
    assert.equal(old8.data.issue.created_at, '2024-01-02 03:04:05.123');
    assert.equal(old8.data.issue.updated_at, '2024-01-01 18:04:05');

    const old9 = await app.request('/api/issues/OLD-9', { headers: as('admin') });
    assert.equal(old9.data.issue.created_at, '2024-01-02 03:04:00');
    assert.equal(old9.data.issue.updated_at, '2024-01-02 00:00:00');

    const old10 = await app.request('/api/issues/OLD-10', { headers: as('admin') });
    assert.equal(old10.data.issue.created_at, '2024-02-03 03:34:56');
    assert.equal(old10.data.issue.updated_at, '2024-02-03 12:34:56');
  });

  it('filters out former members even when they authored issues or comments, while keeping space admins', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const task = one<{ id: number }>(sqlite, "SELECT id FROM projects WHERE project_key = 'TASK'");
    const addPerson = (handle: string, role = 'member') =>
      Number(
        sqlite
          .prepare(
            "INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES (?, ?, ?, '', ?, 'active', '#4655C4')"
          )
          .run(handle, `${handle}@example.com`, handle, role).lastInsertRowid
      );
    const [gone, staying, boss, watcherAdmin] = [
      addPerson('gone'),
      addPerson('staying'),
      addPerson('boss', 'admin'),
      addPerson('watcher_admin', 'admin'),
    ];
    for (const id of [gone, staying]) {
      sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')").run(task.id, id);
    }

    const satoId = userId('sato');
    const issue1 = one<{ id: number }>(sqlite, "SELECT id FROM issues WHERE issue_key = 'TASK-1'");
    const issue2 = one<{ id: number }>(sqlite, "SELECT id FROM issues WHERE issue_key = 'TASK-2'");
    const issue3 = one<{ id: number }>(sqlite, "SELECT id FROM issues WHERE issue_key = 'TASK-3'");

    sqlite.prepare('UPDATE issues SET assignee_id = ? WHERE id = ?').run(satoId, issue1.id);
    sqlite.prepare('UPDATE issues SET assignee_id = ?, created_by = ? WHERE id = ?').run(gone, gone, issue3.id);
    sqlite
      .prepare("INSERT INTO issue_comments (issue_id, content, change_log_json, created_by) VALUES (?, '元メンバーのコメント', '[]', ?)")
      .run(issue1.id, gone);
    for (const [uid, role] of [
      [satoId, 'assignee'],
      [gone, 'assignee'],
      [staying, 'assignee'],
      [gone, 'reviewer'],
      [staying, 'reviewer'],
      [boss, 'reviewer'],
    ] as const) {
      sqlite.prepare('INSERT INTO issue_assignees (issue_id, user_id, role) VALUES (?, ?, ?)').run(issue1.id, uid, role);
    }
    sqlite.prepare('INSERT INTO issue_ball_holders (issue_id, user_id) VALUES (?, ?), (?, ?)').run(issue1.id, gone, issue2.id, boss);
    for (const uid of [gone, staying, boss, watcherAdmin]) {
      sqlite.prepare('INSERT INTO issue_watchers (issue_id, user_id) VALUES (?, ?)').run(issue1.id, uid);
    }
    sqlite.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(task.id, gone);

    const bundle = (await app.request('/api/projects/TASK/export/json', { headers: as('admin') })).data;
    assert.equal(
      bundle.users.some((u: { ref: string }) => u.ref === String(gone)),
      false
    );
    const goneAuthor = bundle.authors.find((u: { ref: string }) => u.ref === String(gone));
    assert.equal(goneAuthor.email, 'gone@example.com');
    const bossAdmin = bundle.space_admins.find((u: { ref: string }) => u.ref === String(boss));
    assert.equal(bossAdmin.email, 'boss@example.com');
    const watcherEntry = bundle.space_admins.find((u: { ref: string }) => u.ref === String(watcherAdmin));
    assert.equal(watcherEntry.email, 'watcher_admin@example.com');
    assert.equal(
      bundle.users.some((u: { ref: string }) => u.ref === String(boss) || u.ref === String(watcherAdmin)),
      false
    );
    const exp1 = bundle.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-1');
    const exp2 = bundle.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-2');
    const exp3 = bundle.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-3');
    assert.deepEqual(exp1.assignee_refs, [String(satoId), String(staying)]);
    assert.deepEqual(exp1.reviewer_refs, [String(staying), String(boss)]);
    assert.equal(exp1.ball_ref, null);
    assert.deepEqual(exp1.watcher_refs, [String(staying), String(boss), String(watcherAdmin)]);
    assert.equal(exp2.ball_ref, String(boss));
    assert.equal(exp3.assignee_ref, null);
    assert.deepEqual(exp3.assignee_refs, []);

    const restored = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { ...bundle, project: { ...bundle.project, project_key: 'RESTORE' } },
    });
    assert.equal(restored.status, 201, JSON.stringify(restored.data));
    const memberIds = (
      sqlite.prepare('SELECT user_id FROM project_members WHERE project_id = ?').all(restored.data.project.id) as { user_id: number }[]
    ).map((r) => r.user_id);
    assert.equal(memberIds.includes(gone), false);
    assert.equal(memberIds.includes(staying), true);
    assert.equal(memberIds.includes(boss), false);
    assert.equal(memberIds.includes(watcherAdmin), false);

    const r1 = await app.request('/api/issues/RESTORE-1', { headers: as('admin') });
    assert.deepEqual(r1.data.issue.assignee_ids, [satoId, staying]);
    assert.deepEqual(r1.data.issue.reviewer_ids, [staying, boss]);
    assert.equal(r1.data.issue.ball_holder_id, null);
    assert.deepEqual(
      r1.data.watchers.map((w: { user_id: number }) => w.user_id).sort((a: number, b: number) => a - b),
      [staying, boss, watcherAdmin].sort((a, b) => a - b)
    );
    assert.ok(
      r1.data.comments.some(
        (cm: { content: string; created_by: number }) => cm.content === '元メンバーのコメント' && cm.created_by === gone
      )
    );
    const r2 = await app.request('/api/issues/RESTORE-2', { headers: as('admin') });
    assert.equal(r2.data.issue.ball_holder_id, boss);

    // Baseline (1d60efe) compatibility: older importers ignore `space_admins`/`authors` and treat unknown/'none'
    // `project_role` on `users` as `'member'`, so watcher-only/non-member space admins must not appear in `users`.
    const compatRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        ...bundle,
        project: { ...bundle.project, project_key: 'COMPAT_1D6' },
        users: bundle.users.map(({ ref, name, email, role, project_role }: Record<string, unknown>) => ({
          ref,
          name,
          email,
          role,
          ...(['admin', 'member', 'guest'].includes(String(project_role)) ? { project_role } : {}),
        })),
        space_admins: undefined,
        authors: undefined,
      },
    });
    assert.equal(compatRes.status, 201, JSON.stringify(compatRes.data));
    const compatMembers = (
      sqlite.prepare('SELECT user_id FROM project_members WHERE project_id = ?').all(compatRes.data.project.id) as { user_id: number }[]
    ).map((r) => r.user_id);
    assert.equal(compatMembers.includes(gone), false);
    assert.equal(compatMembers.includes(boss), false);
    assert.equal(compatMembers.includes(watcherAdmin), false);
    assert.equal(compatMembers.includes(staying), true);

    const bossKey = 'pk_boss_verify_self_restore';
    sqlite.prepare("INSERT INTO api_keys (user_id, api_key, memo) VALUES (?, ?, 'boss')").run(boss, bossKey);
    const selfRestored = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: { 'X-API-Key': bossKey },
      body: { ...bundle, project: { ...bundle.project, project_key: 'BOSS_SELF' } },
    });
    assert.equal(selfRestored.status, 201, JSON.stringify(selfRestored.data));
    const bossSelfMembers = (
      sqlite.prepare('SELECT user_id FROM project_members WHERE project_id = ?').all(selfRestored.data.project.id) as { user_id: number }[]
    ).map((r) => r.user_id);
    assert.equal(bossSelfMembers.includes(boss), false);

    // Cross-space restore where boss does not yet exist (or is non-admin) adds boss as member for ball-holder-only participation.
    const bossRef = String(boss);
    const notBoss = (refs: string[] = []) => refs.filter((r) => r !== bossRef);
    const crossSpaceBundle = {
      ...bundle,
      project: { ...bundle.project, project_key: 'CROSS_BOSS' },
      space_admins: bundle.space_admins.map((u: { ref: string; email: string }) =>
        u.ref === bossRef ? { ...u, email: 'boss-remote@example.com' } : u
      ),
      issues: bundle.issues.map((item: Record<string, unknown>) => ({
        ...item,
        assignee_ref: item.assignee_ref === bossRef ? null : item.assignee_ref,
        assignee_refs: notBoss(item.assignee_refs as string[]),
        reviewer_refs: notBoss(item.reviewer_refs as string[]),
        watcher_refs: notBoss(item.watcher_refs as string[]),
      })),
    };
    const crossRestored = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: crossSpaceBundle,
    });
    assert.equal(crossRestored.status, 201, JSON.stringify(crossRestored.data));
    const remoteBoss = one<{ id: number }>(sqlite, "SELECT id FROM users WHERE email = 'boss-remote@example.com'");
    const cross2 = await app.request('/api/issues/CROSS_BOSS-2', { headers: as('admin') });
    assert.equal(cross2.data.issue.ball_holder_id, remoteBoss.id);
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        crossRestored.data.project.id,
        remoteBoss.id
      ).role,
      'member'
    );

    const mixedAdminBundle = {
      format: 'tasklog-space-export-v1',
      projects: [
        {
          project: { project_key: 'MA_MEM', name: 'Admin Member' },
          users: [{ ref: String(boss), name: 'boss', email: 'boss@example.com', role: 'member', project_role: 'admin' }],
          issues: [{ key_id: 1, summary: '管理者メンバー', assignee_refs: [String(boss)] }],
        },
        {
          ...bundle,
          project: { ...bundle.project, project_key: 'MA_WATCH' },
        },
      ],
    };
    const mixedRes = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: mixedAdminBundle });
    assert.equal(mixedRes.status, 201, JSON.stringify(mixedRes.data));
    const maMemMembers = (
      sqlite.prepare('SELECT user_id FROM project_members WHERE project_id = ?').all(mixedRes.data.projects[0].project.id) as {
        user_id: number;
      }[]
    ).map((r) => r.user_id);
    const maWatchMembers = (
      sqlite.prepare('SELECT user_id FROM project_members WHERE project_id = ?').all(mixedRes.data.projects[1].project.id) as {
        user_id: number;
      }[]
    ).map((r) => r.user_id);
    assert.equal(maMemMembers.includes(boss), true);
    assert.equal(maWatchMembers.includes(boss), false);

    // Non-admin import skips other users' watches, so skipped watcher (or author-only) space_admins do not get project membership.
    const tanakaId = userId('tanaka');
    const skipWatchRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('suzuki'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'MEM_SKIP_SA', name: 'Member Skips SpaceAdmin Watch' },
        space_admins: [{ ref: 'sa_skip', name: '田中 健太', email: 'tanaka@tasklog.example', role: 'member' }],
        issues: [{ key_id: 1, summary: 'スキップ監視', created_by_ref: 'sa_skip', watcher_refs: ['sa_skip'] }],
      },
    });
    assert.equal(skipWatchRes.status, 201, JSON.stringify(skipWatchRes.data));
    assert.equal(
      sqlite.prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?').get(skipWatchRes.data.project.id, tanakaId),
      undefined
    );
    const skipWatchIssue = await app.request('/api/issues/MEM_SKIP_SA-1', { headers: as('admin') });
    assert.equal(
      skipWatchIssue.data.watchers.some((w: { user_id: number }) => w.user_id === tanakaId),
      false
    );

    // Admin import restoring only authorship (not issue participation) for a space_admins entry grants no project membership.
    const authOnlySaRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'ADM_AUTH_SA', name: 'Author Only SpaceAdmin' },
        space_admins: [{ ref: 'sa_auth', name: '田中 健太', email: 'tanaka@tasklog.example', role: 'member' }],
        issues: [
          {
            key_id: 1,
            summary: '作成者のみ',
            created_by_ref: 'sa_auth',
            comments: [{ content: '元管理者コメント', author_ref: 'sa_auth' }],
          },
        ],
      },
    });
    assert.equal(authOnlySaRes.status, 201, JSON.stringify(authOnlySaRes.data));
    assert.equal(
      sqlite.prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?').get(authOnlySaRes.data.project.id, tanakaId),
      undefined
    );
    const authOnlySaIssue = await app.request('/api/issues/ADM_AUTH_SA-1', { headers: as('admin') });
    assert.equal(authOnlySaIssue.data.issue.created_by, tanakaId);
    assert.equal(authOnlySaIssue.data.comments[0].created_by, tanakaId);

    const r3 = await app.request('/api/issues/RESTORE-3', { headers: as('admin') });
    assert.equal(r3.data.issue.assignee_id, null);
    assert.equal(r3.data.issue.created_by, gone);
  });

  it('exports the members of one read and no account its reader may not list, and links authors apart from project roles', async () => {
    const { DB, app, sqlite, as, userId } = await workspace();
    const task = one<{ id: number }>(sqlite, "SELECT id FROM projects WHERE project_key = 'TASK'");
    const addPerson = (handle: string, role: string, status = 'active') =>
      Number(
        sqlite
          .prepare("INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES (?, ?, ?, '', ?, ?)")
          .run(handle, `${handle}@example.com`, handle, role, status).lastInsertRowid
      );
    const [leaving, offAdmin, onAdmin] = [addPerson('leaving', 'member'), addPerson('off', 'admin', 'suspended'), addPerson('on', 'admin')];
    sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'guest')").run(task.id, leaving);
    const spaceGuest = addPerson('spaceguest', 'guest');
    sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')").run(task.id, spaceGuest);
    const issue1 = one<{ id: number }>(sqlite, "SELECT id FROM issues WHERE issue_key = 'TASK-1'");
    for (const id of [offAdmin, onAdmin]) sqlite.prepare('INSERT INTO issue_watchers (issue_id, user_id) VALUES (?, ?)').run(issue1.id, id);

    // A member who leaves after the members were read is exported with the role read then.
    const prepare = DB.prepare.bind(DB);
    DB.prepare = (sql: string) => {
      if (sql.startsWith('SELECT id, name, email, role, status FROM users'))
        sqlite.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(task.id, leaving);
      return prepare(sql);
    };
    const asAdmin = (await app.request('/api/projects/TASK/export/json', { headers: as('admin') })).data;
    DB.prepare = prepare;
    const refsOf = (list: { ref: string }[] = []) => list.map((u) => u.ref);
    const exported = (id: number) => asAdmin.users.find((u: { ref: string }) => u.ref === String(id));
    assert.equal(exported(leaving).project_role, 'guest');
    // Only a guest of the space is marked as one: a guest of the project alone is not.
    assert.deepEqual(
      [exported(spaceGuest), 'space_guest' in exported(leaving)],
      [
        {
          ref: String(spaceGuest),
          name: 'spaceguest',
          email: 'spaceguest@example.com',
          role: 'guest',
          project_role: 'member',
          space_guest: true,
        },
        false,
      ]
    );
    // A suspended space admin outside the project is listed for a space admin, as the user list does, and for nobody else.
    assert.deepEqual(refsOf(asAdmin.space_admins), [String(offAdmin), String(onAdmin)]);
    const asMember = (await app.request('/api/projects/TASK/export/json', { headers: as('suzuki') })).data;
    assert.deepEqual(refsOf(asMember.space_admins), [String(onAdmin)]);
    assert.equal(JSON.stringify(asMember).includes('off@example.com'), false);
    assert.deepEqual(asMember.issues[0].watcher_refs, [String(onAdmin)]);

    // An author and a space admin outside the project may be one account: the author entry says nothing of a role.
    const sameAccount = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'SAMEACC', name: 'Same Account' },
        users: [{ ref: 'sa', name: '管理者', email: 'sa@example.com', role: 'member', project_role: 'none', space_admin: true }],
        authors: [{ ref: 'old', name: '過去の作者', email: 'old@example.com', role: 'member' }],
        user_links: { sa: onAdmin, old: onAdmin },
        issues: [{ key_id: 1, summary: '同じ人', created_by_ref: 'old', watcher_refs: ['sa'] }],
      },
    });
    assert.equal(sameAccount.status, 201, JSON.stringify(sameAccount.data));
    assert.equal(one<{ created_by: number }>(sqlite, "SELECT created_by FROM issues WHERE issue_key = 'SAMEACC-1'").created_by, onAdmin);

    // Who wrote a record may be listed by another project of the bundle only, as before. Taking part in an issue may not.
    const satoId = userId('sato');
    const shared = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-space-export-v1',
        projects: [
          {
            project: { project_key: 'SHA', name: 'A' },
            users: [{ ref: 'a1', name: '佐藤 美咲', email: 'sato@tasklog.example', role: 'member' }],
          },
          {
            project: { project_key: 'SHB', name: 'B' },
            issues: [
              { key_id: 1, summary: 'Aの人', created_by_ref: 'a1', assignee_ref: 'a1', comments: [{ content: 'c', author_ref: 'a1' }] },
            ],
          },
        ],
      },
    });
    assert.equal(shared.status, 201, JSON.stringify(shared.data));
    const row = one<{ id: number; created_by: number; assignee_id: number | null }>(
      sqlite,
      "SELECT id, created_by, assignee_id FROM issues WHERE issue_key = 'SHB-1'"
    );
    const comment = one<{ created_by: number }>(sqlite, 'SELECT created_by FROM issue_comments WHERE issue_id = ?', row.id);
    const members = sqlite
      .prepare("SELECT user_id FROM project_members WHERE project_id = (SELECT id FROM projects WHERE project_key = 'SHB')")
      .all();
    assert.deepEqual([row.created_by, comment.created_by, row.assignee_id, members.length], [satoId, satoId, null, 1]);

    // One address is one invite: two entries that give it different roles are refused.
    const twoRoles = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'TWOROLE', name: 'Two Roles' },
        authors: [
          { ref: 'x1', name: '新しい人', email: 'two-roles@example.com', role: 'guest' },
          { ref: 'x2', name: '新しい人', email: 'two-roles@example.com', role: 'member' },
        ],
      },
    });
    assert.deepEqual([twoRoles.status, sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TWOROLE'").get()], [400, undefined]);
  });

  it('isolates participant refs per project during multi-project bundle import', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const satoId = userId('sato');
    const tanakaId = userId('tanaka');
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-space-export-v1',
        projects: [
          {
            project: { project_key: 'MPA', name: 'Project A' },
            users: [{ ref: 'a1', name: '佐藤 美咲', email: 'sato@tasklog.example', role: 'member' }],
            issues: [
              {
                key_id: 1,
                summary: '境界越え参照',
                assignee_refs: ['a1', 'b1'],
                reviewer_refs: ['b1'],
                ball_ref: 'b1',
                watcher_refs: ['a1', 'b1'],
              },
            ],
          },
          {
            project: { project_key: 'MPB', name: 'Project B' },
            users: [{ ref: 'b1', name: '田中 彩花', email: 'tanaka@tasklog.example', role: 'member' }],
            issues: [{ key_id: 1, summary: 'Bの課題', assignee_refs: ['b1'], reviewer_refs: ['b1'], ball_ref: 'b1' }],
          },
        ],
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));

    const mpa = await app.request('/api/issues/MPA-1', { headers: as('admin') });
    assert.deepEqual(mpa.data.issue.assignee_ids, [satoId]);
    assert.deepEqual(mpa.data.issue.reviewer_ids, []);
    assert.equal(mpa.data.issue.ball_holder_id, null);
    assert.deepEqual(
      mpa.data.watchers.map((w: { user_id: number }) => w.user_id),
      [satoId]
    );
    const mpaMembers = (
      sqlite
        .prepare("SELECT user_id FROM project_members WHERE project_id = (SELECT id FROM projects WHERE project_key = 'MPA')")
        .all() as { user_id: number }[]
    ).map((r) => r.user_id);
    assert.equal(mpaMembers.includes(tanakaId), false);

    const mpb = await app.request('/api/issues/MPB-1', { headers: as('admin') });
    assert.deepEqual(mpb.data.issue.assignee_ids, [tanakaId]);
    assert.deepEqual(mpb.data.issue.reviewer_ids, [tanakaId]);
    assert.equal(mpb.data.issue.ball_holder_id, tanakaId);

    const beforeProjects = one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n;
    const beforeUsers = one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n;
    const conflict = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-space-export-v1',
        projects: [
          {
            project: { project_key: 'CA', name: 'Conflict A' },
            users: [
              { ref: 'new', name: '未登録 ユーザー', email: 'stranger@example.com', role: 'member' },
              { ref: '1', name: '佐藤 美咲', email: 'sato@tasklog.example', role: 'member' },
            ],
          },
          {
            project: { project_key: 'CB', name: 'Conflict B' },
            users: [{ ref: '1', name: '田中 彩花', email: 'tanaka@tasklog.example', role: 'member' }],
          },
        ],
      },
    });
    assert.equal(conflict.status, 400);
    assert.equal(conflict.data.error.code, 'IMPORT_FAILED');
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n, beforeProjects);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n, beforeUsers);

    const roleConflict = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'RC', name: 'Role Conflict' },
        users: [
          { ref: 'new', name: '未登録 ユーザー', email: 'stranger@example.com', role: 'member' },
          { ref: '1', name: '佐藤 美咲', email: 'sato@tasklog.example', role: 'member', project_role: 'none' },
          { ref: '1', name: '佐藤 美咲', email: 'sato@tasklog.example', role: 'member', project_role: 'member' },
        ],
      },
    });
    assert.equal(roleConflict.status, 400);
    assert.equal(roleConflict.data.error.code, 'IMPORT_FAILED');
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n, beforeProjects);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n, beforeUsers);

    const spaceRoleConflict = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'SRC', name: 'Space Role Conflict' },
        users: [
          { ref: '1', name: '未登録', email: 'stranger@example.com', role: 'guest' },
          { ref: '1', name: '未登録', email: 'stranger@example.com', role: 'member' },
        ],
      },
    });
    assert.equal(spaceRoleConflict.status, 400);
    assert.equal(spaceRoleConflict.data.error.code, 'IMPORT_FAILED');
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n, beforeProjects);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n, beforeUsers);

    const memberWatchRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('suzuki'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'MEMW', name: 'Member Watch Import' },
        users: [
          { ref: 's', name: '佐藤 美咲', email: 'sato@tasklog.example', role: 'member' },
          { ref: 'z', name: '鈴木 健太', email: 'suzuki@tasklog.example', role: 'member' },
        ],
        issues: [{ key_id: 1, summary: '他人のウォッチは付かない', watcher_refs: ['s', 'z'] }],
      },
    });
    assert.equal(memberWatchRes.status, 201, JSON.stringify(memberWatchRes.data));
    const memW = await app.request('/api/issues/MEMW-1', { headers: as('suzuki') });
    assert.deepEqual(
      memW.data.watchers.map((w: { user_id: number }) => w.user_id),
      [userId('suzuki')]
    );

    const guestBundle = {
      format: 'tasklog-export-v1',
      project: { project_key: 'PGR', name: 'Project Guest Restore' },
      users: [{ ref: 's', name: '佐藤 美咲', email: 'sato@tasklog.example', role: 'member', project_role: 'guest' }],
      issues: [{ key_id: 1, summary: 'ゲスト権限復元', watcher_refs: ['s'] }],
    };
    const guestRes = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: guestBundle });
    assert.equal(guestRes.status, 201, JSON.stringify(guestRes.data));
    const satoRole = one<{ role: string }>(
      sqlite,
      'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
      guestRes.data.project.id,
      satoId
    );
    assert.equal(satoRole.role, 'guest');

    const spaceGuestId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES ('sg', 'sg@example.com', 'Space Guest', '', 'guest', 'active', '#4655C4')"
        )
        .run().lastInsertRowid
    );
    const spaceGuestBundle = {
      format: 'tasklog-export-v1',
      project: { project_key: 'SGR', name: 'Space Guest Project Guest' },
      users: [{ ref: 'sg', name: 'Space Guest', email: 'sg@example.com', role: 'guest', project_role: 'guest' }],
    };
    const spaceGuestRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: spaceGuestBundle,
    });
    assert.equal(spaceGuestRes.status, 201, JSON.stringify(spaceGuestRes.data));
    const sgRole = one<{ role: string }>(
      sqlite,
      'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
      spaceGuestRes.data.project.id,
      spaceGuestId
    );
    assert.equal(sgRole.role, 'guest');

    const linkedRoleConflict = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-space-export-v1',
        projects: [
          {
            project: { project_key: 'LRC1', name: 'Clean First' },
            users: [{ ref: 'new', name: '未登録 ユーザー', email: 'stranger@example.com', role: 'member' }],
          },
          {
            project: { project_key: 'LRC2', name: 'Linked Role Conflict' },
            users: [
              { ref: 'r1', name: 'ユーザーA', email: 'a@example.com', role: 'member', project_role: 'guest' },
              { ref: 'r2', name: 'ユーザーB', email: 'b@example.com', role: 'member', project_role: 'member' },
            ],
          },
        ],
        user_links: { r1: satoId, r2: satoId },
      },
    });
    assert.equal(linkedRoleConflict.status, 400);
    assert.equal(linkedRoleConflict.data.error.code, 'IMPORT_FAILED');
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n, beforeProjects + 3);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n, beforeUsers + 1);

    const adminSpaceConflict1 = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'ASC1', name: 'Guest Then Admin' },
        users: [
          { ref: 'r1', name: 'A', email: 'a@example.com', role: 'member', project_role: 'guest' },
          { ref: 'r2', name: 'B', email: 'b@example.com', role: 'member', project_role: 'none', space_admin: true },
        ],
        user_links: { r1: satoId, r2: satoId },
      },
    });
    const adminSpaceConflict2 = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'ASC2', name: 'Admin Then Guest' },
        users: [
          { ref: 'r2', name: 'B', email: 'b@example.com', role: 'member', project_role: 'none', space_admin: true },
          { ref: 'r1', name: 'A', email: 'a@example.com', role: 'member', project_role: 'guest' },
        ],
        user_links: { r1: satoId, r2: satoId },
      },
    });
    const importerRoleConflict = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'IRC', name: 'Importer Conflict' },
        users: [
          { ref: 'r1', name: 'A', email: 'a@example.com', role: 'member', project_role: 'guest' },
          { ref: 'r2', name: 'B', email: 'b@example.com', role: 'member', project_role: 'member' },
        ],
        user_links: { r1: userId('admin'), r2: userId('admin') },
      },
    });
    const inviteSpaceRoleConflict = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'ISRC', name: 'Invite Space Role Conflict' },
        users: [
          { ref: 'n1', name: '招待1', email: 'new-conflict@example.com', role: 'guest', project_role: 'member' },
          { ref: 'n2', name: '招待2', email: 'new-conflict@example.com', role: 'member', project_role: 'member' },
        ],
      },
    });
    for (const bad of [adminSpaceConflict1, adminSpaceConflict2, importerRoleConflict, inviteSpaceRoleConflict]) {
      assert.equal(bad.status, 400);
      assert.equal(bad.data.error.code, 'IMPORT_FAILED');
    }
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n, beforeProjects + 3);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n, beforeUsers + 1);
  });

  it('allows explicit user_links overrides, rejects separate-ref space_admin contradictions, isolates authors, and rolls back batch failures', async () => {
    const { DB, app, sqlite, as, userId } = await workspace();
    const satoId = userId('sato');
    const tanakaId = userId('tanaka');

    // Different explicit user_links (or null exclusion) on identical email must succeed.
    const dupUsers = [
      { ref: 'r1', name: 'A', email: 'same@example.com', role: 'member', project_role: 'guest' },
      { ref: 'r2', name: 'B', email: 'same@example.com', role: 'member', project_role: 'member' },
    ];
    const overrideRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'OVR1', name: 'Override Split' },
        users: dupUsers,
        user_links: { r1: satoId, r2: tanakaId },
      },
    });
    assert.equal(overrideRes.status, 201, JSON.stringify(overrideRes.data));
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        overrideRes.data.project.id,
        satoId
      ).role,
      'guest'
    );
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        overrideRes.data.project.id,
        tanakaId
      ).role,
      'member'
    );

    const nullOverrideRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'OVR2', name: 'Override Null' },
        users: dupUsers,
        user_links: { r1: null, r2: satoId },
      },
    });
    assert.equal(nullOverrideRes.status, 201, JSON.stringify(nullOverrideRes.data));

    // Separate refs resolving to the same target must reject contradictory space_admin flags in either order.
    const curProjects = one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n;
    const curUsers = one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n;
    for (const users of [
      [
        { ref: 'r1', name: 'A', email: 'CONFLICT@example.com', role: 'member', project_role: 'none' },
        { ref: 'r2', name: 'B', email: 'conflict@example.com', role: 'member', project_role: 'none', space_admin: true },
      ],
      [
        { ref: 'r2', name: 'B', email: 'conflict@example.com', role: 'member', project_role: 'none', space_admin: true },
        { ref: 'r1', name: 'A', email: 'CONFLICT@example.com', role: 'member', project_role: 'none' },
      ],
    ]) {
      const bad = await app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: { format: 'tasklog-export-v1', project: { project_key: 'SAC', name: 'Space Admin Conflict' }, users },
      });
      assert.equal(bad.status, 400);
      assert.equal(bad.data.error.code, 'IMPORT_FAILED');
    }
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n, curProjects);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n, curUsers);

    // Entries in `authors` never grant membership even if tampered with project_role/space_admin.
    const authorRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'AUTH1', name: 'Authors Isolated' },
        users: [{ ref: 'm', name: '佐藤', email: 'sato@tasklog.example', role: 'member', project_role: 'member' }],
        authors: [
          { ref: 'ex', name: '元メンバー', email: 'suzuki@tasklog.example', role: 'member', project_role: 'admin', space_admin: true },
        ],
        issues: [{ key_id: 1, summary: '元著者', created_by_ref: 'ex', assignee_refs: ['m', 'ex'], reviewer_refs: ['ex'] }],
      },
    });
    assert.equal(authorRes.status, 201, JSON.stringify(authorRes.data));
    const authMembers = (
      sqlite.prepare('SELECT user_id FROM project_members WHERE project_id = ?').all(authorRes.data.project.id) as { user_id: number }[]
    ).map((r) => r.user_id);
    assert.equal(authMembers.includes(userId('suzuki')), false);
    const authIssue = await app.request('/api/issues/AUTH1-1', { headers: as('admin') });
    assert.equal(authIssue.data.issue.created_by, userId('suzuki'));
    assert.deepEqual(authIssue.data.issue.assignee_ids, [satoId]);
    assert.deepEqual(authIssue.data.issue.reviewer_ids, []);

    // Entries in `space_admins` ignore tampered `project_role` and never add `project_members` to an existing space admin.
    const adminWatcherRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'SA_WATCH', name: 'Space Admin Watcher Only' },
        space_admins: [{ ref: 'sa', name: '管理者', email: 'admin@tasklog.example', role: 'member', project_role: 'admin' }],
        issues: [{ key_id: 1, summary: 'watch only', watcher_refs: ['sa'] }],
      },
    });
    assert.equal(adminWatcherRes.status, 201, JSON.stringify(adminWatcherRes.data));
    assert.equal(
      sqlite
        .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
        .get(adminWatcherRes.data.project.id, userId('admin')),
      undefined
    );
    const saWatchIssue = await app.request('/api/issues/SA_WATCH-1', { headers: as('admin') });
    assert.deepEqual(
      saWatchIssue.data.watchers.map((w: { user_id: number }) => w.user_id),
      [userId('admin')]
    );

    // Inject a failure during reviewer persistence and verify invited user + project rollback leaves retries clean.
    let failNextReviewer = true;
    const wrappedDb = {
      prepare(sql: string) {
        const stmt = DB.prepare(sql);
        if (!sql.includes('INSERT INTO issue_assignees')) return stmt;
        return {
          bind(...params: unknown[]) {
            const bound = stmt.bind(...params);
            if (failNextReviewer && params[2] === 'reviewer') {
              failNextReviewer = false;
              return Object.assign(bound, {
                _execSync() {
                  throw new Error('simulated reviewer failure');
                },
              });
            }
            return bound;
          },
        } as unknown as D1PreparedStatement;
      },
      batch(stmts: D1PreparedStatement[]) {
        return DB.batch(stmts);
      },
    } as unknown as D1Database;
    const flakyApp = createRouteApp({ DB: wrappedDb, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/migration/json/import': jsonImportRoute,
      '/api/issues/:key': issueRoute,
    });
    const rollbackBundle = {
      format: 'tasklog-export-v1',
      project: { project_key: 'RECOVER', name: 'Rollback Recovery' },
      users: [{ ref: 'inv', name: '新規 招待', email: 'recover-invite@example.com', role: 'member', project_role: 'member' }],
      issues: [{ key_id: 1, summary: '復元対象', reviewer_refs: ['inv'] }],
    };
    const beforeRollbackProjects = one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n;
    const beforeRollbackUsers = one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n;
    const failedImport = await flakyApp.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: rollbackBundle,
    });
    assert.equal(failedImport.status, 400);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n, beforeRollbackProjects);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n, beforeRollbackUsers);

    const retriedImport = await flakyApp.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: rollbackBundle,
    });
    assert.equal(retriedImport.status, 201, JSON.stringify(retriedImport.data));
    assert.equal(retriedImport.data.project.project_key, 'RECOVER');
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM projects').n, beforeRollbackProjects + 1);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM users').n, beforeRollbackUsers + 1);

    // Padded author/user refs accept trimmed or padded user_links: { " former ": null } without creating invites.
    const paddedBundle = {
      format: 'tasklog-export-v1',
      project: { project_key: 'PAD1', name: 'Padded Exclusion' },
      authors: [{ ref: ' former ', name: '退会者', email: 'padded-former@example.com', role: 'member' }],
      issues: [{ key_id: 1, summary: '退会者除外', created_by_ref: ' former ' }],
      user_links: { ' former ': null },
    };
    const paddedRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: paddedBundle,
    });
    assert.equal(paddedRes.status, 201, JSON.stringify(paddedRes.data));
    assert.equal(sqlite.prepare("SELECT id FROM users WHERE email = 'padded-former@example.com'").get(), undefined);
    const pad1 = await app.request('/api/issues/PAD1-1', { headers: as('admin') });
    assert.equal(pad1.data.issue.created_by, userId('admin'));

    // Reject space_admin: true paired with non-'none' project_role, and honor '__proto__' refs via null-proto user_links.
    const badSpaceAdmin = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'BSA1', name: 'Bad Space Admin' },
        users: [{ ref: 'm', name: '佐藤', email: 'sato@tasklog.example', role: 'member', project_role: 'member', space_admin: true }],
      },
    });
    assert.equal(badSpaceAdmin.status, 400);
    assert.equal(badSpaceAdmin.data.error.code, 'IMPORT_FAILED');

    const protoLinks = Object.assign(Object.create(null), { ['__proto__']: satoId });
    const protoRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'PROTO1', name: 'Proto Ref' },
        users: [{ ref: '__proto__', name: '別名', email: 'proto-never-invited@example.com', role: 'member', project_role: 'member' }],
        issues: [{ key_id: 1, summary: 'protoリンク', assignee_refs: ['__proto__'] }],
        user_links: protoLinks,
      },
    });
    assert.equal(protoRes.status, 201, JSON.stringify(protoRes.data));
    assert.equal(sqlite.prepare("SELECT id FROM users WHERE email = 'proto-never-invited@example.com'").get(), undefined);
    assert.equal((await app.request('/api/issues/PROTO1-1', { headers: as('admin') })).data.issue.assignee_id, satoId);

    // Atomic single-batch failure leaves zero invited users, zero projects, and zero partial child rows.
    const atomicFail = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-space-export-v1',
        projects: [
          {
            project: { project_key: 'ATOMIC_A', name: 'Atomic A' },
            users: [{ ref: 'inv', name: '未確定招待', email: 'atomic-never@example.com', role: 'member', project_role: 'member' }],
            customFields: [{ name: '分類', field_type: 'text' }],
            wikis: [{ name: 'Design', content: 'v1' }],
            issues: [{ key_id: 1, summary: 'should rollback', assignee_refs: ['inv'], custom_fields: { 分類: 'A' } }],
          },
          {
            project: { project_key: 'ATOMIC_B', name: 'Atomic B' },
            issues: [
              { key_id: 1, summary: 'first' },
              { key_id: 1, summary: 'duplicate key fails transaction' },
            ],
          },
        ],
      },
    });
    assert.equal(atomicFail.status, 400);
    assert.equal(atomicFail.data.error.code, 'IMPORT_FAILED');
    assert.equal(sqlite.prepare("SELECT id FROM users WHERE email = 'atomic-never@example.com'").get(), undefined);
    assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key IN ('ATOMIC_A', 'ATOMIC_B')").get(), undefined);
    assert.equal(sqlite.prepare("SELECT id FROM issues WHERE issue_key LIKE 'ATOMIC_%'").get(), undefined);

    // Role contradiction in Project 2 fails pre-flight validation without inviting users or creating Project 1.
    const preflightConflict = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-space-export-v1',
        projects: [
          {
            project: { project_key: 'PFLT_A', name: 'Preflight A' },
            users: [{ ref: 'inv', name: '事前拒否', email: 'preflight-never@example.com', role: 'member', project_role: 'member' }],
            issues: [{ key_id: 1, summary: 'a1' }],
          },
          {
            project: { project_key: 'PFLT_B', name: 'Preflight B' },
            users: [
              { ref: 'r1', name: '佐藤', email: 'sato@tasklog.example', role: 'member', project_role: 'admin' },
              { ref: 'r2', name: '佐藤', email: 'sato@tasklog.example', role: 'member', project_role: 'member' },
            ],
          },
        ],
      },
    });
    assert.equal(preflightConflict.status, 400);
    assert.equal(sqlite.prepare("SELECT id FROM users WHERE email = 'preflight-never@example.com'").get(), undefined);
    assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key IN ('PFLT_A', 'PFLT_B')").get(), undefined);

    // Pause right before the write batch commits to exercise concurrent race resolution & integrity guards.
    const createBeforeWriteBatchApp = () => {
      let notifyPaused!: () => void;
      const paused = new Promise<void>((r) => {
        notifyPaused = r;
      });
      let releaseWrite!: () => void;
      const blocked = new Promise<void>((r) => {
        releaseWrite = r;
      });
      let armPause = false;
      const wrapped = {
        prepare(sql: string) {
          if (sql.includes('INSERT INTO projects')) armPause = true;
          return DB.prepare(sql);
        },
        async batch(stmts: D1PreparedStatement[]) {
          if (armPause) {
            armPause = false;
            notifyPaused();
            await blocked;
          }
          return DB.batch(stmts);
        },
      } as unknown as D1Database;
      const routeApp = createRouteApp({ DB: wrapped, APP_URL: 'http://localhost:8787' } as unknown as Env, {
        '/api/migration/json/import': jsonImportRoute,
      });
      let request: Promise<unknown> = Promise.resolve();
      return {
        app: { request: (...args: Parameters<typeof routeApp.request>) => (request = routeApp.request(...args)) },
        // Fails at once, not by the test timeout, when the import ends without reaching its write batch.
        get paused() {
          return Promise.race([paused, request.then(() => assert.fail('the import ended before its write batch'))]);
        },
        releaseWrite,
      };
    };

    // Concurrent import racing on the same project_key and new invite email retries cleanly and shares the single user row.
    const raceEmail = 'race-shared@example.com';
    const racer1 = createBeforeWriteBatchApp();
    const raceBody = {
      format: 'tasklog-export-v1',
      project: { project_key: 'RACE', name: 'Race Project' },
      users: [{ ref: 'inv', name: '競合招待', email: raceEmail, role: 'member', project_role: 'member' }],
      issues: [{ key_id: 1, summary: '競合課題', assignee_refs: ['inv'] }],
    };
    const race1Promise = racer1.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: raceBody,
    });
    await racer1.paused;
    const race2Res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: raceBody,
    });
    assert.equal(race2Res.status, 201, JSON.stringify(race2Res.data));
    assert.equal(race2Res.data.project.project_key, 'RACE');
    assert.equal(race2Res.data.users.invited, 1);

    racer1.releaseWrite();
    const race1Res = await race1Promise;
    assert.equal(race1Res.status, 201, JSON.stringify(race1Res.data));
    assert.equal(race1Res.data.project.project_key, 'RACE_2');
    assert.equal(race1Res.data.users.invited, 0);
    const raceUser = one<{ id: number }>(sqlite, 'SELECT id FROM users WHERE email = ?', raceEmail);
    assert.equal((await app.request('/api/issues/RACE_2-1', { headers: as('admin') })).data.issue.assignee_id, raceUser.id);

    // Concurrent deletion of a linked `authors` account before batch commit aborts atomically with a clear error.
    const goneAuthorInfo = sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('goneauth', 'gone-author@example.com', '消える著者', '', 'member', 'invited')"
      )
      .run();
    const goneAuthorId = Number(goneAuthorInfo.lastInsertRowid);
    const delPause = createBeforeWriteBatchApp();
    const delPromise = delPause.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'VERIFY_DEL', name: 'Verify Delete' },
        users: [{ ref: 'inv', name: '巻き戻し対象', email: 'verify-del-never@example.com', role: 'member', project_role: 'member' }],
        authors: [{ ref: 'a', name: '消える著者', email: 'gone-author@example.com', role: 'member' }],
        issues: [{ key_id: 1, summary: 'created by vanished author', created_by_ref: 'a', reviewer_refs: ['inv'] }],
      },
    });
    await delPause.paused;
    sqlite.prepare('DELETE FROM users WHERE id = ?').run(goneAuthorId);
    delPause.releaseWrite();
    const delRes = await delPromise;
    assert.equal(delRes.status, 400);
    assert.ok(delRes.data.error.message.includes('リンクされたユーザー'));
    assert.equal(sqlite.prepare("SELECT id FROM users WHERE email = 'verify-del-never@example.com'").get(), undefined);
    assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key = 'VERIFY_DEL'").get(), undefined);

    // Concurrent demotion of a non-member space_admin between pre-flight and batch commit aborts cleanly.
    const demoteSaInfo = sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('demotesa', 'demote-sa@example.com', '降格管理者', '', 'admin', 'active')"
      )
      .run();
    const demoteSaId = Number(demoteSaInfo.lastInsertRowid);
    const saPause = createBeforeWriteBatchApp();
    const saPromise = saPause.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'VERIFY_SA', name: 'Verify Space Admin' },
        users: [{ ref: 'sa', name: '降格管理者', email: 'demote-sa@example.com', role: 'member', project_role: 'none', space_admin: true }],
        issues: [{ key_id: 1, summary: 'sa issue', reviewer_refs: ['sa'] }],
      },
    });
    await saPause.paused;
    sqlite.prepare("UPDATE users SET role = 'member' WHERE id = ?").run(demoteSaId);
    saPause.releaseWrite();
    const saRes = await saPromise;
    assert.equal(saRes.status, 400);
    assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key = 'VERIFY_SA'").get(), undefined);

    // Concurrent promotion of a non-member space_admin participant before commit omits fallback project_members row.
    const promoteSaId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('promotesa', 'promote-sa@example.com', '昇格管理者', '', 'member', 'active')"
        )
        .run().lastInsertRowid
    );
    const promoteSaKey = issueApiKey(sqlite, promoteSaId);
    const saPromotePause = createBeforeWriteBatchApp();
    const saPromotePromise = saPromotePause.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'PROMOTE_SA', name: 'Promote Space Admin' },
        users: [
          { ref: 'sa', name: '昇格管理者', email: 'promote-sa@example.com', role: 'member', project_role: 'none', space_admin: true },
        ],
        issues: [{ key_id: 1, summary: 'promoted sa issue', reviewer_refs: ['sa'] }],
      },
    });
    await saPromotePause.paused;
    sqlite.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(promoteSaId);
    saPromotePause.releaseWrite();
    const saPromoteRes = await saPromotePromise;
    assert.equal(saPromoteRes.status, 201, JSON.stringify(saPromoteRes.data));
    assert.equal(
      sqlite
        .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
        .get(saPromoteRes.data.project.id, promoteSaId),
      undefined
    );
    const promotedIssueRes = await app.request('/api/issues/PROMOTE_SA-1', { headers: as('admin') });
    assert.ok(promotedIssueRes.data.issue.reviewer_ids.includes(promoteSaId));
    sqlite.prepare("UPDATE users SET role = 'member' WHERE id = ?").run(promoteSaId);
    assert.equal((await app.request('/api/projects/PROMOTE_SA', { headers: { 'X-API-Key': promoteSaKey } })).status, 404);

    // Non-linked name-only comment author deleted right before write batch falls back via SQL COALESCE.
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('transname', 'trans@example.com', '消えるユニーク名', '', 'member', 'invited')"
      )
      .run();
    const transientId = one<{ id: number }>(sqlite, "SELECT id FROM users WHERE user_id = 'transname'").id;
    const namePause = createBeforeWriteBatchApp();
    const nameFbPromise = namePause.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'NAMEFB', name: 'Name Fallback' },
        issues: [{ key_id: 1, summary: '名前解決', comments: [{ content: '旧形式コメント', author: '消えるユニーク名' }] }],
      },
    });
    await namePause.paused;
    sqlite.prepare('DELETE FROM users WHERE id = ?').run(transientId);
    namePause.releaseWrite();
    const nameFbRes = await nameFbPromise;
    assert.equal(nameFbRes.status, 201, JSON.stringify(nameFbRes.data));
    assert.equal((await app.request('/api/issues/NAMEFB-1', { headers: as('admin') })).data.comments[0].created_by, userId('admin'));

    // Custom fields preserve JSON types, duplicate wiki names deduplicate cleanly, and embedded NUL comments round-trip.
    const edgeRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'EDGE', name: 'Edge Cases' },
        customFields: [
          { name: 'コード', field_type: 'text' },
          { name: '整数', field_type: 'number' },
          { name: '大整数', field_type: 'number' },
          { name: '小数', field_type: 'number' },
          { name: '真偽', field_type: 'select' },
          { name: 'ゼロ', field_type: 'number' },
          { name: '配列', field_type: 'text' },
        ],
        wikis: [
          { name: 'Spec', content: 'first spec' },
          { name: 'Spec', content: 'ignored duplicate' },
        ],
        issues: [
          {
            key_id: 1,
            summary: '型とNUL',
            custom_fields: {
              コード: '007',
              整数: 42,
              大整数: 100000000000000000000,
              小数: 2.5,
              真偽: false,
              ゼロ: 0,
              配列: ['a', 1],
              未知: 'skip',
            },
            comments: [{ content: 'before\u0000after' }],
          },
        ],
      },
    });
    assert.equal(edgeRes.status, 201, JSON.stringify(edgeRes.data));
    assert.equal(edgeRes.data.counts.wikis, 1);
    const edgeProj = await app.request('/api/projects/EDGE', { headers: as('admin') });
    const cfIdByName = Object.fromEntries(
      edgeProj.data.customFields.map((cf: { id: number; name: string }) => [String(cf.name), String(cf.id)])
    );
    const edgeIssue = await app.request('/api/issues/EDGE-1', { headers: as('admin') });
    assert.deepEqual(JSON.parse(edgeIssue.data.issue.custom_fields_json), {
      [cfIdByName['コード']]: '007',
      [cfIdByName['整数']]: 42,
      [cfIdByName['大整数']]: 100000000000000000000,
      [cfIdByName['小数']]: 2.5,
      [cfIdByName['真偽']]: false,
      [cfIdByName['ゼロ']]: 0,
      [cfIdByName['配列']]: ['a', 1],
    });
    assert.equal(edgeIssue.data.comments[0].content, 'before\u0000after');
    assert.equal(
      one<{ content: string }>(sqlite, "SELECT content FROM wikis WHERE project_id = ? AND name = 'Spec'", edgeRes.data.project.id).content,
      'first spec'
    );
    assert.ok(one<{ id: number }>(sqlite, "SELECT id FROM wikis WHERE project_id = ? AND name = 'Home'", edgeRes.data.project.id));

    // Internal comments and internal wikis preserve `is_internal = 1` across export/import and remain hidden from guests.
    const internalAdminId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('srcadmin_w', 'srcadmin-w@example.com', '閲覧管理者', '', 'admin', 'active')"
        )
        .run().lastInsertRowid
    );
    const destGuestId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('destguest', 'destguest@example.com', '宛先ゲスト', '', 'guest', 'active')"
        )
        .run().lastInsertRowid
    );
    const destGuestKey = issueApiKey(sqlite, destGuestId);
    const taskProjId = one<{ id: number }>(sqlite, "SELECT id FROM projects WHERE project_key = 'TASK'").id;
    const task1Row = one<{ id: number }>(sqlite, "SELECT id FROM issues WHERE issue_key = 'TASK-1'");
    sqlite.prepare('INSERT INTO issue_watchers (issue_id, user_id) VALUES (?, ?)').run(task1Row.id, internalAdminId);
    sqlite
      .prepare(
        "INSERT INTO issue_comments (issue_id, content, change_log_json, is_internal, created_by) VALUES (?, '社内専用メモ', '[]', 1, ?)"
      )
      .run(task1Row.id, userId('admin'));
    sqlite
      .prepare(
        "INSERT INTO wikis (project_id, name, content, tags_json, version, is_internal, created_by, updated_by) VALUES (?, 'InternalSecret', '秘密手順', '[]', 1, 1, ?, ?)"
      )
      .run(taskProjId, userId('admin'), userId('admin'));

    const intExport = await app.request('/api/projects/TASK/export/json', { headers: as('admin') });
    assert.equal(intExport.status, 200);
    const intExp1 = intExport.data.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-1');
    assert.ok(
      intExp1.comments.some((cm: { content: string; is_internal: number }) => cm.content === '社内専用メモ' && cm.is_internal === 1)
    );
    assert.ok(intExport.data.wikis.some((w: { name: string; is_internal: number }) => w.name === 'InternalSecret' && w.is_internal === 1));

    const intImport = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        ...intExport.data,
        project: { ...intExport.data.project, project_key: 'INT_COPY' },
        user_links: { [String(internalAdminId)]: destGuestId },
      },
    });
    assert.equal(intImport.status, 201, JSON.stringify(intImport.data));
    const adminIntIssue = await app.request('/api/issues/INT_COPY-1', { headers: as('admin') });
    assert.ok(
      adminIntIssue.data.comments.some(
        (cm: { content: string; is_internal: number }) => cm.content === '社内専用メモ' && cm.is_internal === 1
      )
    );
    const guestIntIssue = await app.request('/api/issues/INT_COPY-1', { headers: { 'X-API-Key': destGuestKey } });
    assert.equal(guestIntIssue.status, 200);
    assert.equal(
      guestIntIssue.data.comments.some((cm: { content: string }) => cm.content === '社内専用メモ'),
      false
    );
    const adminIntWikis = await app.request('/api/projects/INT_COPY/wikis', { headers: as('admin') });
    assert.ok(
      adminIntWikis.data.wikis.some((w: { name: string; is_internal: number }) => w.name === 'InternalSecret' && w.is_internal === 1)
    );
    const guestIntWikis = await app.request('/api/projects/INT_COPY/wikis', { headers: { 'X-API-Key': destGuestKey } });
    assert.equal(guestIntWikis.status, 200);
    assert.equal(
      guestIntWikis.data.wikis.some((w: { name: string }) => w.name === 'InternalSecret'),
      false
    );

    // Demoting or suspending the importer before write commit aborts atomically without inviting users or creating projects.
    for (const [key, mutationSql] of [
      ['VERIFY_IMP_DEMOTE', "UPDATE users SET role = 'member' WHERE id = ?"],
      ['VERIFY_IMP_SUSP', "UPDATE users SET status = 'suspended' WHERE id = ?"],
    ] as const) {
      const tempImpId = Number(
        sqlite
          .prepare(
            `INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('${key.toLowerCase()}', '${key.toLowerCase()}@example.com', '実行者', '', 'admin', 'active')`
          )
          .run().lastInsertRowid
      );
      const tempImpKey = issueApiKey(sqlite, tempImpId);
      const impPause = createBeforeWriteBatchApp();
      const impPromise = impPause.app.request('/api/migration/json/import', {
        method: 'POST',
        headers: { 'X-API-Key': tempImpKey },
        body: {
          format: 'tasklog-export-v1',
          project: { project_key: key, name: key },
          users: [
            { ref: 'inv', name: '無権限招待', email: `${key.toLowerCase()}-never@example.com`, role: 'member', project_role: 'member' },
          ],
          issues: [{ key_id: 1, summary: 'must abort' }],
        },
      });
      await impPause.paused;
      sqlite.prepare(mutationSql).run(tempImpId);
      impPause.releaseWrite();
      const impRes = await impPromise;
      assert.equal(impRes.status, 400);
      assert.equal(sqlite.prepare('SELECT id FROM users WHERE email = ?').get(`${key.toLowerCase()}-never@example.com`), undefined);
      assert.equal(sqlite.prepare('SELECT id FROM projects WHERE project_key = ?').get(key), undefined);
    }

    // Uniqueness retry remembers explicit user_links verified on attempt 0 and aborts if that user vanishes before retry.
    const vanishRetryUid = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('vanishonretry', 'vanish-on-retry@example.com', '再試行消失', '', 'member', 'active')"
        )
        .run().lastInsertRowid
    );
    // Count only batches writing project keys, independent of how many setup statements each project needs.
    const beforeProjectInsert = (inject: () => void) => {
      let writing = false;
      return {
        prepare(sql: string) {
          if (sql.includes('INSERT INTO projects')) writing = true;
          return DB.prepare(sql);
        },
        async batch(stmts: D1PreparedStatement[]) {
          if (writing) {
            writing = false;
            inject();
          }
          return DB.batch(stmts);
        },
      } as unknown as D1Database;
    };
    let collisionInjected = false;
    const retryVanishDb = beforeProjectInsert(() => {
      if (collisionInjected) return;
      collisionInjected = true;
      sqlite.prepare('DELETE FROM users WHERE id = ?').run(vanishRetryUid);
      throw new Error('UNIQUE constraint failed: projects.project_key');
    });
    const retryVanishApp = createRouteApp({ DB: retryVanishDb, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/migration/json/import': jsonImportRoute,
    });
    const retryVanishRes = await retryVanishApp.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'RETRY_VANISH', name: 'Retry Vanish' },
        users: [{ ref: 'pick', name: '消失', email: 'should-abort@example.com', role: 'member', project_role: 'member' }],
        user_links: { pick: vanishRetryUid },
        issues: [{ key_id: 1, summary: 'must abort', assignee_refs: ['pick'] }],
      },
    });
    assert.equal(retryVanishRes.status, 400);
    assert.ok(retryVanishRes.data.error.message.includes('リンクされたユーザー'));
    assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key = 'RETRY_VANISH'").get(), undefined);

    // Three consecutive retryable UNIQUE collisions surface the user-facing abort message cleanly.
    let batchWriteCount = 0;
    const exhaustDb = beforeProjectInsert(() => {
      batchWriteCount++;
      throw new Error('D1_ERROR: UNIQUE constraint failed: projects.project_key: SQLITE_CONSTRAINT');
    });
    const exhaustApp = createRouteApp({ DB: exhaustDb, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/migration/json/import': jsonImportRoute,
    });
    const exhaustRes = await exhaustApp.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { format: 'tasklog-export-v1', project: { project_key: 'EXHAUST', name: 'Exhausted' } },
    });
    assert.equal(batchWriteCount, 3);
    assert.equal(exhaustRes.status, 400);
    assert.equal(exhaustRes.data.error.message, '競合が解消されなかったためインポートを中止しました');

    // Cross-space guest email match preserves guest restriction for destination regular members unless user_links overrides it.
    const destMemberId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('crossmem', 'guest-at-source@example.com', '移動メンバー', '', 'member', 'active')"
        )
        .run().lastInsertRowid
    );
    const destMemberKey = issueApiKey(sqlite, destMemberId);
    const crossGuestBundle = {
      format: 'tasklog-export-v1',
      project: { project_key: 'CGUEST', name: 'Cross Guest Cap' },
      users: [
        { ref: 'ag', name: '移動メンバー', email: 'guest-at-source@example.com', role: 'guest', project_role: 'member', space_guest: true },
      ],
      issues: [{ key_id: 1, summary: 'cguest issue', comments: [{ content: '秘密コメント', is_internal: 1 }] }],
      wikis: [{ name: 'SecretWiki', content: '秘密', is_internal: 1 }],
    };
    const crossCapped = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: crossGuestBundle,
    });
    assert.equal(crossCapped.status, 201, JSON.stringify(crossCapped.data));
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        crossCapped.data.project.id,
        destMemberId
      ).role,
      'guest'
    );
    assert.equal((await app.request('/api/issues/CGUEST-1', { headers: { 'X-API-Key': destMemberKey } })).data.comments.length, 0);
    assert.equal(
      (await app.request('/api/projects/CGUEST/wikis', { headers: { 'X-API-Key': destMemberKey } })).data.wikis.some(
        (w: { name: string }) => w.name === 'SecretWiki'
      ),
      false
    );
    // The Backlog CLI lists project members with `role: 'guest'`, the role to invite a new account with, and no marker:
    // an account that is already a member stays a member of the project, and so does the invited one, as on main.
    const cliShaped = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'CLISHAPE', name: 'CLI Shape' },
        users: [
          { ref: 'here', name: '移動メンバー', email: 'guest-at-source@example.com', role: 'guest', project_role: 'member' },
          { ref: 'new', name: '新規', email: 'cli-shape-new@example.com', role: 'guest', project_role: 'member' },
        ],
      },
    });
    assert.equal(cliShaped.status, 201, JSON.stringify(cliShaped.data));
    const cliMembers = sqlite
      .prepare(
        `SELECT u.email, u.role AS account, pm.role FROM project_members pm JOIN users u ON u.id = pm.user_id
          WHERE pm.project_id = ? AND u.user_id != 'admin' ORDER BY u.email`
      )
      .all(cliShaped.data.project.id) as { email: string; account: string; role: string }[];
    assert.deepEqual(
      cliMembers.map((m) => [m.email, m.account, m.role]),
      [
        ['cli-shape-new@example.com', 'guest', 'member'],
        ['guest-at-source@example.com', 'member', 'member'],
      ]
    );
    const crossEcho = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        ...crossGuestBundle,
        project: { project_key: 'CGUEST_ECHO', name: 'Cross Echo Same Email' },
        user_links: { ag: destMemberId },
      },
    });
    assert.equal(crossEcho.status, 201, JSON.stringify(crossEcho.data));
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        crossEcho.data.project.id,
        destMemberId
      ).role,
      'guest'
    );

    // Unchanged settings dialog omits pre-matched email links so browser imports preserve the guest cap; picking another user widens it.
    const settingsModulePath = '../../src/views/settings.ts';
    const apiModulePath = '../../src/api.ts';
    const dom = new JSDOM('<!doctype html><html><body><div id="modal-root"></div></body></html>');
    const prevFetch = globalThis.fetch;
    const prevGlobals = {
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      HTMLDialogElement: (globalThis as Record<string, unknown>).HTMLDialogElement,
    };
    if (!dom.window.HTMLDialogElement.prototype.showModal) {
      dom.window.HTMLDialogElement.prototype.showModal = function showModal(this: { open: boolean }) {
        this.open = true;
      };
    }
    if (!dom.window.HTMLDialogElement.prototype.close) {
      dom.window.HTMLDialogElement.prototype.close = function close(this: { open: boolean; dispatchEvent: (e: Event) => boolean }) {
        this.open = false;
        this.dispatchEvent(new dom.window.Event('close'));
      };
    }
    const dialogUsers = [
      { id: destMemberId, name: '移動メンバー', email: 'guest-at-source@example.com' },
      { id: satoId, name: '佐藤 美咲', email: 'sato@tasklog.example' },
    ];
    const pendingUser = { id: 90001, name: '招待待ちの人', email: 'pending@example.com' };
    type DialogLinks = {
      userLinks: Record<string, number | null>;
      expectedUserLinks: Record<string, number>;
      overrideUserLinks: string[];
    };
    let untouchedLinks: DialogLinks | null = null;
    let paddedUntouchedLinks: DialogLinks | null = null;
    let overrideLinks: DialogLinks | null = null;
    let unmatchedOverrideLinks: DialogLinks | null = null;
    let listedLinks: DialogLinks | null = null;
    let restoreUser = () => {};
    try {
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        HTMLDialogElement: dom.window.HTMLDialogElement,
      });
      globalThis.fetch = (async (url: string) => {
        if (String(url) === '/api/users') return Response.json({ users: dialogUsers });
        if (String(url) === '/api/users?status=invited') return Response.json({ users: [pendingUser] });
        return Response.json({});
      }) as typeof fetch;
      const { state } = await import(apiModulePath);
      const prevStateUser = state.user;
      restoreUser = () => (state.user = prevStateUser);
      const { chooseUserLinks, exportedUsersOf } = await import(settingsModulePath);
      state.user = { id: userId('admin'), role: 'admin' };
      const dialogPromise = chooseUserLinks([{ ref: 'ag', name: '移動メンバー', email: 'guest-at-source@example.com' }]);
      await new Promise((r) => setTimeout(r, 0));
      const selectEl = dom.window.document.querySelector('[data-user-ref="ag"]') as { value: string } | null;
      assert.equal(selectEl?.value, String(destMemberId));
      (dom.window.document.querySelector('#user-links-submit') as { click(): void } | null)?.click();
      untouchedLinks = await dialogPromise;

      const paddedExported = exportedUsersOf({
        users: [{ ref: 'ag', name: '移動メンバー', email: '  GUEST-AT-SOURCE@EXAMPLE.COM  ' }],
        space_admins: [{ ref: 'sa', name: '監視管理者', email: 'watcher_admin@example.com' }],
        authors: [{ ref: 'au', name: '退会作成者', email: 'gone@example.com' }],
      });
      assert.deepEqual(
        paddedExported.map((u: { ref: string; email: string }) => [u.ref, u.email]),
        [
          ['ag', 'guest-at-source@example.com'],
          ['sa', 'watcher_admin@example.com'],
          ['au', 'gone@example.com'],
        ]
      );
      const paddedPromise = chooseUserLinks([{ ref: 'ag', name: '移動メンバー', email: '  GUEST-AT-SOURCE@EXAMPLE.COM  ' }]);
      await new Promise((r) => setTimeout(r, 0));
      const paddedSel = dom.window.document.querySelector('[data-user-ref="ag"]') as { value: string } | null;
      assert.equal(paddedSel?.value, String(destMemberId));
      (dom.window.document.querySelector('#user-links-submit') as { click(): void } | null)?.click();
      paddedUntouchedLinks = await paddedPromise;

      const overridePromise = chooseUserLinks([{ ref: 'ag', name: '移動メンバー', email: 'guest-at-source@example.com' }]);
      await new Promise((r) => setTimeout(r, 0));
      const overrideSel = dom.window.document.querySelector('[data-user-ref="ag"]') as { value: string } | null;
      if (overrideSel) overrideSel.value = String(satoId);
      (dom.window.document.querySelector('#user-links-submit') as { click(): void } | null)?.click();
      overrideLinks = await overridePromise;

      const unmatchedPromise = chooseUserLinks([{ ref: 'ag', name: '未一致ゲスト', email: 'unmatched-guest@example.com' }]);
      await new Promise((r) => setTimeout(r, 0));
      const unmatchedSel = dom.window.document.querySelector('[data-user-ref="ag"]') as { value: string } | null;
      assert.ok(unmatchedSel);
      assert.equal(unmatchedSel.value, 'invite');
      unmatchedSel.value = String(satoId);
      (dom.window.document.querySelector('#user-links-submit') as { click(): void } | null)?.click();
      unmatchedOverrideLinks = await unmatchedPromise;

      // Someone who waits for their invite is offered from the second list, and an address the server would not invite gets no invite.
      const listedPromise = chooseUserLinks([
        { ref: 'pend', name: '招待待ちの人', email: 'pending@example.com' },
        { ref: 'bad', name: 'アドレスなし', email: 'alice' },
      ]);
      await new Promise((r) => setTimeout(r, 0));
      const badSel = dom.window.document.querySelector('[data-user-ref="bad"]') as { value: string; innerHTML: string };
      assert.deepEqual([badSel.value, badSel.innerHTML.includes('value="invite"')], ['none', false]);
      (dom.window.document.querySelector('#user-links-submit') as { click(): void }).click();
      listedLinks = await listedPromise;
    } finally {
      restoreUser();
      globalThis.fetch = prevFetch;
      Object.assign(globalThis, prevGlobals);
    }
    assert.ok(untouchedLinks !== null);
    assert.deepEqual(Object.keys(untouchedLinks.userLinks), []);
    assert.deepEqual({ ...untouchedLinks.expectedUserLinks }, { ag: destMemberId });
    assert.deepEqual(untouchedLinks.overrideUserLinks, []);
    assert.ok(paddedUntouchedLinks !== null);
    assert.deepEqual(Object.keys(paddedUntouchedLinks.userLinks), []);
    assert.deepEqual({ ...paddedUntouchedLinks.expectedUserLinks }, { ag: destMemberId });
    assert.deepEqual(paddedUntouchedLinks.overrideUserLinks, []);
    assert.ok(overrideLinks !== null);
    assert.equal(overrideLinks.userLinks.ag, satoId);
    assert.deepEqual(Object.keys(overrideLinks.expectedUserLinks), []);
    assert.deepEqual(overrideLinks.overrideUserLinks, ['ag']);
    assert.deepEqual([{ ...listedLinks!.expectedUserLinks }, { ...listedLinks!.userLinks }], [{ pend: pendingUser.id }, { bad: null }]);
    assert.ok(unmatchedOverrideLinks !== null);
    assert.equal(unmatchedOverrideLinks.userLinks.ag, satoId);
    assert.deepEqual(Object.keys(unmatchedOverrideLinks.expectedUserLinks), []);
    assert.deepEqual(unmatchedOverrideLinks.overrideUserLinks, ['ag']);

    // What the screen sends: a match left as shown is expected, and only a person switched in the dialog is an override.
    const { importRequestBody } = await import(settingsModulePath);
    const dialogBody = (key: string, picked: DialogLinks) =>
      importRequestBody({ ...crossGuestBundle, project: { project_key: key, name: key } }, picked);
    const sent = (body: Record<string, unknown>) => [
      { ...(body.user_links as object) },
      { ...(body.expected_user_links as object) },
      body.override_user_links,
    ];
    assert.deepEqual(sent(dialogBody('CGUEST_DLG', untouchedLinks)), [{}, { ag: destMemberId }, []]);
    assert.deepEqual(sent(dialogBody('CGUEST_SW', overrideLinks)), [{ ag: satoId }, {}, ['ag']]);
    const crossDialog = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: dialogBody('CGUEST_DLG', untouchedLinks),
    });
    assert.equal(crossDialog.status, 201, JSON.stringify(crossDialog.data));
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        crossDialog.data.project.id,
        destMemberId
      ).role,
      'guest'
    );

    // If email ownership shifted (or disappeared) after the dialog displayed `destMemberId`, expected_user_links aborts cleanly.
    const dlgMismatchRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        ...crossGuestBundle,
        project: { project_key: 'DLG_MOVED', name: 'Dialog Target Moved' },
        users: [
          { ref: 'ag', name: '移動メンバー', email: 'unused-now@example.com', role: 'guest', project_role: 'member', space_guest: true },
        ],
        user_links: untouchedLinks.userLinks,
        expected_user_links: untouchedLinks.expectedUserLinks,
      },
    });
    assert.equal(dlgMismatchRes.status, 400);
    assert.equal(sqlite.prepare("SELECT id FROM users WHERE email = 'unused-now@example.com'").get(), undefined);
    assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key = 'DLG_MOVED'").get(), undefined);

    // Echoed numeric guest choice keeps its attempt-0 guest cap across a retry even if that account's email changes before retry.
    const echoRetryId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('echoguest', 'echo-retry@example.com', '再試行ゲスト', '', 'member', 'active')"
        )
        .run().lastInsertRowid
    );
    let echoRetryInjected = false;
    const echoRetryDb = beforeProjectInsert(() => {
      if (echoRetryInjected) return;
      echoRetryInjected = true;
      sqlite.prepare("UPDATE users SET email = 'echo-changed@example.com' WHERE id = ?").run(echoRetryId);
      throw new Error('UNIQUE constraint failed: projects.project_key');
    });
    const echoRetryApp = createRouteApp({ DB: echoRetryDb, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/migration/json/import': jsonImportRoute,
    });
    const echoRetryRes = await echoRetryApp.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        ...crossGuestBundle,
        project: { project_key: 'CGUEST_RTRY', name: 'Echo Retry Keeps Guest Cap' },
        users: [
          { ref: 'ag', name: '再試行ゲスト', email: 'echo-retry@example.com', role: 'guest', project_role: 'member', space_guest: true },
        ],
        user_links: { ag: echoRetryId },
      },
    });
    assert.equal(echoRetryRes.status, 201, JSON.stringify(echoRetryRes.data));
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        echoRetryRes.data.project.id,
        echoRetryId
      ).role,
      'guest'
    );

    // Reverse: an explicitly selected different account keeps its attempt-0 member override even if it acquires the source email before retry.
    const ovRetryId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('ovretry', 'ov-before@example.com', '上書き再試行', '', 'member', 'active')"
        )
        .run().lastInsertRowid
    );
    let ovRetryInjected = false;
    const ovRetryDb = beforeProjectInsert(() => {
      if (ovRetryInjected) return;
      ovRetryInjected = true;
      sqlite.prepare("UPDATE users SET email = 'ov-source@example.com' WHERE id = ?").run(ovRetryId);
      throw new Error('UNIQUE constraint failed: projects.project_key');
    });
    const ovRetryApp = createRouteApp({ DB: ovRetryDb, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/migration/json/import': jsonImportRoute,
    });
    const ovRetryRes = await ovRetryApp.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        ...crossGuestBundle,
        project: { project_key: 'CGUEST_OVR', name: 'Override Retry Keeps Member' },
        users: [{ ref: 'ag', name: '別人', email: 'ov-source@example.com', role: 'guest', project_role: 'member', space_guest: true }],
        user_links: { ag: ovRetryId },
      },
    });
    assert.equal(ovRetryRes.status, 201, JSON.stringify(ovRetryRes.data));
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        ovRetryRes.data.project.id,
        ovRetryId
      ).role,
      'member'
    );

    // Malformed expected_user_links / override_user_links fail fast with 400 rather than silently skipping checks.
    for (const badExpected of [{ ag: String(destMemberId) }, { ag: 0 }, { ag: null }, 'bad', ['42']]) {
      const badExpRes = await app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: {
          ...crossGuestBundle,
          project: { project_key: 'BAD_EXP', name: 'Malformed Expected' },
          expected_user_links: badExpected,
        },
      });
      assert.equal(badExpRes.status, 400);
      assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key = 'BAD_EXP'").get(), undefined);
    }
    for (const badOverride of ['bad', null, [123], ['   '], { ag: true }]) {
      const badOvrRes = await app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: {
          ...crossGuestBundle,
          project: { project_key: 'BAD_OVR', name: 'Malformed Override' },
          override_user_links: badOverride,
        },
      });
      assert.equal(badOvrRes.status, 400);
      assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key = 'BAD_OVR'").get(), undefined);
    }

    // Dialog-selected override keeps its member elevation even if the chosen account acquires the source email before preflight.
    const preOvId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('preov', 'pre-ov-before@example.com', '先行上書き', '', 'member', 'active')"
        )
        .run().lastInsertRowid
    );
    sqlite.prepare("UPDATE users SET email = 'pre-ov-source@example.com' WHERE id = ?").run(preOvId);
    const preOvRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        ...crossGuestBundle,
        project: { project_key: 'CGUEST_PRE_OV', name: 'Pre-Preflight Override' },
        users: [{ ref: 'ag', name: '別人', email: 'pre-ov-source@example.com', role: 'guest', project_role: 'member', space_guest: true }],
        user_links: { ag: preOvId },
        expected_user_links: {},
        override_user_links: ['ag'],
      },
    });
    assert.equal(preOvRes.status, 201, JSON.stringify(preOvRes.data));
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        preOvRes.data.project.id,
        preOvId
      ).role,
      'member'
    );

    // Explicit override targeting an account deleted before preflight aborts cleanly with 400 rather than leaving the issue unassigned.
    const vanishPreflightId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('vanishpre', 'vanish-pre@example.com', '消失先行', '', 'member', 'active')"
        )
        .run().lastInsertRowid
    );
    sqlite.prepare('DELETE FROM users WHERE id = ?').run(vanishPreflightId);
    const vanishPreRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        ...crossGuestBundle,
        project: { project_key: 'MISSING_OVR', name: 'Missing Override Target' },
        users: [{ ref: 'ag', name: '削除済み', email: 'vanish-pre@example.com', role: 'guest', project_role: 'member', space_guest: true }],
        user_links: { ag: vanishPreflightId },
        override_user_links: ['ag'],
      },
    });
    assert.equal(vanishPreRes.status, 400);
    assert.ok(vanishPreRes.data.error.message.includes('ユーザーが見つからない'));
    assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key = 'MISSING_OVR'").get(), undefined);

    const crossExplicit = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { ...crossGuestBundle, project: { project_key: 'CGUEST_W', name: 'Cross Explicit Widen' }, user_links: { ag: satoId } },
    });
    assert.equal(crossExplicit.status, 201, JSON.stringify(crossExplicit.data));
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        crossExplicit.data.project.id,
        satoId
      ).role,
      'member'
    );

    // Pre-flight to write batch guard aborts automatic email match if email is reassigned before commit, while explicit ID stays pinned.
    const scimOrigId = Number(
      sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('scim1', 'scim-shift@example.com', '移動元', '', 'member', 'active')"
        )
        .run().lastInsertRowid
    );
    const scimPause = createBeforeWriteBatchApp();
    const scimPromise = scimPause.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'SCIM_SHIFT', name: 'Email Reassigned' },
        users: [{ ref: 'u', name: '移動元', email: 'scim-shift@example.com', role: 'member', project_role: 'member' }],
      },
    });
    await scimPause.paused;
    sqlite.prepare("UPDATE users SET email = 'scim-old@example.com' WHERE id = ?").run(scimOrigId);
    scimPause.releaseWrite();
    const scimRes = await scimPromise;
    assert.equal(scimRes.status, 400);
    assert.ok(scimRes.data.error.message.includes('リンクされたユーザー'));
    assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key = 'SCIM_SHIFT'").get(), undefined);

    const explicitShiftPause = createBeforeWriteBatchApp();
    const explicitShiftPromise = explicitShiftPause.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'EXPLICIT_SHIFT', name: 'Explicit ID Pinned' },
        users: [{ ref: 'u', name: '移動元', email: 'scim-shift@example.com', role: 'member', project_role: 'member' }],
        user_links: { u: scimOrigId },
      },
    });
    await explicitShiftPause.paused;
    sqlite.prepare("UPDATE users SET email = 'scim-pinned@example.com' WHERE id = ?").run(scimOrigId);
    explicitShiftPause.releaseWrite();
    const explicitShiftRes = await explicitShiftPromise;
    assert.equal(explicitShiftRes.status, 201, JSON.stringify(explicitShiftRes.data));
    assert.equal(
      one<{ role: string }>(
        sqlite,
        'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
        explicitShiftRes.data.project.id,
        scimOrigId
      ).role,
      'member'
    );

    // Retry detects if a ref matched to an existing user by email would rebind to a new invite after an email change.
    const reboundEmail = 'rebound-admin@example.com';
    const reboundImpId = Number(
      sqlite
        .prepare(
          `INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('reboundadm', '${reboundEmail}', '変更管理者', '', 'admin', 'active')`
        )
        .run().lastInsertRowid
    );
    const reboundImpKey = issueApiKey(sqlite, reboundImpId);
    let reboundInjected = false;
    const reboundDb = beforeProjectInsert(() => {
      if (reboundInjected) return;
      reboundInjected = true;
      sqlite.prepare("UPDATE users SET email = 'rebound-changed@example.com' WHERE id = ?").run(reboundImpId);
      throw new Error('UNIQUE constraint failed: projects.project_key');
    });
    const reboundApp = createRouteApp({ DB: reboundDb, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/migration/json/import': jsonImportRoute,
    });
    const reboundRes = await reboundApp.request('/api/migration/json/import', {
      method: 'POST',
      headers: { 'X-API-Key': reboundImpKey },
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'RBOUND', name: 'Rebound Ref' },
        users: [{ ref: 'self', name: '変更管理者', email: reboundEmail, role: 'member', project_role: 'admin' }],
        issues: [{ key_id: 1, summary: 'must abort', created_by_ref: 'self' }],
      },
    });
    assert.equal(reboundRes.status, 400);
    assert.ok(reboundRes.data.error.message.includes('リンクされたユーザー'));
    assert.equal(sqlite.prepare('SELECT id FROM users WHERE email = ?').get(reboundEmail), undefined);
    assert.equal(sqlite.prepare("SELECT id FROM projects WHERE project_key = 'RBOUND'").get(), undefined);

    assert.equal(sqlite.prepare("SELECT bucket_key FROM rate_limits WHERE bucket_key LIKE 'import-%'").get(), undefined);
  });
  it('enforces D1 parameter, SQL length, and value size limits in sqliteAsD1', async () => {
    const { DB } = await workspace();
    await DB.prepare('CREATE TABLE row_limit (a TEXT, b TEXT)').run();
    const insert = DB.prepare('INSERT INTO row_limit VALUES (?, ?)');
    await insert.bind('a'.repeat(1_000_000), 'b'.repeat(999_900)).run();
    await assert.rejects(insert.bind('a'.repeat(1_000_000), 'b'.repeat(1_000_000)).run(), /too big/i);
    assert.throws(() => DB.prepare(`SELECT ${Array(101).fill('?').join(', ')}`).bind(...Array(101).fill(1)), /too many SQL variables/);
    assert.throws(() => DB.prepare(`SELECT '${'a'.repeat(100_001)}'`), /statement too long/);
    assert.throws(() => DB.prepare('SELECT ?').bind('a'.repeat(2_000_001)), /string or blob too big/);
  });

  it('keeps numeric defaults and treats non-array comments as empty across projects', async () => {
    const { app, as, sqlite, DB } = await workspace();
    const queries = (DB as unknown as { _queries: () => number })._queries;
    const before = queries();
    const projects = Array.from({ length: 12 }, (_, i) => ({
      project: { project_key: 'SMALL' + i, name: 'Small' },
      statuses: [{ name: '10' }, { name: '2', is_closed: 1 }],
      issueTypes: [{ name: '10' }, { name: '2' }],
      issues: [{ summary: 'small', comments: i ? null : { content: 'ignored' } }],
    }));
    const res = await app.request('/api/migration/json/import', { method: 'POST', headers: as('sato'), body: { projects } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.ok(queries() - before <= 50);
    assert.equal(
      one<{ n: number }>(
        sqlite,
        `SELECT count(*) n FROM issues i JOIN statuses s ON i.status_id=s.id JOIN issue_types t ON t.id=i.issue_type_id
      WHERE i.summary='small' AND s.name='2' AND t.name='2' AND NOT EXISTS(SELECT 1 FROM issue_comments c WHERE c.issue_id=i.id)`
      ).n,
      12
    );
  });

  it('keeps missing category names unassigned and advances suffixes past other project keys', async () => {
    const { app, as, sqlite } = await workspace();
    const projects = ['DUP', 'DUP_2', 'DUP', 'DUP_3', 'DUP'].map((project_key) => ({ project: { project_key, name: project_key } }));
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        projects: [
          {
            ...projects[0],
            categories: [{ name: 'undefined' }, { name: 'null' }, { name: 'true' }],
            issues: [
              { summary: 'omitted', category_names: [{ toString: null }, true] },
              { summary: 'empty', category_name: null, category_names: [null] },
              { summary: 'literal', category_name: 'undefined' },
            ],
          },
          ...projects.slice(1),
        ],
      },
    });
    assert.equal(res.status, 201);
    assert.deepEqual(
      res.data.projects.map((p: { project: { project_key: string } }) => p.project.project_key),
      ['DUP', 'DUP_2', 'DUP_3', 'DUP_3_2', 'DUP_4']
    );
    const rows = sqlite
      .prepare('SELECT c.name FROM issues i LEFT JOIN categories c ON i.category_id=c.id WHERE i.project_id=? ORDER BY i.key_id')
      .all(res.data.projects[0].project.id);
    assert.deepEqual(
      rows.map((row) => row.name),
      [null, null, 'undefined']
    );
  });

  it('replans only the uncommitted projects after another writer claims a key', async () => {
    const { app, as, sqlite, DB } = await workspace();
    const projects = Array.from({ length: 251 }, (_, i) => ({ project: { project_key: 'PLAN' + i, name: 'Plan' } }));
    let firstId: number | undefined;
    const { result } = await traceBatches(
      DB,
      () =>
        app.request('/api/migration/json/import', {
          method: 'POST',
          headers: as('admin'),
          body: { projects },
        }),
      (entries) => {
        if (firstId === undefined && entries.some((s) => s.sql.includes('INSERT INTO projects ') && s.params.includes('PLAN0'))) {
          firstId = one<{ id: number }>(sqlite, "SELECT id FROM projects WHERE project_key='PLAN0'").id;
          sqlite.prepare("INSERT INTO projects (project_key, name, created_by) VALUES ('PLAN250','Concurrent',1)").run();
        }
      }
    );
    assert.ok(firstId);
    assert.equal(result.status, 201, JSON.stringify(result.data.error));
    assert.equal(result.data.projects[0].project.id, firstId);
    assert.equal(result.data.projects[250].project.project_key, 'PLAN250_2');
    assert.equal(sqlite.prepare("SELECT name FROM projects WHERE project_key='PLAN250'").get()?.name, 'Concurrent');
  });

  it('backfills a newly published issue even when stale metadata hides the count gap', async () => {
    const { DB, sqlite } = await workspace();
    while (await ensureSearchIndexBackfilled(DB)) {}
    sqlite.exec(`INSERT INTO search_index_meta (entity_type,entity_id,project_id,title,updated_at) VALUES ('issue',999999,1,'Removed',datetime('now'));
      INSERT INTO issues (project_id,key_id,issue_key,summary,created_by,updated_by) VALUES (1,990,'TASK-990','Newly published',1,1);
      UPDATE space_settings SET import_epoch=import_epoch+1 WHERE id=1;`);
    assert.equal(await ensureSearchIndexBackfilled(DB), 1);
    assert.ok(sqlite.prepare("SELECT 1 FROM search_index_meta WHERE entity_type='issue' AND entity_key='TASK-990'").get());
  });

  it('imports a 2,000-issue + comment bundle in batched multi-row queries within D1 limits', async () => {
    const { app, sqlite, DB, as } = await workspace();
    const d1Queries = () => (DB as unknown as { _queries: () => number })._queries();
    const beforeQueries = d1Queries();

    const padding = 'x'.repeat(2_000);
    const issues = Array.from({ length: 2_000 }, (_, i) => ({
      key_id: i + 1,
      issue_key: `SRC-${i + 1}`,
      summary: `課題 ${i + 1}`,
      description: `本文 ${i + 1} ${padding}`,
      parent_issue_key: i > 0 && i % 200 === 0 ? 'SRC-1' : null,
      comments: [{ content: `コメント ${i + 1}`, change_log: [] }],
    }));
    const { result: res, batches } = await traceBatches(DB, () =>
      app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: {
          project: { project_key: 'BULK', name: '大量移行' },
          issues,
          relations: [
            { issue_key: 'SRC-1', related_issue_key: 'SRC-2' },
            { issue_key: 'SRC-2', related_issue_key: 'SRC-2000' },
          ],
          wikis: [{ name: '手順', content: '本文', tags: ['v1'] }],
        },
      })
    );
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(res.data.counts, { issues: 2_000, comments: 2_000, wikis: 1 });

    const stmtsByTable = new Map<string, number>();
    for (const batch of batches) {
      for (const s of batch) {
        const table = /^INSERT(?: OR IGNORE)? INTO (\w+)/i.exec(s.sql)?.[1];
        if (table) stmtsByTable.set(table, (stmtsByTable.get(table) ?? 0) + 1);
      }
    }
    const usedQueries = d1Queries() - beforeQueries;
    assert.ok(usedQueries <= 20, `Expected <= 20 D1 queries, got ${usedQueries}`);
    assert.equal(stmtsByTable.get('issues'), 500);
    assert.equal(stmtsByTable.get('issue_comments'), Math.ceil(2_000 / Math.floor(100 / 7)));

    const pid = res.data.project.id as number;
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM issues WHERE project_id = ?', pid).n, 2_000);
    assert.equal(
      one<{ n: number }>(
        sqlite,
        'SELECT COUNT(*) AS n FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.project_id = ?',
        pid
      ).n,
      2_000
    );
    assert.equal(one<{ issue_seq: number }>(sqlite, 'SELECT issue_seq FROM projects WHERE id = ?', pid).issue_seq, 2_000);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM wikis WHERE project_id = ?', pid).n, 2);
    assert.equal(
      one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM wiki_revisions r JOIN wikis w ON w.id = r.wiki_id WHERE w.project_id = ?', pid)
        .n,
      1
    );
    const parentId = one<{ id: number }>(sqlite, 'SELECT id FROM issues WHERE project_id = ? AND key_id = 1', pid).id;
    const child = one<{ parent_issue_id: number }>(sqlite, 'SELECT parent_issue_id FROM issues WHERE project_id = ? AND key_id = 201', pid);
    assert.equal(child.parent_issue_id, parentId);
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM issue_relations WHERE issue_id = ?', parentId).n, 1);
  });

  it('falls back to 1-row inserts on oversized UTF-8 rows, handles 2^53 keys, numeric type/status names, and deduplicates wikis', async () => {
    const { app, sqlite, DB, as } = await workspace();
    const bigText = 'あ'.repeat(540_000); // 1.62 MB must run outside db.batch and still return the issue id.
    const quotes = '"'.repeat(400_000);
    const [first, second] = [1000000000000000100, 1000000000000000300];
    const { result: res, batches } = await traceBatches(DB, () =>
      app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: {
          project: { project_key: 'EDGE', name: '境界値' },
          issueTypes: [{ name: '既定' }, { name: 0 }, { name: 2024 }],
          statuses: [
            { name: '未対応', is_closed: 0 },
            { name: 0, is_closed: 1 },
            { name: 7, is_closed: 1 },
          ],
          categories: [{ name: 0 }],
          milestones: [{ name: 0 }],
          issues: [
            {
              key_id: first,
              summary: '前',
              description: bigText,
              issue_type_name: 2024,
              status_name: 7,
              comments: [{ content: '前半' }, { content: quotes }],
            },
            {
              key_id: second,
              summary: '後',
              issue_type_name: 0,
              status_name: 0,
              category_name: 0,
              milestone_name: 0,
              parent_issue_key: `EDGE-${first}`,
              comments: [{ content: '末尾' }],
            },
            {
              key_id: 3,
              summary: '既定',
              status_name: 'constructor',
            },
          ],
          relations: [{ issue_key: `EDGE-${first}`, related_issue_key: `EDGE-${second}` }],
          wikis: [null, 'invalid', { name: 'Doc\uD800', content: 'First' }, { name: 'Doc\uD800', content: 'Duplicate' }],
        },
      })
    );
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(res.data.counts, { issues: 3, comments: 3, wikis: 1 });
    assert.equal(batches.flat().filter((s) => /^INSERT INTO issues /i.test(s.sql)).length, 1);
    const pid = res.data.project.id as number;
    const issues = sqlite
      .prepare(
        `SELECT i.id, i.summary, i.parent_issue_id, length(i.description) AS len,
                it.name AS type_name, st.name AS status_name, st.is_closed,
                c.name AS category_name, m.name AS milestone_name
         FROM issues i
         LEFT JOIN issue_types it ON it.id = i.issue_type_id
         LEFT JOIN statuses st ON st.id = i.status_id
         LEFT JOIN categories c ON c.id = i.category_id
         LEFT JOIN milestones m ON m.id = i.milestone_id
         WHERE i.project_id = ? ORDER BY i.id`
      )
      .all(pid) as {
      id: number;
      summary: string;
      parent_issue_id: number | null;
      len: number;
      type_name: string;
      status_name: string;
      is_closed: number;
      category_name: string | null;
      milestone_name: string | null;
    }[];
    assert.deepEqual(
      issues.map((r) => [r.summary, r.len, r.parent_issue_id, r.type_name, r.status_name, r.is_closed, r.category_name, r.milestone_name]),
      [
        ['前', 540_000, null, '2024.0', '7.0', 1, null, null],
        ['後', 0, issues[0].id, '0.0', '0.0', 1, '0.0', '0.0'],
        ['既定', 0, null, '0.0', '0.0', 1, null, null],
      ]
    );
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM issue_relations WHERE issue_id = ?', issues[0].id).n, 1);
    const comments = sqlite
      .prepare('SELECT content, i.summary FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.project_id = ? ORDER BY c.id')
      .all(pid) as { content: string; summary: string }[];
    assert.deepEqual(
      comments.map((c) => c.summary),
      ['前', '前', '後']
    );
    assert.deepEqual(
      comments.map((c) => c.content),
      ['前半', quotes, '末尾']
    );
    const rev = one<{ content: string }>(
      sqlite,
      'SELECT r.content FROM wiki_revisions r JOIN wikis w ON w.id = r.wiki_id WHERE w.project_id = ? AND w.name = ?',
      pid,
      'Doc\uFFFD'
    );
    assert.equal(rev.content, 'First');
  });

  it('publishes authors without membership and keeps checklist assignees during both cleanup paths', async () => {
    const { app, DB, sqlite, as } = await workspace();
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        project: { project_key: 'HISTORY', name: 'History' },
        authors: [{ ref: 'author', name: 'Author', email: 'author@example.com' }],
        users: [{ ref: 'task', name: 'Task', email: 'task@example.com', project_role: null }],
        issues: [
          {
            summary: 'History',
            comments: [{ content: 'Recorded', author_ref: 'author' }],
            checklists: [{ title: 'Plan', items: [{ content: 'Work', assignee_ref: 'task' }] }],
          },
        ],
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const users = sqlite
      .prepare(
        `SELECT u.id,u.import_staging,pm.role FROM users u LEFT JOIN project_members pm ON pm.user_id=u.id
      WHERE u.email IN ('author@example.com','task@example.com') ORDER BY u.email`
      )
      .all() as { id: number; import_staging: number; role: string | null }[];
    assert.deepEqual(
      users.map((u) => [u.import_staging, u.role]),
      [
        [0, null],
        [0, null],
      ]
    );
    const assignee = users[1].id;
    sqlite.prepare("UPDATE users SET import_staging=1, updated_at=datetime('now','-10 minutes') WHERE id=?").run(assignee);
    await cleanupInvitedUsers(DB, [assignee]);
    await cleanupStaleImports(DB);
    assert.equal(
      one<{ assignee_id: number }>(sqlite, "SELECT assignee_id FROM issue_checklist_items WHERE content='Work'").assignee_id,
      assignee
    );
  });

  it('releases unreferenced invitations even if deleting a staged project fails', async () => {
    const { app, sqlite, as } = await workspace();
    sqlite.exec(`CREATE TRIGGER fail_cleanup BEFORE DELETE ON projects WHEN OLD.project_key='STOP'
      BEGIN SELECT RAISE(ABORT, 'project cleanup failed'); END`);
    const result = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        project: { project_key: 'STOP', name: 'Cleanup' },
        users: [{ ref: 'temp', name: 'Temp', email: 'temp@example.com' }],
        issues: [
          { key_id: 1, summary: 'first' },
          { key_id: 1, summary: 'duplicate' },
        ],
      },
    });
    assert.equal(result.status, 400);
    assert.match(result.data.error.message, /UNIQUE constraint failed.*project cleanup failed/);
    assert.equal(sqlite.prepare("SELECT id FROM users WHERE email='temp@example.com'").get(), undefined);
    assert.equal(sqlite.prepare("SELECT importing FROM projects WHERE project_key='STOP'").get()?.importing, 1);
  });

  it('rejects malformed bundle lists before inviting users or creating projects, and rolls back safely on failure', async () => {
    const { app, sqlite, DB, as } = await workspace();
    const count = (table: string) => one<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM ${table}`).n;
    const before = { projects: count('projects'), users: count('users') };
    const invitee = [{ ref: 'u1', name: '新規', email: 'never-invited@example.com' }];

    const lastIds = () => sqlite.prepare("SELECT name, seq FROM sqlite_sequence WHERE name IN ('users','projects') ORDER BY name").all();
    const initial = lastIds();
    for (const bad of [
      {
        project: { project_key: 'BAD', name: 'Bad' },
        users: invitee,
        issues: [{ summary: 'x', comments: [{ content: { toString: null } }] }],
      },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, issues: [{ summary: { toString: null } }] },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, issues: [{ description: { toString: null } }] },
      { project: { project_key: 'BAD', name: 'Bad' }, users: {} },
      { project: { project_key: 'BAD', name: 'Bad' }, users: null },
      { project: { project_key: 'BAD', name: 'Bad' }, users: false },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, statuses: [{}] },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, statuses: { name: 'Closed' } },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, issueTypes: [{ name: 'タスク' }, 'バグ'] },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, categories: {} },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, categories: [null] },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, milestones: 'v1' },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, milestones: [{ name: 'v1', description: { text: 'bad' } }] },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, issues: false },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, issues: [null] },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, issues: { key_id: 1 } },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, customFields: [{ name: 'x', options: [{ toString: null }] }] },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, wikis: { name: 'W' } },
      {
        project: { project_key: 'BAD', name: 'Bad' },
        users: invitee,
        issues: [{ key_id: 1, summary: 'a', created_at: { date: '2026-01-01' } }],
      },
      {
        project: { project_key: 'BAD', name: 'Bad' },
        users: invitee,
        issues: [{ key_id: 1, summary: 'a', comments: [{ content: 'c', created_at: { d: 1 } }] }],
      },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, wikis: [{ name: 'W', updated_at: { d: 1 } }] },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, customFields: [{ name: 'f', options: null }] },
      {
        project: { project_key: 'BAD', name: 'Bad' },
        users: invitee,
        issues: [{ key_id: 1, summary: 'a', comments: [{ content: 'c', change_log: null }] }],
      },
      {
        project: { project_key: 'BAD', name: 'Bad' },
        users: invitee,
        issues: [{ key_id: 1, summary: 'a', comments: [{ content: 'c', change_log: [null] }] }],
      },
      {
        project: { project_key: 'BAD', name: 'Bad' },
        users: invitee,
        issues: [{ key_id: 1, summary: 'a', comments: [{ content: 'c', change_log: ['bad'] }] }],
      },
      { project: { project_key: 'BAD', name: 'Bad' }, users: invitee, wikis: [{ name: 'W', tags: null }] },
      { projects: [null] },
      { projects: [[]] },
      {
        projects: [
          { project: { project_key: 'OK', name: 'Ok' }, users: invitee },
          { project: { project_key: 'BAD', name: 'Bad' }, categories: {} },
        ],
      },
    ]) {
      const res = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(res.data.error?.code, 'IMPORT_FAILED');
    }
    assert.deepEqual({ projects: count('projects'), users: count('users') }, before);

    assert.deepEqual(lastIds(), initial, 'validation must run before any project or invitation is inserted');

    // Mid-import failure after project row creation (e.g. bound value > 2MB or duplicate key_id) rolls back projects and invited users.
    const tooBig = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        project: { project_key: 'ROLLBACK', name: 'Rollback' },
        users: invitee,
        issues: [{ key_id: 1, summary: 'ok', description: 'x'.repeat(2_000_001) }],
      },
    });
    assert.equal(tooBig.status, 400);
    assert.equal(tooBig.data.error?.code, 'IMPORT_FAILED');
    assert.deepEqual({ projects: count('projects'), users: count('users') }, before);

    const multiFail = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        projects: [
          { project: { project_key: 'P1', name: 'P1' }, users: invitee, issues: [{ key_id: 1, summary: 'a' }] },
          {
            project: { project_key: 'P2', name: 'P2' },
            issues: [
              { key_id: 1, summary: 'a' },
              { key_id: 1, summary: 'dup' },
            ],
          },
        ],
      },
    });
    assert.equal(multiFail.status, 400);
    assert.deepEqual({ projects: count('projects'), users: count('users') }, before);

    // Concurrent invitation race: another request inserts the same handle/email between SELECT and INSERT.
    // The failing import must never delete the winner's invited user row.
    const { result: raceRes } = await traceBatches(
      DB,
      () =>
        app.request('/api/migration/json/import', {
          method: 'POST',
          headers: as('admin'),
          body: {
            project: { project_key: 'RACE', name: 'Race' },
            users: [{ ref: 'r1', name: 'Loser', email: 'racer@example.com' }],
          },
        }),
      (entries) => {
        if (entries.some((s) => s.sql.includes('SELECT user_id FROM users'))) {
          sqlite
            .prepare(
              "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('racer', 'racer@example.com', 'Winner', '', 'member', 'invited')"
            )
            .run();
        }
      }
    );
    assert.equal(raceRes.status, 400);
    assert.equal(one<{ name: string }>(sqlite, "SELECT name FROM users WHERE user_id = 'racer'").name, 'Winner');
    assert.equal(count('projects'), before.projects);

    // Concurrent import referencing a newly invited user protects that user from the failing import's rollback.
    const origPrep = DB.prepare.bind(DB);
    DB.prepare = (sql: string) => {
      if (sql.includes('DELETE FROM projects WHERE importing = 1 AND id IN')) {
        const new2Id = one<{ id: number }>(sqlite, "SELECT id FROM users WHERE email = 'new2@example.com'").id;
        const concProj = one<{ id: number }>(
          sqlite,
          "INSERT INTO projects (project_key, name, created_by) VALUES ('CONC', 'Concurrent', 1) RETURNING id"
        );
        sqlite
          .prepare("INSERT INTO issues (project_id, key_id, issue_key, summary, created_by, updated_by) VALUES (?, 1, 'CONC-1', 'c', 1, 1)")
          .run(concProj.id);
        const concIssueId = one<{ id: number }>(sqlite, "SELECT id FROM issues WHERE issue_key = 'CONC-1'").id;
        sqlite.prepare("INSERT INTO issue_comments (issue_id, content, created_by) VALUES (?, 'kept', ?)").run(concIssueId, new2Id);
        DB.prepare = origPrep;
      }
      return origPrep(sql);
    };
    try {
      const concRes = await app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: {
          project: { project_key: 'FAIL2', name: 'Fail2' },
          users: [{ ref: 'u2', name: 'New2', email: 'new2@example.com' }],
          issues: [{ key_id: 1, summary: 'fail', description: 'x'.repeat(2_000_001) }],
        },
      });
      assert.equal(concRes.status, 400);
    } finally {
      DB.prepare = origPrep;
    }
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM users WHERE email = 'new2@example.com'").n, 1);
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM projects WHERE project_key = 'FAIL2'").n, 0);

    // Staged projects stay hidden from writes/search/gantt until every project finishes,
    // leave zero orphaned search rows on rollback, and preserve issued invite links on published invitees.
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('issued', 'issued@example.com', 'Issued', '', 'member', 'invited')"
      )
      .run();
    let issuedToken = '';
    let midMemberStatus = 0;
    let midAdminStatus = 0;
    let midSearchHits = -1;
    let midGanttProjects = -1;
    const stagedFail = await traceBatches(
      DB,
      () =>
        app.request('/api/migration/json/import', {
          method: 'POST',
          headers: as('admin'),
          body: {
            projects: [
              {
                project: { project_key: 'STG1', name: 'Staged 1' },
                users: [
                  { ref: 's1', name: '佐藤', email: 'sato@tasklog.example' },
                  { ref: 'inv', name: 'Invited', email: 'issued@example.com' },
                ],
                issues: [{ key_id: 1, summary: 'stagedsearchneedle', start_date: '2026-12-01', due_date: '2026-12-02' }],
              },
              {
                project: { project_key: 'STG2', name: 'Staged 2' },
              },
            ],
          },
        }),
      async (entries) => {
        if (midMemberStatus === 0 && entries.some((s) => s.sql.includes('INSERT INTO issues ') && s.params.includes('STG1-1'))) {
          midMemberStatus = (
            await app.request('/api/projects/STG1/issues', { method: 'POST', headers: as('sato'), body: { summary: 'mid-m' } })
          ).status;
          midAdminStatus = (
            await app.request('/api/projects/STG1/issues', { method: 'POST', headers: as('admin'), body: { summary: 'mid-a' } })
          ).status;
          const midQuick = await app.request('/api/search/quick?q=stagedsearchneedle', { headers: as('admin') });
          midSearchHits = (midQuick.data.issues as unknown[]).length + (midQuick.data.projects as unknown[]).length;
          const midGantt = await app.request('/api/gantt?projects=STG1', { headers: as('admin') });
          midGanttProjects = (midGantt.data.issues as unknown[]).length + (midGantt.data.undatedIssues as unknown[]).length;
          const invRow = one<{ id: number }>(sqlite, "SELECT id FROM users WHERE email = 'issued@example.com'");
          const invRes = await app.request(`/api/org/users/${invRow.id}/invite`, { method: 'POST', headers: as('admin') });
          assert.equal(invRes.status, 200);
          issuedToken = invRes.data.token as string;
          throw new Error('stop after staged reads');
        }
      }
    );
    assert.equal(stagedFail.result.status, 400);
    assert.match(stagedFail.result.data.error.message, /stop after staged reads/);
    assert.equal(midMemberStatus, 404);
    assert.equal(midAdminStatus, 404);
    assert.equal(midSearchHits, 0);
    assert.equal(midGanttProjects, 0);
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM projects WHERE project_key IN ('STG1', 'STG2')").n, 0);
    assert.equal(
      one<{ n: number }>(
        sqlite,
        "SELECT COUNT(*) AS n FROM search_index_meta m WHERE m.entity_key = 'STG1-1' OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = m.project_id)"
      ).n,
      0
    );
    const inviteCheck = await app.request(`/api/auth/invite?token=${encodeURIComponent(issuedToken)}`);
    assert.equal(inviteCheck.status, 200);

    // Cross-handle search backfill detects published imports even when a second D1 handle was pre-verified
    // and indexed a newer normal issue while the import was still staged.
    const db2 = sqliteAsD1(sqlite);
    await ensureSearchIndexBackfilled(db2);
    let injectedNormal = false;
    const { result: midPubRes } = await traceBatches(
      DB,
      () =>
        app.request('/api/migration/json/import', {
          method: 'POST',
          headers: as('admin'),
          body: {
            project: { project_key: 'PUBSRCH', name: 'Publish Search' },
            issues: [{ key_id: 1, summary: 'publisheditem', comments: [{ content: 'commentsearchneedle' }] }],
          },
        }),
      async (entries) => {
        if (!injectedNormal && entries.some((s) => s.sql.includes('INSERT INTO issues ') && s.params.includes('PUBSRCH-1'))) {
          injectedNormal = true;
          await app.request('/api/search/quick?q=publisheditem', { headers: as('admin') });
          sqlite
            .prepare(
              "INSERT INTO issues (project_id, key_id, issue_key, summary, created_by, updated_by) VALUES (1, 999, 'TASK-999', 'concurrentnormal', 1, 1)"
            )
            .run();
          await ensureSearchIndexBackfilled(db2);
        }
      }
    );
    assert.equal(midPubRes.status, 201);
    assert.ok((await ensureSearchIndexBackfilled(db2)) >= 1);
    const afterPubSearch = await app.request('/api/search/quick?q=commentsearchneedle', { headers: as('admin') });
    assert.equal((afterPubSearch.data.issues as { issue_key: string }[])[0]?.issue_key, 'PUBSRCH-1');

    // Multi-bundle heartbeat refreshes previously staged projects too, even during large setup metadata batches.
    let touchedDuringSlow2 = false;
    let cleanedMidSlow2 = false;
    const realNow = Date.now;
    let nowOffset = 0;
    Date.now = () => realNow() + nowOffset;
    try {
      const agedSelfRes = await traceBatches(
        DB,
        () =>
          app.request('/api/migration/json/import', {
            method: 'POST',
            headers: as('admin'),
            body: {
              projects: [
                { project: { project_key: 'SLOW1', name: 'Slow 1' }, issues: [{ key_id: 1, summary: 's1' }] },
                {
                  project: { project_key: 'SLOW2', name: 'Slow 2' },
                  categories: Array.from({ length: 300 }, (_, i) => ({ name: `cat-${i}` })),
                  issues: [{ key_id: 1, summary: 's2' }],
                  wikis: [{ name: 'W2', content: 'w' }],
                },
              ],
            },
          }),
        async (entries) => {
          if (!touchedDuringSlow2 && entries.some((s) => s.sql.includes('INSERT INTO categories ') && s.params.includes('cat-0'))) {
            touchedDuringSlow2 = true;
            sqlite.prepare("UPDATE projects SET updated_at = datetime('now', '-10 minutes') WHERE project_key = 'SLOW1'").run();
            nowOffset += 65_000;
          } else if (!cleanedMidSlow2 && entries.some((s) => s.sql.includes('INSERT OR IGNORE INTO wikis ') && s.params.includes('W2'))) {
            await cleanupStaleImports(DB);
            cleanedMidSlow2 = true;
          }
        }
      );
      assert.equal(touchedDuringSlow2, true);
      assert.equal(cleanedMidSlow2, true);
      assert.equal(agedSelfRes.result.status, 201, JSON.stringify(agedSelfRes.result.data));
      assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM projects WHERE project_key IN ('SLOW1', 'SLOW2')").n, 2);
    } finally {
      Date.now = realNow;
    }

    // Backfill stops caching the epoch when an exact 50-issue page exhausts the budget before pending wikis,
    // even when a higher-id indexed wiki already hides the gap from min/max boundary checks.
    const wNewProj = sqlite
      .prepare("INSERT INTO projects (project_key, name, created_by) VALUES ('WNEW', 'Newer Wiki Proj', 1) RETURNING id")
      .get() as { id: number };
    const dbBudget = sqliteAsD1(sqlite);
    while ((await ensureSearchIndexBackfilled(dbBudget)) > 0) {}
    const fiftyIssues = Array.from({ length: 50 }, (_, i) => ({ key_id: i + 1, summary: `b50-${i}` }));
    const res50 = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        project: { project_key: 'B50W', name: 'Budget 50 Wiki' },
        issues: fiftyIssues,
        wikis: [{ name: 'BudgetWikiNeedle', content: 'body' }],
      },
    });
    assert.equal(res50.status, 201);
    const newerWiki = sqlite
      .prepare("INSERT INTO wikis (project_id, name, content, created_by, updated_by) VALUES (?, 'NewerW', 'w', 1, 1) RETURNING id")
      .get(wNewProj.id) as { id: number };
    await upsertSearchIndex(dbBudget, {
      entityType: 'wiki',
      entityId: newerWiki.id,
      projectId: wNewProj.id,
      entityKey: 'NewerW',
      title: 'NewerW',
      body: 'w',
      updatedAt: '2026-12-10 00:00:00',
    });
    assert.equal(await ensureSearchIndexBackfilled(dbBudget), 50);
    assert.ok((await ensureSearchIndexBackfilled(dbBudget)) >= 1);
    assert.equal(
      one<{ n: number }>(
        sqlite,
        "SELECT COUNT(*) AS n FROM search_index_meta WHERE entity_type = 'wiki' AND project_id = ?",
        res50.data.project.id as number
      ).n,
      2
    );

    // Reusing an invite staged by another active import clears import_staging once the second import publishes.
    let linkedMidImport = 0;
    const reuseFail = await traceBatches(
      DB,
      () =>
        app.request('/api/migration/json/import', {
          method: 'POST',
          headers: as('admin'),
          body: {
            project: { project_key: 'REUSEA', name: 'Reuse A' },
            users: [{ ref: 'r1', name: 'Reused User', email: 'reused-invite@example.com' }],
            issues: [
              { key_id: 1, summary: 'a' },
              { key_id: 1, summary: 'dup' },
            ],
          },
        }),
      async (entries) => {
        if (linkedMidImport === 0 && entries.some((s) => s.sql.includes('INSERT INTO statuses'))) {
          linkedMidImport = -1;
          const reuseRes = await app.request('/api/migration/json/import', {
            method: 'POST',
            headers: as('admin'),
            body: {
              project: { project_key: 'REUSEB', name: 'Reuse B' },
              users: [{ ref: 'r1', name: 'Reused User', email: 'reused-invite@example.com' }],
            },
          });
          assert.equal(reuseRes.status, 201);
          linkedMidImport = reuseRes.data.project.id as number;
          // Removing REUSEB's membership BEFORE REUSEA rolls back must not let REUSEA's cleanup delete the published user.
          sqlite.prepare('DELETE FROM project_members WHERE project_id = ?').run(linkedMidImport);
        }
      }
    );
    assert.equal(reuseFail.result.status, 400);
    sqlite.prepare("UPDATE users SET updated_at = datetime('now', '-10 minutes') WHERE email = 'reused-invite@example.com'").run();
    await cleanupStaleImports(DB);
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM users WHERE email = 'reused-invite@example.com'").n, 1);

    // Stale interrupted staged projects and their staged invited users are reaped on the next import,
    // without touching invited users from completed imports.
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status, import_staging, updated_at) VALUES ('staleinv', 'stale-orphan@example.com', 'Stale', '', 'member', 'invited', 1, datetime('now', '-10 minutes'))"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status, import_staging, updated_at) VALUES ('doneinv', 'done-orphan@example.com', 'Done', '', 'member', 'invited', 0, datetime('now', '-10 minutes'))"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO projects (project_key, name, importing, created_by, updated_at) VALUES ('RETRY', 'Interrupted', 1, 1, datetime('now', '-10 minutes'))"
      )
      .run();
    const other = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('sato'),
      body: { project: { project_key: 'OTHER', name: 'Other' } },
    });
    assert.equal(other.status, 201);
    assert.equal(sqlite.prepare("SELECT importing FROM projects WHERE project_key = 'RETRY'").get()?.importing, 1);
    const retryRes = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { project: { project_key: 'RETRY', name: 'Retried' } },
    });
    assert.equal(retryRes.status, 201);
    assert.equal(retryRes.data.project.project_key, 'RETRY');
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM projects WHERE project_key = 'RETRY'").n, 1);
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM users WHERE email = 'stale-orphan@example.com'").n, 0);
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM users WHERE email = 'done-orphan@example.com'").n, 1);

    // 250+ linked members finalize in a single atomic batch with UPDATE importing = 0, and deleting a member before publish aborts publish.
    const bulkMembers = Array.from({ length: 250 }, (_, i) => ({
      ref: `m${i}`,
      name: `Member ${i}`,
      email: `bulk-member-${i}@example.com`,
    }));
    const membersOk = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { project: { project_key: 'MEM250', name: '250 Members' }, users: bulkMembers },
    });
    assert.equal(membersOk.status, 201, JSON.stringify(membersOk.data));
    assert.equal(
      one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM project_members WHERE project_id = ?', membersOk.data.project.id as number).n,
      251
    );

    let deletedVictim = false;
    const memberDeletedFail = await traceBatches(
      DB,
      () =>
        app.request('/api/migration/json/import', {
          method: 'POST',
          headers: as('admin'),
          body: {
            project: { project_key: 'MEMDEL', name: 'Member Deleted' },
            users: [{ ref: 'v1', name: 'Victim', email: 'bulk-member-0@example.com' }],
          },
        }),
      (entries) => {
        if (!deletedVictim && entries.some((s) => s.sql.includes('INSERT INTO statuses'))) {
          deletedVictim = true;
          sqlite.prepare("DELETE FROM users WHERE email = 'bulk-member-0@example.com'").run();
        }
      }
    );
    assert.equal(memberDeletedFail.result.status, 400);
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM projects WHERE project_key = 'MEMDEL'").n, 0);

    // Multi-project imports over 250 member batches still publish atomically (all or none) and keep heartbeat alive.
    const shared2500 = Array.from({ length: 2_500 }, (_, i) => ({
      ref: `s${i}`,
      name: `Shared ${i}`,
      email: `shared-${i}@example.com`,
    }));
    const insertMany = sqlite.prepare(
      "INSERT OR IGNORE INTO users (user_id, email, name, password_hash, role, status) VALUES (?, ?, ?, '', 'member', 'active')"
    );
    for (let i = 0; i < 2_500; i++) insertMany.run(`sh${i}`, `shared-${i}@example.com`, `Shared ${i}`);
    const epochBeforeFail = one<{ import_epoch: number }>(sqlite, 'SELECT import_epoch FROM space_settings WHERE id = 1').import_epoch;
    let deletedShared = 0;
    const multiAtomicFail = await traceBatches(
      DB,
      () =>
        app.request('/api/migration/json/import', {
          method: 'POST',
          headers: as('admin'),
          body: {
            projects: [
              { project: { project_key: 'ATM1', name: 'Atomic 1' }, users: shared2500 },
              { project: { project_key: 'ATM2', name: 'Atomic 2' }, users: shared2500 },
            ],
          },
        }),
      (entries) => {
        if (!deletedShared && entries.some((s) => s.sql.includes('INSERT INTO project_members '))) {
          const del = sqlite
            .prepare(
              "DELETE FROM project_members WHERE project_id = (SELECT id FROM projects WHERE project_key = 'ATM2') AND user_id = (SELECT id FROM users WHERE email = 'shared-2400@example.com')"
            )
            .run();
          deletedShared = Number(del.changes);
        }
      }
    );
    assert.equal(deletedShared, 1);
    assert.equal(multiAtomicFail.result.status, 400);
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM projects WHERE project_key IN ('ATM1', 'ATM2')").n, 0);
    assert.equal(
      one<{ import_epoch: number }>(sqlite, 'SELECT import_epoch FROM space_settings WHERE id = 1').import_epoch,
      epochBeforeFail
    );

    let touchedInMemberBatch = false;
    let cleanedMidMembers = false;
    const realNow2 = Date.now;
    let nowOffset2 = 0;
    Date.now = () => realNow2() + nowOffset2;
    try {
      const multiAtomicOk = await traceBatches(
        DB,
        () =>
          app.request('/api/migration/json/import', {
            method: 'POST',
            headers: as('admin'),
            body: {
              projects: [
                {
                  project: { project_key: 'ATM1', name: 'Atomic 1' },
                  users: [...shared2500, { ref: 'sNew', name: 'Staged New', email: 'staged-atomic@example.com' }],
                },
                {
                  project: { project_key: 'ATM2', name: 'Atomic 2' },
                  users: [...shared2500, { ref: 'sNew2', name: 'Staged Dup', email: 'staged-atomic@example.com' }],
                },
              ],
            },
          }),
        async (entries) => {
          if (!touchedInMemberBatch && entries.some((s) => s.sql.includes('INSERT INTO project_members '))) {
            touchedInMemberBatch = true;
            sqlite.prepare("UPDATE projects SET updated_at = datetime('now', '-10 minutes') WHERE project_key = 'ATM1'").run();
            sqlite.prepare("UPDATE users SET updated_at = datetime('now', '-10 minutes') WHERE email = 'staged-atomic@example.com'").run();
            nowOffset2 += 65_000;
          } else if (touchedInMemberBatch && !cleanedMidMembers) {
            cleanedMidMembers = true;
            await cleanupStaleImports(DB);
          }
        }
      );
      assert.equal(multiAtomicOk.result.status, 201, JSON.stringify(multiAtomicOk.result.data));
      assert.equal(cleanedMidMembers, true);
      assert.equal(
        one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM projects WHERE project_key IN ('ATM1', 'ATM2') AND importing = 0").n,
        2
      );
      assert.equal(
        one<{ import_staging: number }>(sqlite, "SELECT import_staging FROM users WHERE email = 'staged-atomic@example.com'")
          .import_staging,
        0
      );
      assert.equal(
        one<{ n: number }>(
          sqlite,
          "SELECT COUNT(*) AS n FROM project_members pm JOIN users u ON u.id = pm.user_id JOIN projects p ON p.id = pm.project_id WHERE u.email = 'staged-atomic@example.com' AND p.project_key IN ('ATM1', 'ATM2')"
        ).n,
        2
      );
      assert.equal(
        one<{ import_epoch: number }>(sqlite, 'SELECT import_epoch FROM space_settings WHERE id = 1').import_epoch,
        epochBeforeFail + 1
      );
    } finally {
      Date.now = realNow2;
    }

    // deleteImportedProjects never removes already-published (importing = 0) projects.
    await deleteImportedProjects(
      DB,
      [one<{ id: number }>(sqlite, "SELECT id FROM projects WHERE project_key = 'ATM1'").id],
      new Error('post-publish')
    );
    assert.equal(one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM projects WHERE project_key = 'ATM1'").n, 1);
  });

  it('splits large milestone, invitation, user-lookup, and quote-heavy comment batches under 1.5MB SQL+params wire bytes', async () => {
    const { app, sqlite, DB, as } = await workspace();
    const giantQuotes = '"'.repeat(1_100_000);
    const { result: res, batches } = await traceBatches(DB, () =>
      app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: {
          project: { project_key: 'WIRE', name: 'Wire' },
          users: [
            { ref: 'u1', name: 'a'.repeat(1_100_000), email: 'wire1@example.com' },
            { ref: 'u2', name: 'b'.repeat(1_100_000), email: 'wire2@example.com' },
            ...Array.from({ length: 28 }, (_, i) => ({
              ref: `w${i}`,
              name: `${String(i).padStart(2, '0')}${'c'.repeat(53_400)}`,
              email: `w${i}@example.com`,
            })),
          ],
          milestones: [
            { name: 'M1', description: 'x'.repeat(1_100_000) },
            { name: 'M2', description: 'y'.repeat(1_100_000) },
            { name: 'M3', description: 'z'.repeat(399_900) },
          ],
          issues: [
            {
              key_id: 1,
              summary: 'q',
              comments: [{ content: '"'.repeat(600_000) }, { content: '"'.repeat(600_000) }, { content: giantQuotes }],
            },
          ],
        },
      })
    );
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.counts.comments, 3);
    const pid = res.data.project.id as number;
    const saved = sqlite
      .prepare('SELECT content FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.project_id = ? ORDER BY c.id')
      .all(pid) as { content: string }[];
    assert.equal(saved[2].content, giantQuotes);
    const wireBatches = batches.map((b) => Buffer.byteLength(JSON.stringify(b.map((s) => ({ sql: s.sql, params: s.params })))));
    assert.ok(
      wireBatches.every((b) => b <= 1_500_000),
      `Expected every batch <= 1.5MB SQL+params wire bytes, got ${JSON.stringify(wireBatches)}`
    );

    // 11,000+ valid addresses (>2MB combined JSON) chunk cleanly within D1's 2MB value limit.
    const bulkUsers = Array.from({ length: 11_000 }, (_, i) => ({
      ref: `u${i}`,
      name: `U${i}`,
      email: `u${i}-${'a'.repeat(180)}@e.test`,
    }));
    const manyEmails = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('suzuki'),
      body: { project: { project_key: 'MANYMAIL', name: 'Many Emails' }, users: bulkUsers },
    });
    assert.equal(manyEmails.status, 201, JSON.stringify(manyEmails.data));
  });

  it('hides staged invitees, reserves them across concurrent imports, avoids O(N^2) heartbeats, and keeps search cache fast after interrupted imports', async () => {
    const { app, sqlite, DB, as } = await workspace();
    const adminUser = one<AuthUser>(sqlite, "SELECT * FROM users WHERE user_id = 'admin'");

    // 1. Staged invitee stays hidden from /api/users?status=invited and /api/org/users/:id/invite,
    // and survives a rolling-back concurrent import when reserved by another import.
    const linksA = await linkBundleUsers(DB, adminUser, [
      [{ ref: 'u1', name: 'Concurrent Staged', email: 'concurrent-staged@example.com', role: 'member' }],
    ]);
    const stagedId = linksA.invitedIds[0];
    assert.equal(one<{ import_staging: number }>(sqlite, 'SELECT import_staging FROM users WHERE id = ?', stagedId).import_staging, 1);

    const listWhileStaged = await app.request('/api/users?status=invited', { headers: as('admin') });
    assert.equal(listWhileStaged.status, 200);
    assert.equal(
      (listWhileStaged.data.users as { email: string }[]).some((u) => u.email === 'concurrent-staged@example.com'),
      false
    );
    const inviteWhileStaged = await app.request(`/api/org/users/${stagedId}/invite`, { method: 'POST', headers: as('admin') });
    assert.equal(inviteWhileStaged.status, 409);
    const patchWhileStaged = await app.request(`/api/org/users/${stagedId}`, {
      method: 'PATCH',
      headers: as('admin'),
      body: { role: 'admin' },
    });
    assert.equal(patchWhileStaged.status, 404);
    const deleteWhileStaged = await app.request(`/api/org/users/${stagedId}`, { method: 'DELETE', headers: as('admin') });
    assert.equal(deleteWhileStaged.status, 404);
    const addMemberWhileStaged = await app.request('/api/projects/TASK/members', {
      method: 'POST',
      headers: as('admin'),
      body: { user_id: stagedId, role: 'member' },
    });
    assert.equal(addMemberWhileStaged.status, 404);

    // Non-admin imports never see, reuse, or publish another import's staged invitees,
    // and display-name comment attribution excludes staged invitees too.
    const memberUser = one<AuthUser>(sqlite, "SELECT * FROM users WHERE user_id = 'suzuki'");
    const linksNonAdmin = await linkBundleUsers(DB, memberUser, [
      [{ ref: 'm1', name: 'Concurrent Staged', email: 'concurrent-staged@example.com', role: 'member' }],
    ]);
    assert.equal(linksNonAdmin.byRef.get('m1'), undefined);
    assert.equal(one<{ import_staging: number }>(sqlite, 'SELECT import_staging FROM users WHERE id = ?', stagedId).import_staging, 1);

    const [legacyStage] = await stageProjectImports(
      DB,
      adminUser,
      [
        {
          project: { project_key: 'LEGSTG', name: 'Legacy Staged' },
          issues: [{ key_id: 1, summary: 'Leg', comments: [{ author: 'Concurrent Staged', content: 'hi' }] }],
        },
      ],
      await linkBundleUsers(DB, adminUser, [[]]),
      [],
      async () => {}
    );
    assert.equal(
      one<{ created_by: number }>(
        sqlite,
        'SELECT c.created_by FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.project_id = ?',
        legacyStage.project.id
      ).created_by,
      adminUser.id
    );
    await deleteImportedProjects(DB, [legacyStage.project.id], new Error('cleanup'));

    // Failing during user-invite insertion after a reservation increment releases that reservation immediately.
    const origPrepFail = DB.prepare.bind(DB);
    DB.prepare = (sql: string) => {
      if (sql.includes('INSERT INTO users ')) throw new Error('simulated invite insert error');
      return origPrepFail(sql);
    };
    try {
      await assert.rejects(
        () =>
          linkBundleUsers(DB, adminUser, [
            [
              { ref: 'b1', name: 'Concurrent Staged', email: 'concurrent-staged@example.com', role: 'member' },
              { ref: 'b2', name: 'Failing New', email: 'failing-new@example.com', role: 'member' },
            ],
          ]),
        /simulated invite insert error/
      );
    } finally {
      DB.prepare = origPrepFail;
    }
    assert.equal(one<{ import_staging: number }>(sqlite, 'SELECT import_staging FROM users WHERE id = ?', stagedId).import_staging, 1);

    // Duplicate ref shadowing a different staged account never acquires an unused reservation.
    const unusedStaged = await linkBundleUsers(DB, adminUser, [
      [{ ref: 'x1', name: 'Unused Shadow', email: 'unused-shadow@example.com', role: 'member' }],
    ]);
    const unusedStagedId = unusedStaged.invitedIds[0];
    await assert.rejects(
      linkBundleUsers(DB, adminUser, [
        [
          { ref: 'b1', name: 'Concurrent Staged', email: 'concurrent-staged@example.com', role: 'member' },
          { ref: 'b1', name: 'Unused Shadow', email: 'unused-shadow@example.com', role: 'member' },
        ],
      ]),
      /ref/
    );
    const linksB = await linkBundleUsers(DB, adminUser, [
      [{ ref: 'b1', name: 'Concurrent Staged', email: 'concurrent-staged@example.com', role: 'member' }],
    ]);
    assert.equal(linksB.byRef.get('b1'), stagedId);
    assert.equal(one<{ import_staging: number }>(sqlite, 'SELECT import_staging FROM users WHERE id = ?', stagedId).import_staging, 2);
    assert.equal(
      one<{ import_staging: number }>(sqlite, 'SELECT import_staging FROM users WHERE id = ?', unusedStagedId).import_staging,
      1
    );
    await cleanupInvitedUsers(DB, unusedStaged.invitedIds);

    // Import A aborts and runs cleanup before Import B stages its project or memberships.
    await cleanupInvitedUsers(DB, [...linksA.invitedIds, ...linksA.reservedStagedIds]);
    assert.equal(one<{ import_staging: number }>(sqlite, 'SELECT import_staging FROM users WHERE id = ?', stagedId).import_staging, 1);

    const [stagedB] = await stageProjectImports(
      DB,
      adminUser,
      [
        {
          project: { project_key: 'CONCB', name: 'Conc B' },
          users: [{ ref: 'b1', name: 'Concurrent Staged', email: 'concurrent-staged@example.com' }],
        },
      ],
      linksB,
      [],
      async () => {}
    );
    await finalizeProjectImports(DB, [stagedB], [...linksB.invitedIds, ...linksB.reservedStagedIds]);
    assert.equal(one<{ import_staging: number }>(sqlite, 'SELECT import_staging FROM users WHERE id = ?', stagedId).import_staging, 0);

    const listAfterPublish = await app.request('/api/users?status=invited', { headers: as('admin') });
    assert.equal(
      (listAfterPublish.data.users as { email: string }[]).some((u) => u.email === 'concurrent-staged@example.com'),
      true
    );
    const inviteAfterPublish = await app.request(`/api/org/users/${stagedId}/invite`, { method: 'POST', headers: as('admin') });
    assert.equal(inviteAfterPublish.status, 200);
    const addMemberAfterPublish = await app.request('/api/projects/TASK/members', {
      method: 'POST',
      headers: as('admin'),
      body: { user_id: stagedId, role: 'member' },
    });
    assert.equal(addMemberAfterPublish.status, 201);

    // Same-import invited user resolves via unique display-name comment attribution.
    const sameImportByName = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        project: { project_key: 'NAMEINV', name: 'Name Invited' },
        users: [{ ref: 'a1', name: 'Unique Staged Alice', email: 'unique-alice@example.com' }],
        issues: [{ key_id: 1, summary: 'By Name', comments: [{ author: 'Unique Staged Alice', content: 'attributed' }] }],
      },
    });
    assert.equal(sameImportByName.status, 201);
    const aliceId = one<{ id: number }>(sqlite, "SELECT id FROM users WHERE email = 'unique-alice@example.com'").id;
    assert.equal(
      one<{ created_by: number }>(
        sqlite,
        'SELECT c.created_by FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.project_id = ?',
        sameImportByName.data.project.id
      ).created_by,
      aliceId
    );

    // 2. Multi-project bundle uses one time-gated heartbeat instead of per-bundle touch queries.
    const bundles = Array.from({ length: 12 }, (_, i) => ({
      project: { project_key: `HB${i}`, name: `Heartbeat ${i}` },
      issues: [{ key_id: 1, summary: `Issue ${i}` }],
    }));
    const queries = (DB as unknown as { _queries: () => number })._queries;
    const start = queries();
    const quickMulti = await traceBatches(DB, () =>
      app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: { projects: bundles },
      })
    );
    assert.equal(quickMulti.result.status, 201);
    assert.equal(quickMulti.result.data.projects.length, 12);
    assert.ok(queries() - start <= 50);
    const statements = [...quickMulti.batches.flat().map((s) => s.sql), ...quickMulti.singles];
    const heartbeatTouches = statements.filter((sql) => sql.includes("UPDATE projects SET updated_at = datetime('now')"));
    assert.equal(heartbeatTouches.length, 0);

    // 3. An interrupted importing = 1 project does not prevent ensureSearchIndexBackfilled from using the boundary cache.
    await ensureSearchIndexBackfilled(DB);
    await ensureSearchIndexBackfilled(DB);
    const stuckRes = sqlite
      .prepare("INSERT INTO projects (project_key, name, importing, created_by) VALUES ('STUCK1', 'Stuck', 1, ?)")
      .run(adminUser.id);
    sqlite
      .prepare(
        "INSERT INTO issues (project_id, key_id, issue_key, summary, created_by, updated_by) VALUES (?, 1, 'STUCK1-1', 'Stuck Hidden', ?, ?)"
      )
      .run(Number(stuckRes.lastInsertRowid), adminUser.id, adminUser.id);

    const hidden = Number(stuckRes.lastInsertRowid);
    const beforeHidden = queries();
    assert.equal(await ensureSearchIndexBackfilled(DB), 0);
    sqlite.prepare("INSERT INTO wikis (project_id,name,content) VALUES (?,'Hidden','w')").run(hidden);
    sqlite.prepare("INSERT INTO documents (project_id,title) VALUES (?,'Hidden')").run(hidden);
    assert.equal(await ensureSearchIndexBackfilled(DB), 0);
    assert.equal(queries() - beforeHidden, 2, 'staged rows must not trigger extra backfill queries');

    // Publishing another project increments import_epoch, invalidating the cache so new issues backfill immediately.
    const pub = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        project: { project_key: 'CACHEPUB', name: 'Cache Pub' },
        issues: [{ key_id: 1, summary: 'Cache Published Unique Token' }],
      },
    });
    assert.equal(pub.status, 201);
    const indexedCount = await ensureSearchIndexBackfilled(DB);
    assert.equal(indexedCount, 2);
    assert.equal(
      one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM search_index_meta WHERE entity_type = 'issue' AND entity_key = 'CACHEPUB-1'").n,
      1
    );
    assert.equal(
      one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM search_index_fts WHERE search_index_fts MATCH 'Cache'").n >= 1,
      true
    );
    assert.equal(
      one<{ n: number }>(
        sqlite,
        "SELECT COUNT(*) AS n FROM search_index_meta WHERE entity_type = 'issue' AND project_id = ?",
        Number(stuckRes.lastInsertRowid)
      ).n,
      0
    );

    const prepare = DB.prepare.bind(DB);
    let recounted = false;
    DB.prepare = (sql: string) => {
      if (sql.includes(' AS total_issues')) recounted = true;
      return prepare(sql);
    };
    try {
      assert.equal(await ensureSearchIndexBackfilled(DB), 0);
      assert.equal(recounted, false);
    } finally {
      DB.prepare = prepare;
    }

    // Dropping the highest meta index entry invalidates cached bounds even when source issue bounds do not change.
    await ensureSearchIndexBackfilled(DB);
    sqlite.prepare("DELETE FROM search_index_meta WHERE entity_type = 'issue' AND entity_key = 'CACHEPUB-1'").run();
    assert.equal((await ensureSearchIndexBackfilled(DB)) >= 1, true);
    assert.equal(
      one<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM search_index_meta WHERE entity_type = 'issue' AND entity_key = 'CACHEPUB-1'").n,
      1
    );

    // Partial backfill evicts cached bounds across handles so remaining interior gaps are not skipped after repairing the boundary row.
    await ensureSearchIndexBackfilled(DB);
    await ensureSearchIndexBackfilled(DB);
    const dbWarm2 = sqliteAsD1(sqlite);
    await ensureSearchIndexBackfilled(dbWarm2);
    const issueBounds = one<{ minId: number; midId: number }>(
      sqlite,
      'SELECT MIN(id) AS minId, (SELECT id FROM issues WHERE id > (SELECT MIN(id) FROM issues) ORDER BY id ASC LIMIT 1) AS midId FROM issues'
    );
    sqlite
      .prepare("DELETE FROM search_index_meta WHERE entity_type = 'issue' AND entity_id IN (?, ?)")
      .run(issueBounds.minId, issueBounds.midId);
    const origPrepEpochFail = DB.prepare.bind(DB);
    DB.prepare = (sql: string) => {
      if (sql.includes('UPDATE space_settings SET import_epoch')) throw new Error('simulated epoch fail');
      return origPrepEpochFail(sql);
    };
    try {
      assert.equal(await ensureSearchIndexBackfilled(DB, { maxRows: 1 }), 0);
      assert.equal(
        sqlite
          .prepare("SELECT 1 FROM search_index_meta WHERE entity_type = 'issue' AND entity_id IN (?, ?)")
          .get(issueBounds.minId, issueBounds.midId),
        undefined
      );
    } finally {
      DB.prepare = origPrepEpochFail;
    }
    assert.equal(await ensureSearchIndexBackfilled(DB, { maxRows: 1 }), 1);
    assert.equal(await ensureSearchIndexBackfilled(dbWarm2, { maxRows: 1 }), 1);
    assert.equal(
      one<{ n: number }>(
        sqlite,
        "SELECT COUNT(*) AS n FROM search_index_meta WHERE entity_type = 'issue' AND entity_id IN (?, ?)",
        issueBounds.minId,
        issueBounds.midId
      ).n,
      2
    );
  });
});

describe('CSV import', () => {
  it('reads back every column of the CSV export', async () => {
    const { app, sqlite, as } = await workspace();
    const pack = one<{ id: number }>(sqlite, "SELECT id FROM projects WHERE project_key = 'TASK'");
    const field = sqlite
      .prepare("INSERT INTO custom_fields (project_id, name, field_type, options_json, required) VALUES (?, '見積', 'number', '[]', 0)")
      .run(pack.id);
    sqlite
      .prepare("UPDATE issues SET estimated_hours = 5, actual_hours = 2.5, custom_fields_json = ? WHERE issue_key = 'TASK-2'")
      .run(JSON.stringify({ [String(field.lastInsertRowid)]: 8 }));
    const csv = await app.request('/api/projects/TASK/issues?format=csv', { headers: as('admin') });
    assert.equal(csv.status, 200);
    const before = one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM issues WHERE project_id = ?', pack.id).n;

    const res = await app.request('/api/projects/TASK/import/csv', { method: 'POST', headers: as('admin'), body: { csv: csv.data } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.imported, before);
    assert.deepEqual(res.data.warnings, []);
    assert.deepEqual(res.data.ignoredColumns, ['登録日', '更新日']);

    const columns = `it.name AS type, s.name AS status, i.priority_id, i.assignee_id, i.category_id, i.milestone_id,
      i.start_date, i.due_date, i.estimated_hours, i.actual_hours, i.custom_fields_json`;
    const row = (key: string) =>
      one<Record<string, unknown>>(
        sqlite,
        `SELECT ${columns} FROM issues i LEFT JOIN issue_types it ON it.id = i.issue_type_id LEFT JOIN statuses s ON s.id = i.status_id WHERE i.issue_key = ?`,
        key
      );
    const copyKey = one<{ issue_key: string }>(
      sqlite,
      "SELECT issue_key FROM issues WHERE project_id = ? AND summary = (SELECT summary FROM issues WHERE issue_key = 'TASK-2') ORDER BY id DESC",
      pack.id
    ).issue_key;
    assert.notEqual(copyKey, 'TASK-2');
    assert.deepEqual(row(copyKey), row('TASK-2'));
  });

  it('report the values and rows it could not use instead of dropping them silently', async () => {
    const { app, sqlite, as } = await workspace();
    const pack = one<{ id: number; issue_seq: number }>(sqlite, "SELECT id, issue_seq FROM projects WHERE project_key = 'TASK'");
    sqlite
      .prepare("INSERT INTO custom_fields (project_id, name, field_type, options_json, required) VALUES (?, '顧客', 'text', '[]', 1)")
      .run(pack.id);
    const sato = one<{ id: number; name: string }>(sqlite, "SELECT id, name FROM users WHERE user_id = 'sato'");
    const csv = [
      'キー,件名,担当者,期限日,予定時間,親課題,顧客,登録者',
      `OLD-1,親,${sato.name},2025/3/9,4,,A社,someone`,
      'OLD-2,子,存在しない人,来週,abc,OLD-1,B社,someone',
      'OLD-3,顧客なし,,,,,,someone',
    ].join('\n');
    const res = await app.request('/api/projects/TASK/import/csv', { method: 'POST', headers: as('sato'), body: { csv } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.imported, 2);
    assert.equal(res.data.skipped, 1);
    assert.deepEqual(res.data.ignoredColumns, ['登録者']);
    assert.ok(res.data.warnings.some((w: string) => w.includes('4行目') && w.includes('顧客')));
    assert.ok(res.data.warnings.some((w: string) => w.includes('担当者「存在しない人」')));
    assert.ok(res.data.warnings.some((w: string) => w.includes('期限日「来週」')));
    assert.ok(res.data.warnings.some((w: string) => w.includes('予定時間「abc」')));

    const parent = one<{ id: number; assignee_id: number; due_date: string; estimated_hours: number; key_id: number }>(
      sqlite,
      "SELECT id, assignee_id, due_date, estimated_hours, key_id FROM issues WHERE project_id = ? AND summary = '親'",
      pack.id
    );
    assert.equal(parent.assignee_id, sato.id);
    assert.equal(parent.due_date, '2025-03-09');
    assert.equal(parent.estimated_hours, 4);
    assert.equal(parent.key_id, pack.issue_seq + 1);
    const child = one<{ parent_issue_id: number; assignee_id: number | null }>(
      sqlite,
      "SELECT parent_issue_id, assignee_id FROM issues WHERE project_id = ? AND summary = '子'",
      pack.id
    );
    assert.equal(child.parent_issue_id, parent.id);
    assert.equal(child.assignee_id, null);
  });
});

describe('project webhooks', () => {
  it('keeps an omitted secret and clears it on explicit null', async () => {
    const { app, as } = await workspace();
    const headers = as('admin');
    const path = '/api/projects/TASK/webhooks';
    const body = { name: 'hook', url: 'https://example.test/hook', secret: 'null' };
    const created = await app.request(path, { method: 'POST', headers, body });
    const id = created.data.webhook.id;
    for (const [patch, expected] of [
      [{ active: false }, 1],
      [{ secret: null }, 0],
    ] as const) {
      const res = await app.request(`${path}/${id}`, { method: 'PATCH', headers, body: patch });
      assert.equal(res.status, 200);
      const list = await app.request(path, { headers });
      assert.equal(list.data.webhooks.find((w: { id: number }) => w.id === id).has_secret, expected);
    }
  });

  it('refuse an empty or unknown event list instead of subscribing to every event', async () => {
    const { app, as } = await workspace();
    const base = { name: 'hook', url: 'https://example.test/hook' };
    const empty = await app.request('/api/projects/TASK/webhooks', { method: 'POST', headers: as('admin'), body: { ...base, events: [] } });
    assert.equal(empty.status, 400);
    const unknown = await app.request('/api/projects/TASK/webhooks', {
      method: 'POST',
      headers: as('admin'),
      body: { ...base, events: ['issue.created', 'issue.exploded'] },
    });
    assert.equal(unknown.status, 400);

    const created = await app.request('/api/projects/TASK/webhooks', {
      method: 'POST',
      headers: as('admin'),
      body: { ...base, events: ['issue.created'] },
    });
    assert.equal(created.status, 201);
    const id = created.data.webhook.id;
    const cleared = await app.request(`/api/projects/TASK/webhooks/${id}`, { method: 'PATCH', headers: as('admin'), body: { events: [] } });
    assert.equal(cleared.status, 400);
    const list = await app.request('/api/projects/TASK/webhooks', { headers: as('admin') });
    assert.deepEqual(list.data.webhooks.find((w: { id: number }) => w.id === id).events, ['issue.created']);
  });
});

describe('CSV encoding detection', () => {
  it('decodes UTF-8, UTF-8 with BOM, valid UTF-8 containing U+FFFD, and Shift_JIS payloads', () => {
    const utf8Bytes = new TextEncoder().encode('件名,状態\nテスト課題,未対応');
    assert.equal(decodeCsvBytes(utf8Bytes), '件名,状態\nテスト課題,未対応');

    const bomBytes = new TextEncoder().encode('\uFEFF件名,状態\n課題A,未対応');
    assert.equal(decodeCsvBytes(bomBytes), '件名,状態\n課題A,未対応');

    const fffdBytes = new TextEncoder().encode('件名,状態\n文字\uFFFD課題,未対応');
    assert.equal(decodeCsvBytes(fffdBytes), '件名,状態\n文字\uFFFD課題,未対応');

    const sjisBytes = new Uint8Array([
      0x8c, 0x8f, 0x96, 0xbc, 0x2c, 0x8f, 0xf3, 0x91, 0xd4, 0x0a, 0x83, 0x65, 0x83, 0x58, 0x83, 0x67, 0x89, 0xdb, 0x91, 0xe8, 0x2c, 0x96,
      0xa2, 0x91, 0xce, 0x89, 0x9e,
    ]);
    assert.equal(decodeCsvBytes(sjisBytes), '件名,状態\nテスト課題,未対応');
  });
});
