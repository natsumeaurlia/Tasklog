import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as relationsRoute from '../../routes/api/issues/[key]/relations/index.ts';
import * as commentRoute from '../../routes/api/issues/[key]/comments/[id].ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as customFieldsRoute from '../../routes/api/projects/[key]/custom-fields/index.ts';
import * as batchRoute from '../../routes/api/projects/[key]/issues/batch.ts';
import * as bulkRoute from '../../routes/api/projects/[key]/issues/bulk.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as filtersRoute from '../../routes/api/filters/index.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const bucket = createMemoryBucket();
  const app = createRouteApp({ DB, STORAGE: bucket, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/custom-fields': customFieldsRoute,
    '/api/projects/:key/issues': issuesRoute,
    '/api/projects/:key/issues/bulk': bulkRoute,
    '/api/projects/:key/issues/batch': batchRoute,
    '/api/issues/:key': issueRoute,
    '/api/issues/:key/comments': commentsRoute,
    '/api/issues/:key/comments/:id': commentRoute,
    '/api/issues/:key/relations': relationsRoute,
    '/api/filters': filtersRoute,
  });
  const as = (handle: string) => {
    return { 'X-API-Key': seededApiKey(sqlite, handle) };
  };
  return { app, sqlite, as, bucket, queries: () => (DB as unknown as { _queries(): number })._queries() };
}

describe('custom fields', () => {
  it('are filled in on create, validated against their type and options, required, and logged when changed', async () => {
    const { app, as } = await workspace();
    const admin = as('admin');
    const env = await app.request('/api/projects/TASK/custom-fields', {
      method: 'POST',
      headers: admin,
      body: { name: '環境', field_type: 'select', options: '本番\n検証\n', required: 'on' },
    });
    assert.equal(env.status, 201);
    assert.deepEqual(env.data.customField.options, ['本番', '検証']);
    const points = await app.request('/api/projects/TASK/custom-fields', {
      method: 'POST',
      headers: admin,
      body: { name: '見積ポイント', field_type: 'number' },
    });
    const envId = String(env.data.customField.id);
    const pointsId = String(points.data.customField.id);

    const meta = await app.request('/api/projects/TASK', { headers: admin });
    assert.deepEqual(
      meta.data.customFields.map((f: { name: string; required: number; display_order: number }) => [f.name, f.required, f.display_order]),
      [
        ['環境', 1, 1],
        ['見積ポイント', 0, 2],
      ]
    );

    const missing = await app.request('/api/projects/TASK/issues', { method: 'POST', headers: admin, body: { summary: '属性なし' } });
    assert.equal(missing.status, 400);
    assert.equal(missing.data.error.message, '「環境」は必須です');

    const notANumber = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '数値ちがい', custom_fields: { [envId]: '本番', [pointsId]: 'たくさん' } },
    });
    assert.equal(notANumber.status, 400);
    assert.equal(notANumber.data.error.message, '「見積ポイント」には数値を入力してください');

    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '属性つき課題', custom_fields: { [envId]: '本番', [pointsId]: '3' } },
    });
    assert.equal(created.status, 201);
    const key = created.data.issue.issue_key;
    const detail = await app.request(`/api/issues/${key}`, { headers: admin });
    assert.deepEqual(detail.data.issue.custom_fields, { [envId]: '本番', [pointsId]: 3 });

    const badOption = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: admin,
      body: { custom_fields: { [envId]: '開発' } },
    });
    assert.equal(badOption.status, 400);
    assert.equal(badOption.data.error.message, '「環境」の選択肢にない値です: 開発');

    const cleared = await app.request(`/api/issues/${key}`, { method: 'PATCH', headers: admin, body: { custom_fields: { [envId]: '' } } });
    assert.equal(cleared.status, 400);
    assert.equal(cleared.data.error.message, '「環境」は必須です');

    const changed = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: admin,
      body: { custom_fields: { [envId]: '検証' } },
    });
    assert.equal(changed.status, 200);
    assert.deepEqual(changed.data.changeLog, [{ field: 'custom_fields_json', label: '環境', old: '本番', new: '検証' }]);
    const after = await app.request(`/api/issues/${key}`, { headers: admin });
    assert.deepEqual(after.data.issue.custom_fields, { [envId]: '検証', [pointsId]: 3 });

    const unchanged = await app.request(`/api/issues/${key}`, {
      method: 'PATCH',
      headers: admin,
      body: { custom_fields: { [envId]: '検証' } },
    });
    assert.equal(unchanged.data.commentId, null);

    const batch = await app.request('/api/projects/TASK/issues/batch', {
      method: 'POST',
      headers: admin,
      body: { issues: [{ summary: 'a' }] },
    });
    assert.equal(batch.status, 400);
  });

  it('rejects a select field without options and an unknown field type', async () => {
    const { app, as } = await workspace();
    const noOptions = await app.request('/api/projects/TASK/custom-fields', {
      method: 'POST',
      headers: as('admin'),
      body: { name: '環境', field_type: 'select', options: '' },
    });
    assert.equal(noOptions.status, 400);
    const unknownType = await app.request('/api/projects/TASK/custom-fields', {
      method: 'POST',
      headers: as('admin'),
      body: { name: '色', field_type: 'color' },
    });
    assert.equal(unknownType.status, 400);
  });
});

describe('bulk edit and batch create', () => {
  it('limits bulk deletion to the project, queues files and sends one webhook per removed issue', async () => {
    const { app, sqlite, as, bucket } = await workspace();
    const targets = sqlite.prepare("SELECT id, project_id, issue_key FROM issues WHERE issue_key IN ('TASK-1','TASK-2','WEB-1')").all();
    assert.equal(targets.length, 3);
    for (const row of targets) {
      const key = String(row.issue_key);
      sqlite.prepare("INSERT INTO attachments(project_id,issue_id,filename,r2_key) VALUES(?,?,'file',?)").run(row.project_id, row.id, key);
      await bucket.put(key, 'sample');
      const index = sqlite
        .prepare(
          "INSERT OR REPLACE INTO search_index_meta(entity_type,entity_id,project_id,title,updated_at) VALUES('issue',?,?,?,'2026-01-01') RETURNING id"
        )
        .get(row.id, row.project_id, key)!;
      sqlite.prepare("INSERT OR REPLACE INTO search_index_fts(rowid,title_tokens,body_tokens) VALUES(?,?,'')").run(index.id, key);
    }
    sqlite.exec(`INSERT INTO project_webhooks(project_id,name,url,payload_format,events_json)
      SELECT id,'test','https://example.test/hook','json','["issue.deleted"]' FROM projects WHERE project_key='TASK'`);
    const original = globalThis.fetch;
    const sent: string[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      assert.ok(typeof init.body === 'string');
      sent.push(JSON.parse(init.body).content.issue_key);
      return new Response('ok');
    }) as unknown as typeof fetch;
    const headers = as('admin');
    const issueIds = [...targets.map((row) => row.id), targets[0].id, 999999];
    const remove = () => app.request('/api/projects/TASK/issues/bulk', { method: 'POST', headers, body: { action: 'delete', issueIds } });
    try {
      assert.deepEqual((await remove()).data, { deleted: 2 });
      assert.deepEqual((await remove()).data, { deleted: 0 });
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(sent.sort(), ['TASK-1', 'TASK-2']);
    assert.deepEqual([...bucket.objects.keys()], ['WEB-1']);
    assert.equal(sqlite.prepare('SELECT count(*) n FROM pending_storage_deletes').get()?.n, 0);
    assert.equal(sqlite.prepare('SELECT count(*) n FROM activities WHERE type=4').get()?.n, 2);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM search_index_meta WHERE title IN ('TASK-1','TASK-2')").get()?.n, 0);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM search_index_fts WHERE title_tokens IN ('TASK-1','TASK-2')").get()?.n, 0);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM search_index_fts WHERE title_tokens='WEB-1'").get()?.n, 1);
    assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  });

  it('rolls back files and history on a failed deletion, and uses bounded calls on retry', async () => {
    const { app, sqlite, as, bucket, queries } = await workspace();
    const headers = as('admin');
    sqlite.exec(`INSERT INTO attachments(project_id,issue_id,filename,r2_key)
        SELECT project_id,id,'test.txt','retry' FROM issues WHERE issue_key='TASK-1';
      CREATE TRIGGER test_fail_bulk BEFORE DELETE ON issues WHEN OLD.issue_key='TASK-2'
        BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END;`);
    await bucket.put('retry', 'original');
    const issueIds = sqlite
      .prepare("SELECT id FROM issues WHERE issue_key LIKE 'TASK-%'")
      .all()
      .map((row) => row.id);
    const remove = () => app.request('/api/projects/TASK/issues/bulk', { method: 'POST', headers, body: { action: 'delete', issueIds } });
    assert.equal((await remove()).status, 500);
    assert.equal(sqlite.prepare('SELECT count(*) n FROM pending_storage_deletes').get()?.n, 0);
    assert.equal(sqlite.prepare('SELECT count(*) n FROM activities WHERE type=4').get()?.n, 0);
    assert.ok(bucket.objects.has('retry'));
    sqlite.exec('DROP TRIGGER test_fail_bulk');
    bucket.delete = async () => {
      throw new Error('synthetic bucket outage');
    };
    const before = queries();
    assert.deepEqual((await remove()).data, { deleted: issueIds.length });
    assert.ok(queries() - before <= 9, 'bulk calls should not grow with the number of issues');
    assert.equal(sqlite.prepare('SELECT r2_key FROM pending_storage_deletes').get()?.r2_key, 'retry');
  });

  it('log each change like a single edit and report how many issues changed', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');
    const issues = sqlite.prepare("SELECT id, issue_key FROM issues WHERE issue_key IN ('TASK-1', 'TASK-2') ORDER BY id").all() as {
      id: number;
      issue_key: string;
    }[];
    const highId = 2;
    const normalId = 3;
    sqlite.prepare('UPDATE issues SET priority_id = ? WHERE id = ?').run(highId, issues[0].id);
    sqlite.prepare('UPDATE issues SET priority_id = ? WHERE id = ?').run(normalId, issues[1].id);

    const noop = await app.request('/api/projects/TASK/issues/bulk', {
      method: 'POST',
      headers: admin,
      body: { issueIds: issues.map((i) => i.id), status_id: '__keep__', priority_id: '__keep__' },
    });
    assert.equal(noop.status, 400);

    const res = await app.request('/api/projects/TASK/issues/bulk', {
      method: 'POST',
      headers: admin,
      body: { issueIds: issues.map((i) => i.id), priority_id: String(highId) },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { updated: 1 });
    const logged = sqlite
      .prepare("SELECT change_log_json FROM issue_comments WHERE issue_id = ? AND change_log_json LIKE '%優先度%'")
      .all(issues[1].id) as { change_log_json: string }[];
    assert.equal(logged.length, 1);
    assert.deepEqual(JSON.parse(logged[0].change_log_json), [{ field: 'priority_id', label: '優先度', old: '中', new: '高' }]);

    const before = (sqlite.prepare('SELECT COUNT(*) AS c FROM activities WHERE type = 1').get() as { c: number }).c;
    const batch = await app.request('/api/projects/TASK/issues/batch', {
      method: 'POST',
      headers: admin,
      body: { issues: [{ summary: '一括1' }, { summary: ' ' }, { summary: '一括2' }] },
    });
    assert.equal(batch.status, 201);
    assert.equal(batch.data.created, 2);
    const after = (sqlite.prepare('SELECT COUNT(*) AS c FROM activities WHERE type = 1').get() as { c: number }).c;
    assert.equal(after - before, 2);

    const deleted = await app.request('/api/projects/TASK/issues/bulk', {
      method: 'POST',
      headers: admin,
      body: { action: 'delete', issueIds: [issues[0].id, 999999] },
    });
    assert.deepEqual(deleted.data, { deleted: 1 });
    const deleteActivity = sqlite.prepare('SELECT content_json FROM activities WHERE type = 4').get() as { content_json: string };
    assert.equal(JSON.parse(deleteActivity.content_json).issue_key, 'TASK-1');
  });

  it('drops non-string summaries while preserving the string "0" in batch create', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');

    const rejected = await app.request('/api/projects/TASK/issues/batch', {
      method: 'POST',
      headers: admin,
      body: { issues: [null, { summary: 0 }, { summary: false }, { summary: {} }] },
    });
    assert.equal(rejected.status, 400);

    const saved = await app.request('/api/projects/TASK/issues/batch', {
      method: 'POST',
      headers: admin,
      body: { issues: [{ summary: 0 }, { summary: '0' }, { summary: false }] },
    });
    assert.equal(saved.status, 201);
    assert.equal(saved.data.created, 1);
    const created = sqlite.prepare('SELECT summary FROM issues WHERE issue_key = ?').get(saved.data.issueKeys[0]) as { summary: string };
    assert.equal(created.summary, '0');
  });

  it('rejects non-string text fields on issue PATCH instead of storing [object Object] or logging a spurious change', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');
    const before = sqlite.prepare("SELECT id, summary FROM issues WHERE issue_key = 'TASK-1'").get() as { id: number; summary: string };
    const commentsBefore = (sqlite.prepare('SELECT COUNT(*) AS c FROM issue_comments WHERE issue_id = ?').get(before.id) as { c: number })
      .c;

    for (const bad of [{ summary: [before.summary] }, { summary: { bad: 1 } }, { description: { bad: 1 } }, { category_id: 'abc' }]) {
      const res = await app.request('/api/issues/TASK-1', { method: 'PATCH', headers: admin, body: bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }

    const after = sqlite.prepare("SELECT summary FROM issues WHERE issue_key = 'TASK-1'").get() as { summary: string };
    const commentsAfter = (sqlite.prepare('SELECT COUNT(*) AS c FROM issue_comments WHERE issue_id = ?').get(before.id) as { c: number }).c;
    assert.equal(after.summary, before.summary);
    assert.equal(commentsAfter, commentsBefore);
  });
});

describe('comments and related issues', () => {
  it('let only the author or a project admin edit or delete a comment', async () => {
    const { app, as } = await workspace();
    const posted = await app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: as('sato'),
      body: { content: '佐藤のコメント' },
    });
    const id = posted.data.commentId;

    const byOther = await app.request(`/api/issues/TASK-1/comments/${id}`, { method: 'DELETE', headers: as('suzuki') });
    assert.equal(byOther.status, 403);
    const editByOther = await app.request(`/api/issues/TASK-1/comments/${id}`, {
      method: 'PATCH',
      headers: as('suzuki'),
      body: { content: 'x' },
    });
    assert.equal(editByOther.status, 403);

    const edited = await app.request(`/api/issues/TASK-1/comments/${id}`, {
      method: 'PATCH',
      headers: as('sato'),
      body: { content: '直しました' },
    });
    assert.equal(edited.status, 200);
    const detail = await app.request('/api/issues/TASK-1', { headers: as('sato') });
    assert.equal(detail.data.comments.find((c: { id: number }) => c.id === id).content, '直しました');

    const byAdmin = await app.request(`/api/issues/TASK-1/comments/${id}`, { method: 'DELETE', headers: as('admin') });
    assert.equal(byAdmin.status, 200);
    const gone = await app.request(`/api/issues/TASK-1/comments/${id}`, { method: 'DELETE', headers: as('admin') });
    assert.equal(gone.status, 404);
  });

  it('do not relate an issue of a project the user cannot see', async () => {
    const { app, as } = await workspace();
    const hidden = await app.request('/api/issues/TASK-1/relations', {
      method: 'POST',
      headers: as('suzuki'),
      body: { related_issue_key: 'WEB-1' },
    });
    assert.equal(hidden.status, 400);
    assert.equal(hidden.data.related, undefined);
    const visible = await app.request('/api/issues/TASK-1/relations', {
      method: 'POST',
      headers: as('admin'),
      body: { related_issue_key: 'WEB-1' },
    });
    assert.equal(visible.status, 201);
    assert.equal(visible.data.related.issue_key, 'WEB-1');
  });
});

describe('parent and child issues', () => {
  it('follow the project switch and only take another issue of the same project as parent', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');
    const parent = sqlite.prepare("SELECT id FROM issues WHERE issue_key = 'TASK-1'").get() as { id: number };
    const webIssue = sqlite.prepare("SELECT id FROM issues WHERE issue_key = 'WEB-1'").get() as { id: number };

    const crossProject = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '子', parent_issue_id: webIssue.id },
    });
    assert.equal(crossProject.status, 400);
    const child = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '子', parent_issue_id: parent.id },
    });
    assert.equal(child.status, 201);
    const loop = await app.request('/api/issues/TASK-1', {
      method: 'PATCH',
      headers: admin,
      body: { parent_issue_id: child.data.issue.id },
    });
    assert.equal(loop.status, 400);

    await app.request('/api/projects/TASK', { method: 'PATCH', headers: admin, body: { subtasking_enabled: false } });
    const off = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '子', parent_issue_id: parent.id },
    });
    assert.equal(off.status, 400);
    assert.equal(off.data.error.message, 'このプロジェクトでは親子課題を使用しない設定になっています');
    const detach = await app.request(`/api/issues/${child.data.issue.issue_key}`, {
      method: 'PATCH',
      headers: admin,
      body: { parent_issue_id: '' },
    });
    assert.equal(detach.status, 200);
    assert.equal(detach.data.issue.parent_issue_id, null);
  });
});

describe('the issue list', () => {
  it('lists in key order for a sort name it does not know, even one that every object has', async () => {
    const { app, as } = await workspace();
    const list = async (sort: string) => {
      const res = await app.request(`/api/projects/TASK/issues?sort=${sort}`, { headers: as('admin') });
      return [res.status, res.data.issues?.map((i: { issue_key: string }) => i.issue_key)];
    };
    const byKey = await list('key');
    assert.equal(byKey[0], 200);
    for (const sort of ['nosuch', 'constructor', '__proto__', 'toString']) assert.deepEqual(await list(sort), byKey, sort);
  });
});

describe('issue list export and saved filters', () => {
  it('exports every matching issue to CSV with the custom fields', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');
    const field = await app.request('/api/projects/TASK/custom-fields', {
      method: 'POST',
      headers: admin,
      body: { name: '顧客', field_type: 'text' },
    });
    const before = (sqlite.prepare('SELECT COUNT(*) AS c FROM issues WHERE project_id = 1').get() as { c: number }).c;
    for (let batch = 0; batch < 2; batch++) {
      const issues = Array.from({ length: 60 }, (_, n) => ({ summary: `CSV ${batch}-${n}` }));
      await app.request('/api/projects/TASK/issues/batch', { method: 'POST', headers: admin, body: { issues } });
    }
    const withValue = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '顧客つき', custom_fields: { [field.data.customField.id]: 'ACME' } },
    });
    const csv = await app.request('/api/projects/TASK/issues?format=csv', { headers: admin });
    const lines = String(csv.data).trim().split('\r\n');
    assert.equal(lines.length, 1 + before + 121);
    assert.ok(lines[0].endsWith(',顧客,開始時刻,期限時刻'));
    assert.ok(lines.find((l) => l.startsWith(`${withValue.data.issue.issue_key},`))!.endsWith(',ACME,,'));
  });

  it('are saved only for a project the user belongs to', async () => {
    const { app, sqlite, as } = await workspace();
    const web = sqlite.prepare("SELECT id FROM projects WHERE project_key = 'WEB'").get() as { id: number };
    const hidden = await app.request('/api/filters', {
      method: 'POST',
      headers: as('suzuki'),
      body: { name: 'x', project_id: web.id, query: {} },
    });
    assert.equal(hidden.status, 404);
    const own = await app.request('/api/filters', {
      method: 'POST',
      headers: as('sato'),
      body: { name: 'x', project_id: web.id, query: { statusId: '' } },
    });
    assert.equal(own.status, 201);
  });

  it('are refused for a project that does not exist, even to an admin', async () => {
    const { app, sqlite, as } = await workspace();
    const count = () => (sqlite.prepare('SELECT COUNT(*) AS c FROM saved_filters').get() as { c: number }).c;
    const before = count();
    for (const project_id of [9999, 1.5, 'abc']) {
      const missing = await app.request('/api/filters', {
        method: 'POST',
        headers: as('admin'),
        body: { name: 'x', project_id, query: {} },
      });
      assert.equal(missing.status, 404, String(project_id));
    }
    assert.equal(count(), before);
  });
});
