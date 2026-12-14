import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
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
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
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
  });
  const as = (handle: string) => {
    return { 'X-API-Key': seededApiKey(sqlite, handle) };
  };
  return { app, sqlite, DB, as };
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
    assert.equal(stmtsByTable.get('issue_comments'), 125);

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
    const bigText = 'あ'.repeat(400_000); // 1.2MB UTF-8: > 900KB statement threshold, < 2MB D1 value limit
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
    assert.equal(batches.flat().filter((s) => /^INSERT INTO issues /i.test(s.sql)).length, 2);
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
        ['前', 400_000, null, '2024.0', '7.0', 1, null, null],
        ['後', 0, issues[0].id, '0.0', '0.0', 1, '0.0', '0.0'],
        ['既定', 0, null, '0.0', '0.0', 1, null, null],
      ]
    );
    assert.equal(one<{ n: number }>(sqlite, 'SELECT COUNT(*) AS n FROM issue_relations WHERE issue_id = ?', issues[0].id).n, 1);
    const comments = sqlite
      .prepare('SELECT content FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.project_id = ? ORDER BY c.id')
      .all(pid) as { content: string }[];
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
    const stagedId = linksA.invitedIds![0];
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
    assert.equal(linksNonAdmin.byBundle[0].get('m1'), undefined);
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
      { byBundle: [new Map()], invited: 0 },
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
    const unusedStagedId = unusedStaged.invitedIds![0];
    const linksB = await linkBundleUsers(DB, adminUser, [
      [
        { ref: 'b1', name: 'Concurrent Staged', email: 'concurrent-staged@example.com', role: 'member' },
        { ref: 'b1', name: 'Unused Shadow', email: 'unused-shadow@example.com', role: 'member' },
      ],
    ]);
    assert.equal(linksB.byBundle[0].get('b1'), stagedId);
    assert.equal(one<{ import_staging: number }>(sqlite, 'SELECT import_staging FROM users WHERE id = ?', stagedId).import_staging, 2);
    assert.equal(
      one<{ import_staging: number }>(sqlite, 'SELECT import_staging FROM users WHERE id = ?', unusedStagedId).import_staging,
      1
    );
    await cleanupInvitedUsers(DB, unusedStaged.invitedIds ?? []);

    // Import A aborts and runs cleanup before Import B stages its project or memberships.
    await cleanupInvitedUsers(DB, [...(linksA.invitedIds ?? []), ...(linksA.reservedStagedIds ?? [])]);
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
    await finalizeProjectImports(DB, [stagedB], [...(linksB.invitedIds ?? []), ...(linksB.reservedStagedIds ?? [])]);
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
      await assert.rejects(() => ensureSearchIndexBackfilled(DB, { maxRows: 1 }), /simulated epoch fail/);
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
