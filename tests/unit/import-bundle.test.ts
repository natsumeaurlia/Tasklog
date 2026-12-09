import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { serverKeys } from '../../cli/src/jooto/push.ts';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as exportJsonRoute from '../../routes/api/projects/[key]/export/json.ts';
import { utf8Length } from '../../server/import-bundle.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/migration/json/import': jsonImportRoute,
    '/api/projects/:key/export/json': exportJsonRoute,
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
    assert.equal(wikis[0].content, '# 固定化の確認\n\nインポートされたプロジェクトです。');
    const revisions = sqlite
      .prepare('SELECT COUNT(*) AS c FROM wiki_revisions r JOIN wikis w ON w.id = r.wiki_id WHERE w.project_id = ?')
      .get(projectId) as Row;
    assert.equal(revisions.c, 1);
  });

  it('answers a broken list with 400 as before, and leaves no project behind', async () => {
    const { app, sqlite, as } = await workspace();
    const projects = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n;
    const before = projects();
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: bundle(1, { statuses: [null] }),
    });
    assert.deepEqual([res.status, res.data.error?.code], [400, 'IMPORT_FAILED']);
    assert.equal(projects(), before);
  });

  it('takes the next free key on a second import', async () => {
    const { app, as } = await workspace();
    await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bundle(3) });
    const again = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bundle(3) });
    assert.equal(again.status, 201);
    assert.equal(again.data.project.project_key, 'PIN_2');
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

  it('exports every category, assignee, watcher and checklist after the fields it had, and imports them back', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const run = (sql: string, ...params: (string | number)[]) => sqlite.prepare(sql).run(...params);
    const task = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number };
    const issue = sqlite.prepare('SELECT id, issue_key FROM issues WHERE project_id = ? ORDER BY key_id LIMIT 1').get(task.id) as Row;
    const issueId = issue.id as number;
    run("UPDATE categories SET color = '#E5484D', display_order = 2 WHERE project_id = ?", task.id);
    const cats = sqlite.prepare('SELECT id, name FROM categories WHERE project_id = ? ORDER BY id LIMIT 2').all(task.id) as {
      id: number;
      name: string;
    }[];
    run('UPDATE issues SET category_id = ?, assignee_id = ? WHERE id = ?', cats[1].id, userId('sato'), issueId);
    run('DELETE FROM issue_categories WHERE issue_id = ?', issueId);
    for (const c of cats) run('INSERT INTO issue_categories (issue_id, category_id) VALUES (?, ?)', issueId, c.id);
    run('DELETE FROM issue_assignees WHERE issue_id = ?', issueId);
    for (const u of ['tanaka', 'sato'])
      run("INSERT INTO issue_assignees (issue_id, user_id, role) VALUES (?, ?, 'assignee')", issueId, userId(u));
    run('INSERT OR IGNORE INTO issue_watchers (issue_id, user_id) VALUES (?, ?)', issueId, userId('suzuki'));
    const listId = run("INSERT INTO issue_checklists (issue_id, title, position) VALUES (?, '準備', 0)", issueId).lastInsertRowid;
    run(
      "INSERT INTO issue_checklist_items (checklist_id, content, checked, assignee_id, due_date, position) VALUES (?, '確認する', 1, ?, '2026-03-01', 0)",
      Number(listId),
      userId('tanaka')
    );

    const exported = await app.request('/api/projects/TASK/export/json', { headers: as('admin') });
    assert.equal(exported.status, 200);
    const bundle = exported.data as Row & { issues: Row[]; statuses: Row[]; categories: Row[]; project: Row };
    assert.deepEqual(Object.keys(bundle.project).slice(-2), ['git_enabled', 'archived']);
    assert.deepEqual(Object.keys(bundle.statuses[0]), ['name', 'color', 'display_order', 'is_closed', 'hidden_on_board']);
    assert.deepEqual(Object.keys(bundle.categories[0]), ['name', 'color', 'display_order', 'ref']);
    const first = bundle.issues.find((i) => i.issue_key === issue.issue_key)!;
    assert.deepEqual(Object.keys(first), [
      'key_id',
      'issue_key',
      'summary',
      'description',
      'priority_id',
      'start_date',
      'due_date',
      'estimated_hours',
      'actual_hours',
      'created_at',
      'resolution_id',
      'issue_type_name',
      'status_name',
      'category_name',
      'milestone_name',
      'parent_issue_key',
      'custom_fields',
      'assignee_ref',
      'created_by_ref',
      'comments',
      'category_names',
      'assignee_refs',
      'watcher_refs',
      'updated_at',
      'checklists',
      'start_time',
      'due_time',
      'category_refs',
    ]);
    assert.deepEqual(first.category_names, [cats[1].name, cats[0].name]);
    assert.deepEqual(first.category_refs, [String(cats[1].id), String(cats[0].id)]);
    assert.deepEqual(first.assignee_refs, [String(userId('sato')), String(userId('tanaka'))]);
    assert.deepEqual(first.watcher_refs, [String(userId('suzuki'))]);
    assert.deepEqual(first.checklists, [
      {
        title: '準備',
        items: [
          {
            content: '確認する',
            checked: 1,
            assignee_ref: String(userId('tanaka')),
            start_date: '',
            due_date: '2026-03-01',
            start_time: '',
            due_time: '',
          },
        ],
      },
    ]);

    const imported = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { ...bundle, project: { ...bundle.project, project_key: 'COPY' } },
    });
    assert.equal(imported.status, 201, JSON.stringify(imported.data));
    const copy = sqlite.prepare('SELECT * FROM issues WHERE issue_key = ?').get(`COPY-${String(issue.issue_key).split('-')[1]}`) as Row;
    const copyId = copy.id as number;
    const names = (sql: string) => (sqlite.prepare(sql).all(copyId) as { v: string | number }[]).map((r) => r.v);
    assert.equal(copy.assignee_id, userId('sato'));
    assert.deepEqual(
      names('SELECT c.name AS v FROM issue_categories ic JOIN categories c ON c.id = ic.category_id WHERE ic.issue_id = ? ORDER BY c.id'),
      cats.map((c) => c.name)
    );
    assert.deepEqual(
      names('SELECT user_id AS v FROM issue_assignees WHERE issue_id = ? ORDER BY user_id'),
      [userId('sato'), userId('tanaka')].sort((a, b) => a - b)
    );
    assert.deepEqual(names('SELECT user_id AS v FROM issue_watchers WHERE issue_id = ?'), [userId('suzuki')]);
    assert.deepEqual(
      names(
        'SELECT it.assignee_id AS v FROM issue_checklist_items it JOIN issue_checklists cl ON cl.id = it.checklist_id WHERE cl.issue_id = ?'
      ),
      [userId('tanaka')]
    );
    assert.equal(copy.updated_at, first.updated_at);
  });

  it('brings back the primary assignee and category of issues saved before the lists existed', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const run = (sql: string, ...params: (string | number)[]) => sqlite.prepare(sql).run(...params);
    const task = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number };
    const [older, mixed] = sqlite.prepare('SELECT id, key_id FROM issues WHERE project_id = ? ORDER BY key_id LIMIT 2').all(task.id) as {
      id: number;
      key_id: number;
    }[];
    const cats = sqlite.prepare('SELECT id, name FROM categories WHERE project_id = ? ORDER BY id LIMIT 2').all(task.id) as {
      id: number;
      name: string;
    }[];
    for (const id of [older.id, mixed.id]) {
      run('DELETE FROM issue_assignees WHERE issue_id = ?', id);
      run('DELETE FROM issue_categories WHERE issue_id = ?', id);
    }
    run('UPDATE issues SET assignee_id = ?, category_id = ? WHERE id = ?', userId('sato'), cats[0].id, older.id);
    run('UPDATE issues SET assignee_id = ?, category_id = ? WHERE id = ?', userId('sato'), cats[1].id, mixed.id);
    run("INSERT INTO issue_assignees (issue_id, user_id, role) VALUES (?, ?, 'assignee')", mixed.id, userId('tanaka'));
    run('INSERT INTO issue_categories (issue_id, category_id) VALUES (?, ?)', mixed.id, cats[0].id);

    const exported = await app.request('/api/projects/TASK/export/json', { headers: as('admin') });
    assert.equal(exported.status, 200);
    const bundle = exported.data as Row & { issues: Row[]; project: Row };
    const byKey = (keyId: number) => bundle.issues.find((i) => i.key_id === keyId)!;
    assert.deepEqual([byKey(older.key_id).assignee_refs, byKey(older.key_id).category_names], [[String(userId('sato'))], [cats[0].name]]);
    assert.deepEqual(
      [byKey(mixed.key_id).assignee_refs, byKey(mixed.key_id).category_names],
      [
        [String(userId('sato')), String(userId('tanaka'))],
        [cats[1].name, cats[0].name],
      ]
    );

    const copyOf = async (projectKey: string, issues: Row[]) => {
      const imported = await app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: { ...bundle, project: { ...bundle.project, project_key: projectKey }, issues },
      });
      assert.equal(imported.status, 201, JSON.stringify(imported.data));
      return (keyId: number) => {
        const copy = sqlite
          .prepare('SELECT id, assignee_id, category_id FROM issues WHERE issue_key = ?')
          .get(`${projectKey}-${keyId}`) as {
          id: number;
          assignee_id: number | null;
          category_id: number | null;
        };
        const assignees = sqlite.prepare('SELECT user_id FROM issue_assignees WHERE issue_id = ? ORDER BY user_id').all(copy.id) as {
          user_id: number;
        }[];
        const categories = sqlite
          .prepare(
            'SELECT c.name FROM issue_categories ic JOIN categories c ON c.id = ic.category_id WHERE ic.issue_id = ? ORDER BY c.name'
          )
          .all(copy.id) as { name: string }[];
        const primary = sqlite.prepare('SELECT name FROM categories WHERE id = ?').get(copy.category_id) as { name: string };
        return {
          assignee: copy.assignee_id,
          assignees: assignees.map((a) => a.user_id),
          category: primary.name,
          categories: categories.map((c) => c.name),
        };
      };
    };

    const copy = await copyOf('COPY', bundle.issues);
    assert.deepEqual(copy(older.key_id), {
      assignee: userId('sato'),
      assignees: [userId('sato')],
      category: cats[0].name,
      categories: [cats[0].name],
    });
    assert.deepEqual(copy(mixed.key_id), {
      assignee: userId('sato'),
      assignees: [userId('sato'), userId('tanaka')].sort((a, b) => a - b),
      category: cats[1].name,
      categories: [cats[0].name, cats[1].name].sort(),
    });

    // A bundle written before the export put the primary into the lists, with both lists empty.
    const earlier = await copyOf(
      'EARLY',
      bundle.issues.map((i) => (i.key_id === older.key_id ? { ...i, assignee_refs: [], category_names: [] } : i))
    );
    assert.deepEqual(earlier(older.key_id), {
      assignee: userId('sato'),
      assignees: [userId('sato')],
      category: cats[0].name,
      categories: [cats[0].name],
    });
  });

  it('matches ref-less comments by unique display name only for an administrator, and ignores author name when author_ref is set', async () => {
    const { app, sqlite, as, userId } = await workspace();
    // Duplicate display name must never match unambiguously.
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES ('dup1', 'dup1@example.com', '同名 ユーザー', '', 'member', 'active', '#4655C4'), ('dup2', 'dup2@example.com', '同名 ユーザー', '', 'member', 'active', '#4655C4')"
      )
      .run();
    const satoName = (sqlite.prepare("SELECT name FROM users WHERE user_id = 'sato'").get() as { name: string }).name;
    const payload = bundle(1, {
      project: { project_key: 'NAMEFALLBACK', name: '名前照合の確認' },
      users: [],
      issues: [
        {
          key_id: 1,
          summary: 'コメント著者確認',
          description: '',
          issue_type_name: 'タスク',
          status_name: '未対応',
          priority_id: 3,
          comments: [
            { content: '一意の名前', author_ref: null, author: satoName, created_at: '2026-01-03 00:00:01' },
            { content: '同名ユーザー', author_ref: null, author: '同名 ユーザー', created_at: '2026-01-03 00:00:02' },
            // When author_ref is set but unlinked, author name must not be used as fallback.
            { content: 'refあり未紐付け', author_ref: 'unknown-ref', author: satoName, created_at: '2026-01-03 00:00:03' },
          ],
        },
      ],
    });

    const asAdmin = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: payload });
    assert.equal(asAdmin.status, 201, JSON.stringify(asAdmin.data));
    const adminComments = sqlite
      .prepare(
        `SELECT c.content, c.created_by FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.project_id = ? ORDER BY c.id`
      )
      .all(asAdmin.data.project.id) as { content: string; created_by: number }[];
    assert.deepEqual(
      adminComments.map((r) => [r.content, r.created_by]),
      [
        ['一意の名前', userId('sato')],
        ['同名ユーザー', userId('admin')],
        ['refあり未紐付け', userId('admin')],
      ]
    );

    const asMember = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('tanaka'),
      body: { ...payload, project: { project_key: 'NAMEFALLBACK2', name: '一般メンバー確認' } },
    });
    assert.equal(asMember.status, 201, JSON.stringify(asMember.data));
    const memberComments = sqlite
      .prepare(
        `SELECT c.content, c.created_by FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.project_id = ? ORDER BY c.id`
      )
      .all(asMember.data.project.id) as { content: string; created_by: number }[];
    assert.deepEqual(
      memberComments.map((r) => r.created_by),
      [userId('tanaka'), userId('tanaka'), userId('tanaka')]
    );
  });

  it('preserves insertion order of issues, assignees, checklists, items and comments without explicit sort drift', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const satoId = userId('sato');
    const tanakaId = userId('tanaka');
    const suzukiId = userId('suzuki');
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: {
        format: 'tasklog-export-v1',
        project: { project_key: 'ORD', name: '順序確認' },
        issueTypes: [{ name: 'タスク' }],
        statuses: [{ name: '未対応', is_closed: 0 }],
        categories: [],
        users: [
          { ref: 'u1', name: '佐藤', email: 'sato@tasklog.example', role: 'member' },
          { ref: 'u2', name: '田中', email: 'tanaka@tasklog.example', role: 'member' },
          { ref: 'u3', name: '鈴木', email: 'suzuki@tasklog.example', role: 'member' },
        ],
        user_links: { u1: satoId, u2: tanakaId, u3: suzukiId },
        issues: [
          {
            key_id: 1,
            summary: '1番目',
            issue_type_name: 'タスク',
            status_name: '未対応',
            assignee_ref: 'u3',
            assignee_refs: ['u3', 'u1', 'u2'],
            checklists: [
              {
                title: '前半',
                items: [
                  { content: 'A1', checked: 0, assignee_ref: null, start_date: '', due_date: '' },
                  { content: 'A2', checked: 1, assignee_ref: null, start_date: '', due_date: '' },
                ],
              },
              {
                title: '後半',
                items: [{ content: 'B1', checked: 0, assignee_ref: null, start_date: '', due_date: '' }],
              },
            ],
            comments: [
              { content: 'c1', author_ref: 'u1', created_at: '2026-01-01 00:00:01' },
              { content: 'c2', author_ref: 'u2', created_at: '2026-01-01 00:00:02' },
              { content: 'c3', author_ref: 'u3', created_at: '2026-01-01 00:00:03' },
            ],
          },
          {
            key_id: 2,
            summary: '2番目',
            issue_type_name: 'タスク',
            status_name: '未対応',
            comments: [],
          },
        ],
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const pid = res.data.project.id as number;
    const issues = sqlite.prepare('SELECT id, key_id FROM issues WHERE project_id = ? ORDER BY id').all(pid) as {
      id: number;
      key_id: number;
    }[];
    assert.deepEqual(
      issues.map((i) => i.key_id),
      [1, 2]
    );
    const assignees = sqlite.prepare('SELECT user_id FROM issue_assignees WHERE issue_id = ? ORDER BY rowid').all(issues[0].id) as {
      user_id: number;
    }[];
    assert.deepEqual(
      assignees.map((a) => a.user_id),
      [suzukiId, satoId, tanakaId]
    );
    const checklists = sqlite.prepare('SELECT id, title FROM issue_checklists WHERE issue_id = ? ORDER BY id').all(issues[0].id) as {
      id: number;
      title: string;
    }[];
    assert.deepEqual(
      checklists.map((c) => c.title),
      ['前半', '後半']
    );
    const items = sqlite.prepare('SELECT content FROM issue_checklist_items WHERE checklist_id = ? ORDER BY id').all(checklists[0].id) as {
      content: string;
    }[];
    assert.deepEqual(
      items.map((it) => it.content),
      ['A1', 'A2']
    );
    const comments = sqlite.prepare('SELECT content FROM issue_comments WHERE issue_id = ? ORDER BY id').all(issues[0].id) as {
      content: string;
    }[];
    assert.deepEqual(
      comments.map((c) => c.content),
      ['c1', 'c2', 'c3']
    );
  });

  it('refuses the broken lists the import always failed on, before inviting anyone or making a project', async () => {
    const { app, sqlite, as } = await workspace();
    const count = (table: string) => (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const before = { projects: count('projects'), users: count('users') };
    for (const overrides of [
      { statuses: [{}] },
      { issueTypes: [{ name: 'タスク' }, 'バグ'] },
      { statuses: [{ name: null }] },
      { categories: {} },
      { categories: [{ name: '画面' }, null] },
      { milestones: 'v1' },
      { milestones: [{ name: 'v1', description: { text: '最初' } }] },
    ]) {
      const res = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bundle(1, overrides) });
      assert.deepEqual([res.status, res.data.error?.code], [400, 'IMPORT_FAILED'], JSON.stringify(overrides));
    }
    const second = { ...bundle(1, { categories: {} }), project: { project_key: 'PIN2', name: '二つ目' } };
    for (const projects of [[bundle(1), second], [null], [bundle(1), null]]) {
      const many = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: { projects } });
      assert.deepEqual([many.status, many.data.error?.code], [400, 'IMPORT_FAILED'], JSON.stringify(many.data));
    }
    assert.deepEqual({ projects: count('projects'), users: count('users') }, before);

    // What the import has always taken stays taken: a list that is not one, no list, entries without a name, and names
    // and texts that are numbers, stored as binding them stores them.
    for (const overrides of [
      { statuses: {}, issueTypes: 'タスク' },
      { categories: null, milestones: 0 },
      { categories: ['画面', { name: '' }, { color: '#FFFFFF' }] },
      { statuses: [{ name: 2 }], categories: [{ name: 1.5 }], milestones: [{ name: 3, description: 4 }] },
    ]) {
      const res = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: bundle(1, overrides) });
      assert.equal(res.status, 201, JSON.stringify([overrides, res.data]));
    }
    const pid = (sqlite.prepare('SELECT MAX(id) AS id FROM projects').get() as { id: number }).id;
    const names = (table: string, column = 'name') =>
      sqlite
        .prepare(`SELECT ${column} AS v FROM ${table} WHERE project_id = ? ORDER BY id`)
        .all(pid)
        .map((r) => (r as Row).v);
    assert.deepEqual(
      [names('statuses'), names('categories'), names('milestones'), names('milestones', 'description')],
      [['2.0'], ['1.5'], ['3.0'], ['4.0']]
    );
  });

  it('stores a created time given as a number as binding it stores it, for issues and comments', async () => {
    const { app, sqlite, as } = await workspace();
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: bundle(0, { issues: [{ key_id: 1, summary: '数の日時', created_at: 20260102, comments: [{ content: 'c', created_at: 5 }] }] }),
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const row = sqlite
      .prepare(
        'SELECT i.created_at AS issue, c.created_at AS comment FROM issues i JOIN issue_comments c ON c.issue_id = i.id WHERE i.project_id = ?'
      )
      .get(res.data.project.id);
    assert.deepEqual({ ...(row as Row) }, { issue: '20260102.0', comment: '5.0' });
  });

  it('stores a lone surrogate as binding the string stores it, in a short comment and in one too long for a chunk', async () => {
    const { app, sqlite, as } = await workspace();
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: bundle(0, {
        issues: [{ key_id: 1, summary: '半端', comments: [{ content: '\uD800短い' }, { content: `\uD800${'a'.repeat(1_100_000)}` }] }],
      }),
    });
    assert.equal(res.status, 201, JSON.stringify(res.data).slice(0, 300));
    const bound = (sqlite.prepare('SELECT hex(CAST(? AS BLOB)) AS h').get('\uD800') as { h: string }).h;
    const heads = sqlite
      .prepare(
        'SELECT hex(substr(CAST(c.content AS BLOB), 1, 3)) AS h FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE i.project_id = ? ORDER BY c.id'
      )
      .all(res.data.project.id)
      .map((r) => (r as Row).h);
    assert.deepEqual(heads, [bound, bound]);
  });

  it('keeps the comments, parent and relation of issues whose key ids are past 2^53, by binding the key ids as main did', async () => {
    const { app, sqlite, as } = await workspace();
    const [first, second] = [1000000000000000100, 1000000000000000300];
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: bundle(0, {
        project: { project_key: 'BIG', name: '大きい課題番号' },
        issues: [
          { key_id: first, summary: '親', created_at: 20260102, comments: [{ content: '短い' }] },
          { key_id: second, summary: '子', parent_issue_key: `BIG-${first}`, comments: [{ content: 'a'.repeat(900_001) }] },
        ],
        relations: [{ issue_key: `BIG-${first}`, related_issue_key: `BIG-${second}` }],
      }),
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const rows = sqlite
      .prepare(
        `SELECT CAST(i.key_id AS TEXT) AS k, (SELECT COUNT(*) FROM issue_comments c WHERE c.issue_id = i.id) AS comments,
           (SELECT CAST(p.key_id AS TEXT) FROM issues p WHERE p.id = i.parent_issue_id) AS parent,
           (SELECT COUNT(*) FROM issue_relations r WHERE r.issue_id = i.id) AS relations
         FROM issues i WHERE i.project_id = ? ORDER BY i.id`
      )
      .all(res.data.project.id)
      .map((r) => ({ ...(r as Row) }));
    assert.deepEqual(rows, [
      { k: '1000000000000000128', comments: 1, parent: null, relations: 1 },
      { k: '1000000000000000256', comments: 1, parent: '1000000000000000128', relations: 0 },
    ]);
  });

  it('gives one asked-for key the keys the Jooto CLI looks for a cut-off send under, in the same order', async () => {
    const { app, as } = await workspace();
    for (const asked of ['PIN', 'ABCDEFGHIJKLMNOPQRSTUVWXY', 'low-er case_1', 'Q']) {
      const given: string[] = [];
      for (let n = 0; n < 4; n++) {
        const res = await app.request('/api/migration/json/import', {
          method: 'POST',
          headers: as('admin'),
          body: { format: 'tasklog-export-v1', project: { project_key: asked, name: 'キー' } },
        });
        assert.equal(res.status, 201, JSON.stringify(res.data));
        given.push(res.data.project.project_key);
      }
      assert.deepEqual(given, serverKeys(asked, 4), asked);
    }
  });

  it('refuses categories whose refs repeat or that an issue names by a ref no category has, and links by ref or by name otherwise', async () => {
    const { app, sqlite, as } = await workspace();
    const projects = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n;
    const before = projects();
    const send = (categories: Row[], issue: Row) =>
      app.request('/api/migration/json/import', {
        method: 'POST',
        headers: as('admin'),
        body: bundle(0, { categories, issues: [{ key_id: 1, summary: '分類', ...issue }] }),
      });
    const repeated = await send(
      [
        { name: '画面', ref: 'c1' },
        { name: 'API', ref: 'c1' },
      ],
      { category_name: '画面', category_refs: ['c1'] }
    );
    assert.deepEqual([repeated.status, repeated.data.error?.code], [400, 'IMPORT_FAILED']);
    const unknown = await send([{ name: '画面', ref: 'c1' }], { category_name: '画面', category_refs: ['c9'] });
    assert.deepEqual([unknown.status, unknown.data.error?.code], [400, 'IMPORT_FAILED']);
    assert.equal(projects(), before);

    const linked = (pid: number) =>
      sqlite
        .prepare(
          `SELECT c.name, c.id = i.category_id AS primary_one FROM issues i JOIN issue_categories ic ON ic.issue_id = i.id
           JOIN categories c ON c.id = ic.category_id WHERE i.project_id = ? ORDER BY c.id`
        )
        .all(pid)
        .map((r) => ({ ...(r as Row) }));
    const byRef = await send(
      [
        { name: '画面', ref: 'c1' },
        { name: 'API', ref: 'c2' },
      ],
      { category_name: '画面', category_refs: ['c2'] }
    );
    assert.equal(byRef.status, 201, JSON.stringify(byRef.data));
    assert.deepEqual(linked(byRef.data.project.id), [{ name: 'API', primary_one: 1 }]);
    const byName = await send([{ name: '画面' }, { name: 'API' }], { category_name: 'API' });
    assert.equal(byName.status, 201, JSON.stringify(byName.data));
    assert.deepEqual(linked(byName.data.project.id), [{ name: 'API', primary_one: 1 }]);
  });

  it('gives an issue without a type or status the first type and status named by an integer, as before', async () => {
    const { app, sqlite, as } = await workspace();
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: bundle(1, {
        issueTypes: [{ name: 'A' }, { name: '2' }],
        statuses: [{ name: 'B' }, { name: '1' }],
        issues: [{ key_id: 1, summary: '種別も状態も無い' }],
      }),
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const row = sqlite
      .prepare(
        `SELECT it.name AS type, st.name AS status FROM issues i JOIN issue_types it ON it.id = i.issue_type_id
         JOIN statuses st ON st.id = i.status_id WHERE i.project_id = ?`
      )
      .get(res.data.project.id);
    assert.deepEqual({ ...(row as Row) }, { type: '2', status: '1' });
  });

  it('imports a value whose escaped JSON is over the limit of one bound value, keeping the order of issues and comments', async () => {
    const { app, sqlite, as } = await workspace();
    const quotes = '"'.repeat(1_100_000);
    const res = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: bundle(0, {
        issues: [
          { key_id: 1, summary: '前', comments: [{ content: '前のコメント' }] },
          {
            key_id: 2,
            summary: '長い説明',
            description: quotes,
            checklists: [{ title: '長い項目', items: [{ content: quotes, checked: true }] }],
            comments: [
              { content: '短い' },
              { content: quotes, change_log: [{ field: 'summary', label: '件名', old: 'a', new: 'b' }] },
              { content: '後' },
            ],
          },
          { key_id: 3, summary: '後', comments: [{ content: '後のコメント' }] },
        ],
      }),
    });
    assert.equal(res.status, 201, JSON.stringify(res.data).slice(0, 300));
    assert.deepEqual(res.data.counts, { issues: 3, comments: 5, wikis: 1 });
    const pid = res.data.project.id as number;
    const issues = sqlite.prepare('SELECT key_id, summary, length(description) AS n FROM issues WHERE project_id = ? ORDER BY id').all(pid);
    assert.deepEqual(
      issues.map((r) => ({ ...(r as Row) })),
      [
        { key_id: 1, summary: '前', n: 0 },
        { key_id: 2, summary: '長い説明', n: 1_100_000 },
        { key_id: 3, summary: '後', n: 0 },
      ]
    );
    const comments = sqlite
      .prepare(
        `SELECT i.key_id AS k, length(c.content) AS n, c.change_log_json AS log FROM issue_comments c JOIN issues i ON i.id = c.issue_id
         WHERE i.project_id = ? ORDER BY c.id`
      )
      .all(pid);
    assert.deepEqual(
      comments.map((r) => [(r as Row).k, (r as Row).n, (r as Row).log]),
      [
        [1, 6, '[]'],
        [2, 2, '[]'],
        [2, 1_100_000, '[{"field":"summary","label":"件名","old":"a","new":"b"}]'],
        [2, 1, '[]'],
        [3, 6, '[]'],
      ]
    );
    const item = sqlite
      .prepare(
        `SELECT length(it.content) AS n, it.checked FROM issue_checklist_items it JOIN issue_checklists cl ON cl.id = it.checklist_id
         JOIN issues i ON i.id = cl.issue_id WHERE i.project_id = ?`
      )
      .get(pid);
    assert.deepEqual({ ...(item as Row) }, { n: 1_100_000, checked: 1 });
  });

  it('keeps categories of the same name apart through an export and an import, and old bundles link by name', async () => {
    const { app, sqlite, as } = await workspace();
    const task = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number };
    const add = (color: string) =>
      Number(sqlite.prepare("INSERT INTO categories (project_id, name, color) VALUES (?, '同名', ?)").run(task.id, color).lastInsertRowid);
    const [red, blue] = [add('#E5484D'), add('#3E63DD')];
    const issue = sqlite.prepare('SELECT id, key_id FROM issues WHERE project_id = ? ORDER BY key_id LIMIT 1').get(task.id) as Row;
    sqlite.prepare('UPDATE issues SET category_id = ? WHERE id = ?').run(blue, issue.id as number);
    sqlite.prepare('DELETE FROM issue_categories WHERE issue_id = ?').run(issue.id as number);
    for (const id of [red, blue])
      sqlite.prepare('INSERT INTO issue_categories (issue_id, category_id) VALUES (?, ?)').run(issue.id as number, id);

    const exported = (await app.request('/api/projects/TASK/export/json', { headers: as('admin') })).data as Row & { issues: Row[] };
    const first = exported.issues.find((i) => i.key_id === issue.key_id)!;
    assert.deepEqual(first.category_names, ['同名', '同名']);
    assert.deepEqual(first.category_refs, [String(blue), String(red)]);

    const categoriesOf = (projectKey: string) =>
      sqlite
        .prepare(
          `SELECT c.color, c.id = i.category_id AS primary_one FROM issues i JOIN issue_categories ic ON ic.issue_id = i.id
           JOIN categories c ON c.id = ic.category_id WHERE i.issue_key = ? ORDER BY c.color`
        )
        .all(`${projectKey}-${String(issue.key_id)}`)
        .map((r) => ({ ...(r as Row) }));
    const copy = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { ...exported, project: { ...(exported.project as Row), project_key: 'SAME' } },
    });
    assert.equal(copy.status, 201, JSON.stringify(copy.data));
    assert.deepEqual(categoriesOf('SAME'), [
      { color: '#3E63DD', primary_one: 1 },
      { color: '#E5484D', primary_one: 0 },
    ]);

    // Without refs, as main exported them, the issue links by name: both names lead to the last category of that name.
    const old = {
      ...exported,
      project: { ...(exported.project as Row), project_key: 'OLDNAME' },
      categories: (exported.categories as Row[]).map(({ name }) => ({ name })),
      issues: exported.issues.map(({ category_refs: _refs, category_names: _names, ...rest }) => rest),
    };
    const byName = await app.request('/api/migration/json/import', { method: 'POST', headers: as('admin'), body: old });
    assert.equal(byName.status, 201, JSON.stringify(byName.data));
    assert.deepEqual(categoriesOf('OLDNAME'), [{ color: '', primary_one: 1 }]);
  });

  it('leaves out of the export the people taken off the project, so an import does not make them members again', async () => {
    const { app, sqlite, as, userId } = await workspace();
    const run = (sql: string, ...params: (string | number)[]) => sqlite.prepare(sql).run(...params);
    const task = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number };
    const person = (handle: string) =>
      Number(
        run(
          "INSERT INTO users (user_id, email, name, password_hash, role, status, avatar_color) VALUES (?, ?, ?, '', 'member', 'active', '#4655C4')",
          handle,
          `${handle}@example.com`,
          handle
        ).lastInsertRowid
      );
    const [gone, staying] = [person('gone'), person('staying')];
    for (const id of [gone, staying]) run("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')", task.id, id);
    const issue = sqlite
      .prepare('SELECT id, key_id, assignee_id FROM issues WHERE project_id = ? ORDER BY key_id LIMIT 1')
      .get(task.id) as Row;
    const issueId = issue.id as number;
    run('UPDATE issues SET assignee_id = ? WHERE id = ?', userId('sato'), issueId);
    run('DELETE FROM issue_assignees WHERE issue_id = ?', issueId);
    for (const id of [userId('sato'), gone, staying])
      run("INSERT INTO issue_assignees (issue_id, user_id, role) VALUES (?, ?, 'assignee')", issueId, id);
    for (const id of [gone, staying]) run('INSERT INTO issue_watchers (issue_id, user_id) VALUES (?, ?)', issueId, id);
    const listId = Number(run("INSERT INTO issue_checklists (issue_id, title, position) VALUES (?, '準備', 0)", issueId).lastInsertRowid);
    run("INSERT INTO issue_checklist_items (checklist_id, content, assignee_id, position) VALUES (?, '外れた人', ?, 0)", listId, gone);
    run("INSERT INTO issue_checklist_items (checklist_id, content, assignee_id, position) VALUES (?, '残る人', ?, 1)", listId, staying);
    run('DELETE FROM project_members WHERE project_id = ? AND user_id = ?', task.id, gone);

    const exported = (await app.request('/api/projects/TASK/export/json', { headers: as('admin') })).data as Row & {
      users: Row[];
      issues: Row[];
    };
    assert.equal(
      exported.users.some((u) => u.ref === String(gone)),
      false
    );
    const first = exported.issues.find((i) => i.key_id === issue.key_id)! as Row & { checklists: { items: Row[] }[] };
    assert.deepEqual(first.assignee_refs, [String(userId('sato')), String(staying)]);
    assert.deepEqual(first.watcher_refs, [String(staying)]);
    assert.deepEqual(
      first.checklists[0].items.map((it) => it.assignee_ref),
      [null, String(staying)]
    );

    const copy = await app.request('/api/migration/json/import', {
      method: 'POST',
      headers: as('admin'),
      body: { ...exported, project: { ...(exported.project as Row), project_key: 'RESTORE' } },
    });
    assert.equal(copy.status, 201, JSON.stringify(copy.data));
    const members = sqlite.prepare('SELECT user_id FROM project_members WHERE project_id = ?').all(copy.data.project.id);
    const memberIds = members.map((m) => (m as { user_id: number }).user_id);
    assert.equal(memberIds.includes(gone), false);
    assert.equal(memberIds.includes(staying), true);
  });

  it('computes UTF-8 byte lengths identically to TextEncoder across ASCII, CJK, surrogate pairs, and lone surrogates', () => {
    const encoder = new TextEncoder();
    const samples = ['', 'ascii 123', '日本語のテスト', 'café naïve', 'emoji \u{1F680}\u{1F44D}', 'lone \uD800 high \uDC00 low \uD800'];
    for (const sample of samples) {
      assert.equal(utf8Length(sample), encoder.encode(sample).byteLength, JSON.stringify(sample));
    }
  });
});
