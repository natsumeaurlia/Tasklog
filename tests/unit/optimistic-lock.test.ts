import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as docRoute from '../../routes/api/projects/[key]/documents/[id].ts';
import * as docsRoute from '../../routes/api/projects/[key]/documents/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as wikiRoute from '../../routes/api/projects/[key]/wikis/[...wiki].ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/projects/:key/issues': issuesRoute,
    '/api/issues/:key': issueRoute,
    '/api/projects/:key/wikis': wikisRoute,
    '/api/projects/:key/wikis/:wiki{.+}': wikiRoute,
    '/api/projects/:key/documents': docsRoute,
    '/api/projects/:key/documents/:id': docRoute,
  });
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  return { app, sqlite, as };
}

describe('optimistic locking on issues', () => {
  it('allows matching expected_updated_at, rejects stale updates with 409 CONFLICT and latest payload, and preserves backward compatibility when omitted', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');
    const sato = as('sato');

    const created = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '初期件名', description: '初期本文' },
    });
    assert.equal(created.status, 201);
    const issueKey = created.data.issue.issue_key;
    const initialUpdatedAt: string = created.data.issue.updated_at;

    // Matching expected_updated_at succeeds and advances updated_at even within the same second.
    const firstUpdate = await app.request(`/api/issues/${issueKey}`, {
      method: 'PATCH',
      headers: sato,
      body: {
        summary: '佐藤の更新件名',
        description: '佐藤が更新した本文',
        expected_updated_at: initialUpdatedAt,
      },
    });
    assert.equal(firstUpdate.status, 200);
    const secondUpdatedAt: string = firstUpdate.data.issue.updated_at;
    assert.notEqual(secondUpdatedAt, initialUpdatedAt);

    const commentsBeforeConflict = (
      sqlite.prepare('SELECT COUNT(*) AS c FROM issue_comments WHERE issue_id = ?').get(created.data.issue.id) as { c: number }
    ).c;

    // Someone else holds the ball now; it lives in issue_ball_holders, so the
    // conflict snapshot has to fetch it explicitly.
    const satoUser = sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number };
    sqlite
      .prepare('INSERT OR REPLACE INTO issue_ball_holders (issue_id, user_id) VALUES (?, ?)')
      .run(created.data.issue.id, satoUser.id);

    // Stale expected_updated_at is rejected with 409 CONFLICT and the latest issue payload.
    const staleUpdate = await app.request(`/api/issues/${issueKey}`, {
      method: 'PATCH',
      headers: admin,
      body: {
        summary: '管理者の古い編集',
        description: '古い編集内容',
        expected_updated_at: initialUpdatedAt,
      },
    });
    assert.equal(staleUpdate.status, 409);
    assert.equal(staleUpdate.data.code, 'CONFLICT');
    assert.equal(staleUpdate.data.error, '他のメンバーによって更新されています。最新の内容を確認してください。');
    assert.equal(staleUpdate.data.current.summary, '佐藤の更新件名');
    assert.equal(staleUpdate.data.current.description, '佐藤が更新した本文');
    assert.equal(staleUpdate.data.current.updated_at, secondUpdatedAt);
    assert.equal(staleUpdate.data.current.updated_by_name, '佐藤 美咲');
    // The conflict dialog's ball-holder row reads these; a missing value would
    // be shown as "unset" even though Sato currently holds the ball.
    assert.equal(staleUpdate.data.current.ball_holder_id, satoUser.id);
    assert.equal(staleUpdate.data.current.ball_holder_name, '佐藤 美咲');

    // Even a no-op payload with stale expected_updated_at returns 409 CONFLICT.
    const staleNoop = await app.request(`/api/issues/${issueKey}`, {
      method: 'PATCH',
      headers: admin,
      body: {
        summary: '佐藤の更新件名',
        expected_updated_at: initialUpdatedAt,
      },
    });
    assert.equal(staleNoop.status, 409);
    assert.equal(staleNoop.data.code, 'CONFLICT');

    // No comment or change was written by the rejected request.
    const commentsAfterConflict = (
      sqlite.prepare('SELECT COUNT(*) AS c FROM issue_comments WHERE issue_id = ?').get(created.data.issue.id) as { c: number }
    ).c;
    assert.equal(commentsAfterConflict, commentsBeforeConflict);

    // Retrying with current.updated_at (overwrite resolution) succeeds.
    const overwrite = await app.request(`/api/issues/${issueKey}`, {
      method: 'PATCH',
      headers: admin,
      body: {
        summary: '管理者の上書き件名',
        expected_updated_at: staleUpdate.data.current.updated_at,
      },
    });
    assert.equal(overwrite.status, 200);
    assert.equal(overwrite.data.issue.summary, '管理者の上書き件名');

    // Omitting expected_updated_at stays backward compatible (CLI / MCP / existing callers).
    const omitted = await app.request(`/api/issues/${issueKey}`, {
      method: 'PATCH',
      headers: sato,
      body: { summary: 'ロック指定なしの更新' },
    });
    assert.equal(omitted.status, 200);
    assert.equal(omitted.data.issue.summary, 'ロック指定なしの更新');
  });
});

describe('optimistic locking on wikis', () => {
  it('checks expected_version and expected_updated_at, returns 409 CONFLICT without adding a revision, and keeps omitted requests working', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');
    const sato = as('sato');

    const created = await app.request('/api/projects/TASK/wikis', {
      method: 'POST',
      headers: admin,
      body: { name: 'ロック検証ページ', content: 'v1 content', tags: ['設計'] },
    });
    assert.equal(created.status, 201);
    const wikiId = created.data.wiki.id;
    const v1UpdatedAt: string = created.data.wiki.updated_at;
    assert.equal(created.data.wiki.version, 1);

    // Matching expected_version + expected_updated_at succeeds.
    const v2 = await app.request(`/api/projects/TASK/wikis/${wikiId}`, {
      method: 'PATCH',
      headers: sato,
      body: {
        content: 'v2 content by sato',
        tags: ['設計', 'API'],
        expected_version: 1,
        expected_updated_at: v1UpdatedAt,
      },
    });
    assert.equal(v2.status, 200);
    assert.equal(v2.data.wiki.version, 2);
    const v2UpdatedAt: string = v2.data.wiki.updated_at;
    assert.notEqual(v2UpdatedAt, v1UpdatedAt);

    const revCountBefore = (sqlite.prepare('SELECT COUNT(*) AS c FROM wiki_revisions WHERE wiki_id = ?').get(wikiId) as { c: number }).c;

    // Stale expected_version triggers 409 CONFLICT with latest wiki row.
    const staleVersion = await app.request(`/api/projects/TASK/wikis/${wikiId}`, {
      method: 'PATCH',
      headers: admin,
      body: { content: 'stale admin edit', expected_version: 1 },
    });
    assert.equal(staleVersion.status, 409);
    assert.equal(staleVersion.data.code, 'CONFLICT');
    assert.equal(staleVersion.data.current.version, 2);
    assert.equal(staleVersion.data.current.content, 'v2 content by sato');
    assert.deepEqual(staleVersion.data.current.tags, ['設計', 'API']);
    assert.equal(staleVersion.data.current.updated_by_name, '佐藤 美咲');

    // Stale expected_updated_at alone also triggers 409 CONFLICT.
    const staleTime = await app.request(`/api/projects/TASK/wikis/${wikiId}`, {
      method: 'PATCH',
      headers: admin,
      body: { content: 'stale time edit', expected_updated_at: v1UpdatedAt },
    });
    assert.equal(staleTime.status, 409);
    assert.equal(staleTime.data.code, 'CONFLICT');
    assert.equal(staleTime.data.current.updated_at, v2UpdatedAt);

    // Neither rejected request created a phantom wiki_revisions row.
    const revCountAfter = (sqlite.prepare('SELECT COUNT(*) AS c FROM wiki_revisions WHERE wiki_id = ?').get(wikiId) as { c: number }).c;
    assert.equal(revCountAfter, revCountBefore);

    // Duplicate wiki name still returns 409 without CONFLICT code.
    const dup = await app.request(`/api/projects/TASK/wikis/${wikiId}`, {
      method: 'PATCH',
      headers: admin,
      body: { name: 'Home', expected_version: 2 },
    });
    assert.equal(dup.status, 409);
    assert.notEqual(dup.data.code, 'CONFLICT');

    // Omitting expected_version and expected_updated_at stays backward compatible.
    const omitted = await app.request(`/api/projects/TASK/wikis/${wikiId}`, {
      method: 'PATCH',
      headers: admin,
      body: { content: 'v3 omitted lock' },
    });
    assert.equal(omitted.status, 200);
    assert.equal(omitted.data.wiki.version, 3);
  });
});

describe('optimistic locking on documents', () => {
  it('checks expected_updated_at, returns 409 CONFLICT with latest document row, and stays backward compatible when omitted', async () => {
    const { app, as } = await workspace();
    const admin = as('admin');
    const sato = as('sato');

    const created = await app.request('/api/projects/TASK/documents', {
      method: 'POST',
      headers: admin,
      body: { title: '設計仕様書', content: '# 初版' },
    });
    assert.equal(created.status, 201);
    const docId = created.data.document.id;
    const initialUpdatedAt: string = created.data.document.updated_at;

    // Matching expected_updated_at succeeds.
    const updated = await app.request(`/api/projects/TASK/documents/${docId}`, {
      method: 'PATCH',
      headers: sato,
      body: {
        title: '設計仕様書 v2',
        content: '# 第2版',
        expected_updated_at: initialUpdatedAt,
      },
    });
    assert.equal(updated.status, 200);
    const secondUpdatedAt: string = updated.data.document.updated_at;
    assert.notEqual(secondUpdatedAt, initialUpdatedAt);

    // Stale expected_updated_at returns 409 CONFLICT with latest document row.
    const stale = await app.request(`/api/projects/TASK/documents/${docId}`, {
      method: 'PATCH',
      headers: admin,
      body: {
        title: '古いタイトル',
        content: '# 古い下書き',
        expected_updated_at: initialUpdatedAt,
      },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'CONFLICT');
    assert.equal(stale.data.error, '他のメンバーによって更新されています。最新の内容を確認してください。');
    assert.equal(stale.data.current.title, '設計仕様書 v2');
    assert.equal(stale.data.current.content, '# 第2版');
    assert.equal(stale.data.current.updated_at, secondUpdatedAt);
    assert.equal(stale.data.current.updated_by_name, '佐藤 美咲');

    // Overwrite using current.updated_at succeeds.
    const overwrite = await app.request(`/api/projects/TASK/documents/${docId}`, {
      method: 'PATCH',
      headers: admin,
      body: {
        title: '管理者の上書き版',
        content: '# 上書き版',
        expected_updated_at: stale.data.current.updated_at,
      },
    });
    assert.equal(overwrite.status, 200);
    assert.equal(overwrite.data.document.title, '管理者の上書き版');

    // Omitting expected_updated_at stays backward compatible.
    const omitted = await app.request(`/api/projects/TASK/documents/${docId}`, {
      method: 'PATCH',
      headers: sato,
      body: { content: '# ロックなし更新' },
    });
    assert.equal(omitted.status, 200);
    assert.equal(omitted.data.document.content, '# ロックなし更新');
  });
});
