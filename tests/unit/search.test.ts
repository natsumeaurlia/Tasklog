import { beforeAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as filterRoute from '../../routes/api/filters/[id].ts';
import * as filtersRoute from '../../routes/api/filters/index.ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as categoriesRoute from '../../routes/api/projects/[key]/categories/index.ts';
import * as uploadRoute from '../../routes/api/projects/[key]/files/upload.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as membersRoute from '../../routes/api/projects/[key]/members/index.ts';
import * as milestonesRoute from '../../routes/api/projects/[key]/milestones/index.ts';
import * as statusRoute from '../../routes/api/projects/[key]/statuses/[id].ts';
import * as statusesRoute from '../../routes/api/projects/[key]/statuses/index.ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as keywordSearchRoute from '../../routes/api/search.ts';
import * as issueSearchRoute from '../../routes/api/search/issues.ts';
import * as statusChoicesRoute from '../../routes/api/search/statuses.ts';
import * as usersRoute from '../../routes/api/users/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp, type RouteApp, type RouteResponse } from '../helpers/route-app.ts';

const PASSWORD = ['search', '123'].join('-');

let app: RouteApp;
let sqlite: ReturnType<typeof createMemoryDb>['sqlite'];
const keyOf: Record<string, string> = {};
const ids: Record<string, number> = {};

async function call(key: string, path: string, options: { method?: string; body?: unknown } = {}): Promise<RouteResponse> {
  return app.request(path, { ...options, headers: { 'X-API-Key': key } });
}

async function created(key: string, path: string, body: unknown): Promise<RouteResponse> {
  const res = await call(key, path, { method: 'POST', body });
  assert.equal(res.status, 201, `POST ${path}: ${JSON.stringify(res.data)}`);
  return res;
}

/** The keys of every issue `query` finds as `who`, in key order. */
async function keys(query: string, who = 'admin'): Promise<string[]> {
  const res = await call(keyOf[who], `/api/search/issues?${query}${query ? '&' : ''}count=100&sort=key&order=asc`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data.issues.map((i: { issue_key: string }) => i.issue_key);
}

/** The keys of every issue sorted by `sort`, as the admin sees them. */
async function sorted(sort: string, order: string): Promise<string[]> {
  const res = await call(keyOf.admin, `/api/search/issues?count=100&sort=${sort}&order=${order}`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data.issues.map((i: { issue_key: string }) => i.issue_key);
}

function csvRows(text: string): string[][] {
  assert.ok(text.startsWith('﻿'));
  return text
    .slice(1)
    .split('\r\n')
    .map((line) => line.split(','));
}

/**
 * Two projects of issues through the API. ALPHA has the admin, suzuki and tanaka; BETA has the admin and tanaka.
 * The clock sets `created_at` and `updated_at`, so those are moved afterwards to dates the tests can name.
 */
async function createWorkspace(): Promise<void> {
  const db = createMemoryDb();
  sqlite = db.sqlite;
  const storage = { put: async () => null };
  app = createRouteApp({ DB: db.DB, STORAGE: storage } as unknown as Env, {
    '/api/auth/register': registerRoute,
    '/api/users': usersRoute,
    '/api/projects': projectsRoute,
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/members': membersRoute,
    '/api/projects/:key/statuses': statusesRoute,
    '/api/projects/:key/statuses/:id': statusRoute,
    '/api/projects/:key/categories': categoriesRoute,
    '/api/projects/:key/milestones': milestonesRoute,
    '/api/projects/:key/issues': issuesRoute,
    '/api/projects/:key/files/upload': uploadRoute,
    '/api/issues/:key': issueRoute,
    '/api/issues/:key/comments': commentsRoute,
    '/api/filters': filtersRoute,
    '/api/filters/:id': filterRoute,
    '/api/search': keywordSearchRoute,
    '/api/search/issues': issueSearchRoute,
    '/api/search/statuses': statusChoicesRoute,
  });

  const admin = await app.request('/api/auth/register', {
    method: 'POST',
    body: { email: 'admin@search.test', name: '管理者', password: PASSWORD, user_id: 'admin' },
  });
  assert.equal(admin.status, 201);
  ids.admin = admin.data.user.id;
  keyOf.admin = issueApiKey(sqlite, ids.admin);
  for (const [userId, name] of [
    ['suzuki', '鈴木'],
    ['tanaka', '田中'],
  ]) {
    const user = await created(keyOf.admin, '/api/users', { email: `${userId}@search.test`, name, password: PASSWORD, user_id: userId });
    ids[userId] = user.data.user.id;
    keyOf[userId] = issueApiKey(sqlite, ids[userId]);
  }

  for (const [project_key, name, members] of [
    ['ALPHA', 'アルファ', ['suzuki', 'tanaka']],
    ['BETA', 'ベータ', ['tanaka']],
    ['GAMMA', 'ガンマ', []],
  ] as const) {
    const project = await created(keyOf.admin, '/api/projects', { name, project_key });
    ids[project_key] = project.data.project.id;
    for (const member of members) await created(keyOf.admin, `/api/projects/${project_key}/members`, { user_id: ids[member] });
  }
  const meta = await call(keyOf.admin, '/api/projects/ALPHA');
  const statusId = (name: string) => meta.data.statuses.find((s: { name: string }) => s.name === name).id;
  ids.bug = meta.data.issueTypes.find((t: { name: string }) => t.name === 'バグ').id;
  ids.category = (await created(keyOf.admin, '/api/projects/ALPHA/categories', { name: 'サーバー' })).data.category.id;
  ids.milestone = (await created(keyOf.admin, '/api/projects/ALPHA/milestones', { name: 'v1' })).data.milestone.id;
  const onHold = (await created(keyOf.admin, '/api/projects/ALPHA/statuses', { name: '保留', is_closed: false })).data.status.id;
  const review = (await created(keyOf.admin, '/api/projects/ALPHA/statuses', { name: 'レビュー待ち', is_closed: false })).data.status.id;
  await created(keyOf.admin, '/api/projects/BETA/statuses', { name: '外部確認', is_closed: false });
  const betaMeta = await call(keyOf.admin, '/api/projects/BETA');
  const betaStatusId = (name: string) => betaMeta.data.statuses.find((s: { name: string }) => s.name === name).id;

  const issue = async (who: string, projectKey: string, body: Record<string, unknown>) =>
    (await created(keyOf[who], `/api/projects/${projectKey}/issues`, body)).data.issue;
  const a1 = await issue('admin', 'ALPHA', {
    summary: 'ログイン画面の修正',
    issue_type_id: ids.bug,
    priority_id: 2,
    assignee_id: ids.suzuki,
    start_date: '2026-11-01',
    due_date: '2026-11-30',
    estimated_hours: 3,
  });
  const a2 = await issue('tanaka', 'ALPHA', {
    summary: 'API設計',
    status_id: statusId('処理中'),
    category_id: ids.category,
    milestone_id: ids.milestone,
    estimated_hours: 8,
  });
  ids.a2 = a2.id;
  await issue('admin', 'ALPHA', {
    summary: 'API設計の子課題',
    parent_issue_id: a2.id,
    status_id: statusId('完了'),
    priority_id: 4,
    assignee_id: ids.tanaka,
    start_date: '2026-11-10',
    estimated_hours: 1.5,
  });
  await issue('admin', 'ALPHA', { summary: 'レビュー中の課題', status_id: review, assignee_id: ids.admin, due_date: '2026-12-10' });
  await issue('admin', 'ALPHA', { summary: '保留にした課題', status_id: onHold });
  await issue('tanaka', 'BETA', {
    summary: 'ベータの課題',
    description: 'デプロイ手順を書く',
    status_id: betaStatusId('処理済み'),
    priority_id: 2,
    assignee_id: ids.tanaka,
    start_date: '2026-12-01',
    due_date: '2026-12-24',
    estimated_hours: 5,
  });
  await issue('admin', 'BETA', { summary: 'ベータの完了課題', status_id: betaStatusId('完了') });
  await issue('admin', 'GAMMA', { summary: 'アーカイブ済みプロジェクトの課題' });

  await call(keyOf.admin, '/api/issues/ALPHA-2', { method: 'PATCH', body: { resolution_id: 0 } });
  await call(keyOf.admin, '/api/issues/BETA-2', { method: 'PATCH', body: { resolution_id: 3 } });
  await call(keyOf.admin, '/api/issues/ALPHA-2/comments', { method: 'POST', body: { content: 'キャッシュ戦略を決めました' } });
  await created(keyOf.admin, '/api/projects/ALPHA/files/upload', { filename: 'spec.txt', content_base64: btoa('spec'), issue_id: a1.id });
  assert.equal((await call(keyOf.admin, `/api/projects/ALPHA/statuses/${onHold}`, { method: 'DELETE' })).status, 200);
  assert.equal((await call(keyOf.admin, '/api/projects/GAMMA', { method: 'PATCH', body: { archived: true } })).status, 200);

  const moveDates = sqlite.prepare('UPDATE issues SET created_at = ?, updated_at = ? WHERE issue_key = ?');
  for (const [key, createdAt, updatedAt] of [
    ['ALPHA-1', '2026-10-01 09:00:00', '2026-10-05 09:00:00'],
    ['ALPHA-2', '2026-10-15 09:00:00', '2026-11-20 09:00:00'],
    ['ALPHA-3', '2026-11-01 23:30:00', '2026-11-01 23:30:00'],
    ['ALPHA-4', '2026-11-10 09:00:00', '2026-12-01 09:00:00'],
    ['ALPHA-5', '2026-12-01 09:00:00', '2026-12-02 09:00:00'],
    ['BETA-1', '2026-10-20 09:00:00', '2026-10-21 09:00:00'],
    ['BETA-2', '2026-11-15 09:00:00', '2026-11-16 09:00:00'],
  ]) {
    moveDates.run(createdAt, updatedAt, key);
  }
}

const ALL = ['ALPHA-1', 'ALPHA-2', 'ALPHA-3', 'ALPHA-4', 'ALPHA-5', 'BETA-1', 'BETA-2'];

describe('cross-project issue search', () => {
  beforeAll(createWorkspace);

  it('finds every issue of the visible, unarchived projects when no condition is given', async () => {
    assert.deepEqual(await keys(''), ALL);
    assert.equal((await call(keyOf.admin, '/api/search/issues')).data.total, 7);
  });

  it('narrows by project, status name, priority, type, category and milestone', async () => {
    assert.deepEqual(await keys(`projectId=${ids.BETA}`), ['BETA-1', 'BETA-2']);
    assert.deepEqual(await keys(`projectId=${ids.ALPHA}&projectId=${ids.BETA}`), ALL);
    assert.deepEqual(await keys(`projectId=${ids.GAMMA}`), []);
    assert.deepEqual(await keys('status=未対応&status=処理中&status=処理済み'), ['ALPHA-1', 'ALPHA-2', 'BETA-1']);
    assert.deepEqual(await keys('status=完了'), ['ALPHA-3', 'BETA-2']);
    assert.deepEqual(await keys('status=レビュー待ち'), ['ALPHA-4']);
    assert.deepEqual(await keys('priorityId=2'), ['ALPHA-1', 'BETA-1']);
    assert.deepEqual(await keys('priorityId=4&priorityId=2'), ['ALPHA-1', 'ALPHA-3', 'BETA-1']);
    assert.deepEqual(await keys(`issueTypeId=${ids.bug}`), ['ALPHA-1']);
    assert.deepEqual(await keys(`categoryId=${ids.category}`), ['ALPHA-2']);
    assert.deepEqual(await keys(`projectId=${ids.ALPHA}&categoryId=none`), ['ALPHA-1', 'ALPHA-3', 'ALPHA-4', 'ALPHA-5']);
    assert.deepEqual(await keys(`milestoneId=${ids.milestone}`), ['ALPHA-2']);
  });

  it('keeps an issue whose status was deleted out of every status choice', async () => {
    const all = await keys('');
    assert.ok(all.includes('ALPHA-5'));
    assert.deepEqual(await keys('status=未対応&status=処理中&status=処理済み&status=完了&status=レビュー待ち'), [
      'ALPHA-1',
      'ALPHA-2',
      'ALPHA-3',
      'ALPHA-4',
      'BETA-1',
      'BETA-2',
    ]);
  });

  it('narrows by assignee including 未設定, by creator and by resolution including 対応済み (id 0)', async () => {
    assert.deepEqual(await keys('assigneeId=none'), ['ALPHA-2', 'ALPHA-5', 'BETA-2']);
    assert.deepEqual(await keys(`assigneeId=${ids.tanaka}`), ['ALPHA-3', 'BETA-1']);
    assert.deepEqual(await keys(`assigneeId=none&assigneeId=${ids.suzuki}`), ['ALPHA-1', 'ALPHA-2', 'ALPHA-5', 'BETA-2']);
    assert.deepEqual(await keys(`createdUserId=${ids.tanaka}`), ['ALPHA-2', 'BETA-1']);
    assert.deepEqual(await keys('resolutionId=0'), ['ALPHA-2']);
    assert.deepEqual(await keys('resolutionId=0&resolutionId=3'), ['ALPHA-2', 'BETA-2']);
    assert.deepEqual(await keys('resolutionId=none'), ['ALPHA-1', 'ALPHA-3', 'ALPHA-4', 'ALPHA-5', 'BETA-1']);
  });

  it('narrows to parent issues, to issues that are not children, and to issues with attachments', async () => {
    assert.deepEqual(await keys('parent=true'), ['ALPHA-2']);
    assert.deepEqual(await keys('notChild=true'), ['ALPHA-1', 'ALPHA-2', 'ALPHA-4', 'ALPHA-5', 'BETA-1', 'BETA-2']);
    assert.deepEqual(await keys('parent=true&notChild=true'), ['ALPHA-2']);
    assert.deepEqual(await keys(`parentIssueId=${ids.a2}`), ['ALPHA-3']);
    assert.deepEqual(await keys('attachment=true'), ['ALPHA-1']);
    assert.deepEqual(await keys('attachment=false'), ALL);
  });

  it('matches the keyword in the key, summary, description and comments, literally', async () => {
    assert.deepEqual(await keys(`keyword=${encodeURIComponent('ログイン')}`), ['ALPHA-1']);
    assert.deepEqual(await keys(`keyword=${encodeURIComponent('デプロイ')}`), ['BETA-1']);
    assert.deepEqual(await keys(`keyword=${encodeURIComponent('キャッシュ戦略')}`), ['ALPHA-2']);
    assert.deepEqual(await keys('keyword=beta-2'), ['BETA-2']);
    assert.deepEqual(await keys(`keyword=${encodeURIComponent('%')}`), []);
  });

  it('narrows by each date range, inclusive of both days, and by unset start and due dates', async () => {
    assert.deepEqual(await keys('createdSince=2026/10/15&createdUntil=2026/11/01'), ['ALPHA-2', 'ALPHA-3', 'BETA-1']);
    assert.deepEqual(await keys('updatedSince=2026-11-20'), ['ALPHA-2', 'ALPHA-4', 'ALPHA-5']);
    assert.deepEqual(await keys('updatedUntil=2026-10-21'), ['ALPHA-1', 'BETA-1']);
    assert.deepEqual(await keys('startDateSince=2026/11/05'), ['ALPHA-3', 'BETA-1']);
    assert.deepEqual(await keys('startDateUntil=2026/11/05'), ['ALPHA-1']);
    assert.deepEqual(await keys('startDateUnset=true'), ['ALPHA-2', 'ALPHA-4', 'ALPHA-5', 'BETA-2']);
    assert.deepEqual(await keys('dueDateSince=2026/12/01&dueDateUntil=2026/12/31'), ['ALPHA-4', 'BETA-1']);
    assert.deepEqual(await keys('dueDateUntil=2026/12/10'), ['ALPHA-1', 'ALPHA-4']);
    assert.deepEqual(await keys('dueDateUnset=true'), ['ALPHA-2', 'ALPHA-3', 'ALPHA-5', 'BETA-2']);
  });

  it('sorts by key, registration date, due date and estimated hours in both directions, empty values last', async () => {
    assert.deepEqual(await sorted('key', 'asc'), ALL);
    assert.deepEqual(await sorted('key', 'desc'), [...ALL].reverse());
    const byCreated = ['ALPHA-1', 'ALPHA-2', 'BETA-1', 'ALPHA-3', 'ALPHA-4', 'BETA-2', 'ALPHA-5'];
    assert.deepEqual(await sorted('created', 'asc'), byCreated);
    assert.deepEqual(await sorted('created', 'desc'), [...byCreated].reverse());
    assert.deepEqual(await sorted('dueDate', 'asc'), ['ALPHA-1', 'ALPHA-4', 'BETA-1', 'ALPHA-2', 'ALPHA-3', 'ALPHA-5', 'BETA-2']);
    assert.deepEqual(await sorted('dueDate', 'desc'), ['BETA-1', 'ALPHA-4', 'ALPHA-1', 'BETA-2', 'ALPHA-5', 'ALPHA-3', 'ALPHA-2']);
    assert.deepEqual(await sorted('estimatedHours', 'asc'), ['ALPHA-3', 'ALPHA-1', 'BETA-1', 'ALPHA-2', 'ALPHA-4', 'ALPHA-5', 'BETA-2']);
    assert.deepEqual(await sorted('estimatedHours', 'desc'), ['ALPHA-2', 'BETA-1', 'ALPHA-1', 'ALPHA-3', 'BETA-2', 'ALPHA-5', 'ALPHA-4']);
    assert.deepEqual(await sorted('priority', 'desc'), ['BETA-1', 'ALPHA-1', 'BETA-2', 'ALPHA-5', 'ALPHA-4', 'ALPHA-2', 'ALPHA-3']);
  });

  it('takes more selected values than D1 allows bound parameters', async () => {
    const everyone = Array.from({ length: 150 }, (_, i) => `assigneeId=${i + 1}`).join('&');
    const states = Array.from({ length: 150 }, (_, i) => `status=${encodeURIComponent(`状態${i}`)}`).join('&');
    const wide = await call(keyOf.admin, `/api/search/issues?${everyone}&${states}&status=${encodeURIComponent('未対応')}`);
    const narrow = await call(keyOf.admin, `/api/search/issues?${everyone}&status=${encodeURIComponent('未対応')}`);
    assert.equal(wide.status, 200);
    assert.ok(wide.data.total > 0);
    assert.equal(wide.data.total, narrow.data.total);
    const projects = Array.from({ length: 150 }, (_, i) => `projectId=${i + 1}`).join('&');
    const choices = await call(keyOf.admin, `/api/search/statuses?${projects}`);
    assert.equal(choices.status, 200);
    assert.ok(choices.data.statuses.some((s: { name: string }) => s.name === '未対応'));
  });

  it('pages the results and reports the total of every page', async () => {
    const page = async (offset: number) => (await call(keyOf.admin, `/api/search/issues?sort=key&order=asc&count=3&offset=${offset}`)).data;
    const [first, second, third] = [await page(0), await page(3), await page(6)];
    assert.deepEqual(
      [first, second, third].map((p) => [p.total, p.offset, p.count, p.issues.map((i: { issue_key: string }) => i.issue_key)]),
      [
        [7, 0, 3, ['ALPHA-1', 'ALPHA-2', 'ALPHA-3']],
        [7, 3, 3, ['ALPHA-4', 'ALPHA-5', 'BETA-1']],
        [7, 6, 3, ['BETA-2']],
      ]
    );
    const defaults = await call(keyOf.admin, '/api/search/issues');
    assert.deepEqual([defaults.data.count, defaults.data.offset], [20, 0]);
    assert.equal(defaults.data.issues[0].issue_key, 'ALPHA-5');
  });

  it('describes each hit with what the result table shows', async () => {
    const res = await call(keyOf.admin, `/api/search/issues?keyword=${encodeURIComponent('API設計')}&sort=key&order=asc`);
    const [parent, child] = res.data.issues;
    assert.deepEqual(
      {
        project_name: parent.project_name,
        status_name: parent.status_name,
        category_name: parent.category_name,
        milestone_name: parent.milestone_name,
        created_user_name: parent.created_user_name,
        resolution_id: parent.resolution_id,
        child_count: parent.child_count,
        child_closed_count: parent.child_closed_count,
      },
      {
        project_name: 'アルファ',
        status_name: '処理中',
        category_name: 'サーバー',
        milestone_name: 'v1',
        created_user_name: '田中',
        resolution_id: 0,
        child_count: 1,
        child_closed_count: 1,
      }
    );
    assert.equal(child.parent_issue_key, 'ALPHA-2');
    assert.equal((await keys('attachment=true')).length, 1);
    const withFile = await call(keyOf.admin, '/api/search/issues?attachment=true');
    assert.equal(withFile.data.issues[0].attachment_count, 1);
  });

  it('never shows a member the issues or states of a project they do not belong to', async () => {
    assert.deepEqual(await keys('', 'suzuki'), ['ALPHA-1', 'ALPHA-2', 'ALPHA-3', 'ALPHA-4', 'ALPHA-5']);
    const other = await call(keyOf.suzuki, `/api/search/issues?projectId=${ids.BETA}`);
    assert.deepEqual([other.status, other.data.total, other.data.issues], [200, 0, []]);
    assert.deepEqual(await keys(`keyword=${encodeURIComponent('ベータ')}`, 'suzuki'), []);
    const csv = await call(keyOf.suzuki, '/api/search/issues?format=csv');
    assert.deepEqual(
      csvRows(csv.data)
        .slice(1)
        .map((row) => row[0])
        .sort(),
      ['ALPHA-1', 'ALPHA-2', 'ALPHA-3', 'ALPHA-4', 'ALPHA-5']
    );
    const states = await call(keyOf.suzuki, '/api/search/statuses');
    assert.deepEqual(
      states.data.statuses.map((s: { name: string }) => s.name),
      ['未対応', '処理中', '処理済み', '完了', 'レビュー待ち']
    );
    const words = await call(keyOf.suzuki, `/api/search?q=${encodeURIComponent('ベータ')}`);
    assert.deepEqual(words.data, { wikis: [], projects: [] });
  });

  it('offers the status names of the chosen projects, closed when any project closes with it', async () => {
    const all = await call(keyOf.admin, '/api/search/statuses');
    assert.deepEqual(all.data.statuses, [
      { name: '未対応', is_closed: 0 },
      { name: '処理中', is_closed: 0 },
      { name: '処理済み', is_closed: 0 },
      { name: '完了', is_closed: 1 },
      { name: '外部確認', is_closed: 0 },
      { name: 'レビュー待ち', is_closed: 0 },
    ]);
    const beta = await call(keyOf.admin, `/api/search/statuses?projectId=${ids.BETA}`);
    assert.deepEqual(
      beta.data.statuses.map((s: { name: string }) => s.name),
      ['未対応', '処理中', '処理済み', '完了', '外部確認']
    );
  });

  it('exports every match as CSV regardless of the page, with comments on request', async () => {
    const csv = await call(
      keyOf.admin,
      '/api/search/issues?status=未対応&status=処理中&status=処理済み&sort=key&order=asc&count=2&offset=2&format=csv'
    );
    assert.equal(csv.status, 200);
    assert.equal(csv.headers.get('Content-Type'), 'text/csv; charset=utf-8');
    const rows = csvRows(csv.data);
    assert.deepEqual(rows[0].slice(0, 4), ['キー', 'プロジェクト名', '種別', '件名']);
    assert.deepEqual(
      rows.slice(1).map((row) => row.slice(0, 4)),
      [
        ['ALPHA-1', 'アルファ', 'バグ', 'ログイン画面の修正'],
        ['ALPHA-2', 'アルファ', 'タスク', 'API設計'],
        ['BETA-1', 'ベータ', 'タスク', 'ベータの課題'],
      ]
    );
    assert.equal(rows[0].includes('コメント1'), false);

    const withComments = await call(keyOf.admin, '/api/search/issues?keyword=API&sort=key&order=asc&format=csv&comments=true');
    const text: string = withComments.data;
    const header = text.slice(1).split('\r\n')[0].split(',');
    assert.deepEqual(header.slice(-3), ['コメント1', '開始時刻', '期限時刻']);
    assert.ok(text.includes('管理者\nキャッシュ戦略を決めました'));
  });

  it('rejects malformed conditions with 400 and anonymous callers with 401', async () => {
    for (const query of [
      'count=0',
      'count=101',
      'offset=-1',
      'sort=bogus',
      'order=up',
      'assigneeId=abc',
      'projectId=none',
      'attachment=yes',
      'createdSince=2026/13/01',
      'dueDateUnset=true&dueDateSince=2026/12/01',
    ]) {
      const res = await call(keyOf.admin, `/api/search/issues?${query}`);
      assert.deepEqual([query, res.status, res.data.error.code], [query, 400, 'INVALID_PARAMETER']);
    }
    assert.equal((await app.request('/api/search/issues')).status, 401);
    assert.equal((await app.request('/api/search/statuses')).status, 401);
  });

  it('saves a cross-project search as a filter whose query reopens with repeated conditions', async () => {
    const query = 'status=未対応&status=処理中&assigneeId=none&sort=updated&order=desc';
    const pairs = [...new URLSearchParams(query)];
    const saved = await created(keyOf.admin, '/api/filters', { name: '未割り当て', project_id: null, query: pairs });
    const list = await call(keyOf.admin, '/api/filters');
    const filter = list.data.filters.find((f: { id: number }) => f.id === saved.data.id);
    assert.equal(filter.project_key, null);
    assert.equal(new URLSearchParams(filter.query).toString(), new URLSearchParams(query).toString());
  });
});
