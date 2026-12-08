import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/migration/json/import': jsonImportRoute,
  });
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const queries = () => (DB as unknown as { _queries: () => number })._queries();
  const userId = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  return { app, sqlite, as, queries, userId };
}

type Row = Record<string, unknown>;

/** A bundle in the shape the JSON export writes, with `count` issues: each has a comment, a change-log-only comment and an empty one. */
function bundle(count: number, overrides: Row = {}): Row {
  return {
    format: 'tasklog-export-v1',
    project: { project_key: 'PIN', name: '固定化の確認' },
    issueTypes: [{ name: 'タスク', color: '#1C7ED6' }],
    statuses: [
      { name: '未対応', color: '#E5484D', is_closed: 0 },
      { name: '完了', color: '#30A46C', is_closed: 1 },
    ],
    categories: [{ name: '画面' }, { name: 'API' }],
    milestones: [{ name: 'v1', description: '最初', start_date: '2026-01-01', release_due_date: '2026-02-01' }],
    users: [
      { ref: 'u-a', name: '利用者A', email: 'person-a@example.com', role: 'member', project_role: 'admin' },
      { ref: 'u-b', name: '利用者B', email: 'person-b@example.com', role: 'member' },
    ],
    issues: Array.from({ length: count }, (_, n) => ({
      key_id: n === 2 ? undefined : n + 1,
      issue_key: `OLD-${n + 1}`,
      summary: `課題 ${n + 1}`,
      description: `説明 ${n + 1}`,
      issue_type_name: n === 0 ? '無い種別' : 'タスク',
      status_name: n === 1 ? '完了' : n === 3 ? '無い状態' : '未対応',
      priority_id: n === 4 ? 0 : 2,
      resolution_id: n === 1 ? 0 : n === 5 ? 9 : null,
      category_name: n % 2 === 0 ? '画面' : n === 7 ? '無い分類' : null,
      milestone_name: 'v1',
      assignee_ref: 'u-b',
      created_by_ref: 'u-a',
      created_at: '2026-01-02 03:04:05',
      parent_issue_key: n > 0 && n % 10 === 0 ? 'OLD-1' : null,
      comments: [
        { content: `コメント ${n + 1}`, change_log: [], author_ref: 'u-a', created_at: '2026-01-03 00:00:00' },
        { content: '', change_log: [{ field: 'status_id', label: '状態', old: '未対応', new: '完了' }], author_ref: 'u-b' },
        { content: '', change_log: [] },
      ],
    })),
    relations: count > 60 ? [{ issue_key: 'OLD-2', related_issue_key: 'OLD-60' }] : [],
    wikis: [{ name: '手順', content: '本文', tags: ['a'] }],
    ...overrides,
  };
}

describe('importing a Tasklog JSON bundle', () => {
  it('keeps what it has always produced: keys, defaults, comments, links, wikis and counts', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const res = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bundle(61) });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.deepEqual(res.data.counts, { issues: 61, comments: 122, wikis: 1 });
    assert.equal(res.data.project.project_key, 'PIN');
    const projectId = res.data.project.id as number;
    const issue = (keyId: number) =>
      sqlite.prepare('SELECT * FROM issues WHERE project_id = ? AND key_id = ?').get(projectId, keyId) as Row;

    // A missing key_id takes the number after the largest so far.
    assert.equal(issue(3).summary, '課題 3');
    assert.equal(issue(3).issue_key, 'PIN-3');
    const statuses = sqlite.prepare('SELECT id, name FROM statuses WHERE project_id = ? ORDER BY display_order').all(projectId) as Row[];
    const types = sqlite.prepare('SELECT id, name FROM issue_types WHERE project_id = ? ORDER BY display_order').all(projectId) as Row[];
    assert.equal(issue(1).issue_type_id, types[0].id);
    assert.equal(issue(4).status_id, statuses[0].id);
    assert.equal(issue(2).resolution_id, 0);
    assert.equal(issue(6).resolution_id, null);
    assert.equal(issue(5).priority_id, 3);
    assert.equal(issue(8).category_id, null);
    assert.equal(issue(1).created_at, '2026-01-02 03:04:05');
    // A space admin's import invites the people it names and records them as authors and assignees.
    const invited = (email: string) => sqlite.prepare('SELECT id, status FROM users WHERE email = ?').get(email) as Row;
    assert.equal(invited('person-a@example.com').status, 'invited');
    assert.equal(issue(1).created_by, invited('person-a@example.com').id);
    assert.equal(issue(1).assignee_id, invited('person-b@example.com').id);
    assert.notEqual(issue(1).created_by, userId('admin'));

    // A comment with only a change log is kept; an empty one is not.
    const comments = sqlite
      .prepare('SELECT content, change_log_json, created_by FROM issue_comments WHERE issue_id = ? ORDER BY id')
      .all(issue(1).id as number) as Row[];
    assert.equal(comments.length, 2);
    assert.equal(comments[0].content, 'コメント 1');
    assert.match(String(comments[1].change_log_json), /状態/);

    // Parents and relations resolve by the old keys, past the first 50 issues.
    assert.equal(issue(11).parent_issue_id, issue(1).id);
    assert.equal(issue(61).parent_issue_id, issue(1).id);
    const relation = sqlite
      .prepare('SELECT issue_id, related_issue_id FROM issue_relations WHERE issue_id = ?')
      .get(issue(2).id as number) as Row;
    assert.equal(relation.related_issue_id, issue(60).id);

    const seq = sqlite.prepare('SELECT issue_seq FROM projects WHERE id = ?').get(projectId) as Row;
    assert.equal(seq.issue_seq, 61);
    const milestone = sqlite.prepare('SELECT * FROM milestones WHERE project_id = ?').get(projectId) as Row;
    assert.deepEqual([milestone.name, milestone.release_due_date], ['v1', '2026-02-01']);
    const wikis = sqlite.prepare('SELECT name, content FROM wikis WHERE project_id = ? ORDER BY name').all(projectId) as Row[];
    assert.deepEqual(
      wikis.map((w) => w.name),
      ['Home', '手順']
    );
    assert.equal(wikis[0].content, '# 固定化の確認\n\nBacklogから移行されたプロジェクトです。');
    const revisions = sqlite
      .prepare('SELECT COUNT(*) AS c FROM wiki_revisions r JOIN wikis w ON w.id = r.wiki_id WHERE w.project_id = ?')
      .get(projectId) as Row;
    assert.equal(revisions.c, 1);
  });

  it('takes the next free key on a second import and leaves the import tables alone', async () => {
    const { app, sqlite, as } = await workspace();
    await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bundle(3) });
    const again = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bundle(3) });
    assert.equal(again.status, 201);
    assert.equal(again.data.project.project_key, 'PIN_2');
    const count = (table: string) => (sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    assert.equal(count('import_sources'), 0);
    assert.equal(count('import_refs'), 0);
  });

  it('records the importer as the author when the importer is not a space admin', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('sato'),
      body: bundle(2, { users: [] }),
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const authors = sqlite
      .prepare('SELECT DISTINCT cm.created_by FROM issue_comments cm JOIN issues i ON i.id = cm.issue_id WHERE i.project_id = ?')
      .all(res.data.project.id) as Row[];
    assert.deepEqual(
      authors.map((a) => a.created_by),
      [userId('sato')]
    );
  });

  it('imports two thousand issues within a handful of D1 queries', async () => {
    const { app, as, queries } = await workspace();
    const before = queries();
    const res = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bundle(2000) });
    assert.equal(res.status, 201, JSON.stringify(res.data).slice(0, 300));
    const used = queries() - before;
    // 12 with sign-in and user linking when this was written; the issues themselves go in one batch.
    assert.ok(used <= 12, `D1 queries: ${used}`);
  });
});
