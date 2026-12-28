import { afterAll, beforeAll, describe, it, setDefaultTimeout } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OPERATIONS } from '../../spec/operations.ts';
import { SERVER_HOOK_TIMEOUT_MS, devServer } from '../helpers/server.ts';

const CLI = path.join(import.meta.dirname, '../../cli/tasklog.ts');

const PASSWORD = ['tasklog', '123'].join('');

interface RequestOptions {
  method?: string;
  /** A string is sent as-is; anything else is sent as JSON. */
  body?: unknown;
  headers?: Record<string, string>;
  /** Session cookie to send. Defaults to the admin's; pass null for an anonymous request. */
  cookie?: string | null;
}

interface ApiResponse {
  status: number;
  headers: Headers;
  data: any;
}

let baseUrl = '';
let adminCookie = '';
let adminApiKey = '';
let adminId = 0;

async function req(path: string, options: RequestOptions = {}): Promise<ApiResponse> {
  const headers = { ...options.headers };
  const cookie = options.cookie === undefined ? adminCookie : options.cookie;
  if (cookie) headers.Cookie = cookie;
  let body: string | undefined;
  if (typeof options.body === 'string') {
    body = options.body;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method: options.method ?? 'GET', headers, body, redirect: 'manual' });
  const isJson = (res.headers.get('Content-Type') ?? '').includes('application/json');
  return { status: res.status, headers: res.headers, data: isJson ? await res.json() : await res.text() };
}

function sessionCookie(res: ApiResponse): string {
  const setCookie = res.headers.getSetCookie().find((value) => value.startsWith('tasklog_session='));
  assert.ok(setCookie, 'Expected a tasklog_session cookie');
  return setCookie.split(';')[0];
}

/** Background work such as webhook delivery finishes after the response, so observable effects are polled. */
async function eventually(check: () => void | Promise<void>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await check();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/** Fills the empty database through the public API: an admin, a member and three projects with work in them. */
async function createWorkspace(): Promise<void> {
  const admin = await req('/api/auth/register', {
    method: 'POST',
    cookie: null,
    body: { email: 'admin@tasklog.example', name: '管理者 太郎', password: PASSWORD, user_id: 'admin' },
  });
  assert.equal(admin.status, 201);
  adminCookie = sessionCookie(admin);
  adminId = admin.data.user.id;

  const sato = await req('/api/auth/register', {
    method: 'POST',
    cookie: null,
    body: { email: 'sato@tasklog.example', name: '佐藤 花子', password: PASSWORD, user_id: 'sato' },
  });
  assert.equal(sato.status, 202);
  assert.equal(sato.headers.getSetCookie().length, 0);
  const pending = await req('/api/users?status=pending');
  const satoId = pending.data.users.find((u: { user_id: string }) => u.user_id === 'sato').id;
  const approved = await req(`/api/org/users/${satoId}`, { method: 'PATCH', body: { status: 'active' } });
  assert.equal(approved.status, 200);

  for (const [project_key, name] of [
    ['TASK', 'Tasklog 開発'],
    ['WEB', 'コーポレートサイト'],
    ['MKT', 'マーケティング'],
  ]) {
    const project = await req('/api/projects', { method: 'POST', body: { name, project_key } });
    assert.equal(project.status, 201);
  }

  const issues: [string, Record<string, unknown>][] = [
    [
      'TASK',
      {
        summary: 'D1スキーマ設計',
        description: 'テーブル定義をまとめる',
        assignee_id: adminId,
        start_date: '2026-12-01',
        due_date: '2026-12-08',
      },
    ],
    ['TASK', { summary: '認証APIの実装', assignee_id: adminId, start_date: '2026-12-03', due_date: '2026-12-12' }],
    ['TASK', { summary: 'ガントチャート表示', start_date: '2026-12-05', due_date: '2026-12-20' }],
    ['TASK', { summary: 'ファイル共有の検証' }],
    ['WEB', { summary: 'トップページのデザイン', assignee_id: adminId, start_date: '2026-12-02', due_date: '2026-12-15' }],
    ['WEB', { summary: 'お問い合わせフォーム', start_date: '2026-12-10', due_date: '2026-12-18' }],
  ];
  for (const [projectKey, body] of issues) {
    const issue = await req(`/api/projects/${projectKey}/issues`, { method: 'POST', body });
    assert.equal(issue.status, 201);
  }

  const comment = await req('/api/issues/TASK-1/comments', { method: 'POST', body: { content: 'スキーマ案をWikiにまとめました' } });
  assert.equal(comment.status, 200);
  const wiki = await req('/api/projects/TASK/wikis', {
    method: 'POST',
    body: { name: 'API設計メモ', content: '# 認証\nセッションCookieとAPIキー' },
  });
  assert.equal(wiki.status, 201);
}

// The dev server compiles a route on its first request, which can take longer than the 5 s default.
setDefaultTimeout(30_000);

describe('Tasklog API', () => {
  beforeAll(async () => {
    baseUrl = await devServer();
    await createWorkspace();
  }, SERVER_HOOK_TIMEOUT_MS);

  it('health endpoint responds ok', async () => {
    const r = await req('/api/health', { cookie: null });
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'ok');
  });

  it('auth login succeeds and rejects a wrong password', async () => {
    const rejected = await req('/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'admin@tasklog.example', password: 'wrong-password' },
    });
    assert.equal(rejected.status, 401);

    const r = await req('/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'admin@tasklog.example', password: PASSWORD },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.user.role, 'admin');
    adminCookie = sessionCookie(r);
    const issued = await req('/api/users/me/api-keys', { method: 'POST', body: { memo: 'API test' } });
    assert.equal(issued.status, 201);
    adminApiKey = issued.data.api_key.api_key;
    assert.ok(adminApiKey.startsWith('pk_'));

    const me = await req('/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.data.user.email, 'admin@tasklog.example');
    const anonymous = await req('/api/projects', { cookie: null });
    assert.equal(anonymous.status, 401);
  });

  it('searches audit logs and CSV with a literal term longer than the D1 LIKE limit', async () => {
    const name = 'Audit_%' + '検索'.repeat(9);
    const created = await req('/api/projects/MKT/categories', { method: 'POST', body: { name } });
    assert.equal(created.status, 201);

    const url = `/api/org/audit-logs?q=${encodeURIComponent(name.toLowerCase())}`;
    const logs = await req(url);
    assert.equal(logs.status, 200);
    assert.equal(logs.data.total, 1);
    assert.ok(logs.data.logs[0].target.includes(name));
    const csv = await req(`${url}&format=csv`);
    assert.equal(csv.status, 200);
    assert.ok(csv.data.includes(name));
  });

  it('dashboard returns projects, myIssues, and activities', async () => {
    const r = await req('/api/dashboard');
    assert.equal(r.status, 200);
    assert.ok(r.data.projects.length >= 3);
    assert.ok(r.data.myIssues.length >= 1);
    assert.ok(r.data.activities.length >= 5);
  });

  it('creates a new project with default settings', async () => {
    const r = await req('/api/projects', {
      method: 'POST',
      body: { name: 'テスト新規プロジェクト', project_key: 'TESTP', description: '検証用' },
    });
    assert.equal(r.status, 201);
    assert.equal(r.data.project.project_key, 'TESTP');

    const meta = await req('/api/projects/TESTP');
    assert.equal(meta.status, 200);
    assert.equal(meta.data.issueTypes.length, 4);
    assert.equal(meta.data.statuses.length, 4);
  });

  it('handles full issue lifecycle including subtasks, comments, stars, bulk edit, and CSV', async () => {
    const meta = await req('/api/projects/TESTP');
    const inProgress = meta.data.statuses.find((s: { name: string }) => s.name === '処理中');

    const c1 = await req('/api/projects/TESTP/issues', {
      method: 'POST',
      body: { summary: '親タスク', description: '詳細テキスト @sato', start_date: '2026-12-01', due_date: '2026-12-10' },
    });
    assert.equal(c1.status, 201);
    assert.equal(c1.data.issue.issue_key, 'TESTP-1');

    const c2 = await req('/api/projects/TESTP/issues', {
      method: 'POST',
      body: { summary: '子タスク', parent_issue_id: c1.data.issue.id },
    });
    assert.equal(c2.status, 201);

    const cm = await req('/api/issues/TESTP-1/comments', {
      method: 'POST',
      body: { content: '作業を開始しました', status_id: inProgress.id, actual_hours: 1.5 },
    });
    assert.equal(cm.status, 200);
    assert.ok(cm.data.changeLog.length >= 1);

    const st = await req('/api/stars', { method: 'POST', body: { target_type: 'issue', target_id: c1.data.issue.id } });
    assert.equal(st.data.count, 1);

    const wt = await req('/api/issues/TESTP-1/watch', { method: 'POST' });
    assert.equal(wt.data.watching, true);

    const det = await req('/api/issues/TESTP-1');
    assert.equal(det.data.children.length, 1);
    assert.equal(det.data.comments.length, 1);
    assert.equal(det.data.issue.star_count, 1);

    const bulk = await req('/api/projects/TESTP/issues/bulk', {
      method: 'POST',
      body: { issueIds: [c1.data.issue.id, c2.data.issue.id], priority_id: 2 },
    });
    assert.equal(bulk.data.updated, 2);

    const csv = await req('/api/projects/TESTP/issues?format=csv');
    assert.equal(csv.status, 200);
    assert.ok(csv.data.includes('TESTP-1'));
  });

  it('notifies a project member mentioned in a comment', async () => {
    const users = await req('/api/users');
    const sato = users.data.users.find((u: { user_id: string }) => u.user_id === 'sato');
    const joined = await req('/api/projects/TESTP/members', { method: 'POST', body: { user_id: sato.id } });
    assert.equal(joined.status, 201);

    const cm = await req('/api/issues/TESTP-1/comments', { method: 'POST', body: { content: '@sato 確認をお願いします' } });
    assert.equal(cm.status, 200);

    const login = await req('/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'sato@tasklog.example', password: PASSWORD },
    });
    assert.equal(login.status, 200);
    const satoCookie = sessionCookie(login);
    await eventually(async () => {
      const inbox = await req('/api/notifications', { cookie: satoCookie });
      assert.equal(inbox.status, 200);
      assert.ok(inbox.data.notifications.some((n: { issue_key: string }) => n.issue_key === 'TESTP-1'));
    });
  });

  it('lets a self-registered user sign in only after an admin approves the account', async () => {
    const credentials = { email: 'suzuki@tasklog.example', password: PASSWORD };
    const signup = await req('/api/auth/register', {
      method: 'POST',
      cookie: null,
      body: { ...credentials, name: '鈴木 一郎', user_id: 'suzuki' },
    });
    assert.equal(signup.status, 202);
    assert.equal(signup.data.pending, true);
    assert.equal(signup.headers.getSetCookie().length, 0);

    const refused = await req('/api/auth/login', { method: 'POST', cookie: null, body: credentials });
    assert.equal(refused.status, 403);
    assert.equal(refused.data.error.code, 'PENDING_APPROVAL');
    const active = await req('/api/users');
    assert.equal(
      active.data.users.some((u: { user_id: string }) => u.user_id === 'suzuki'),
      false
    );

    const pending = await req('/api/users?status=pending');
    const suzuki = pending.data.users.find((u: { user_id: string }) => u.user_id === 'suzuki');
    const approved = await req(`/api/org/users/${suzuki.id}`, { method: 'PATCH', body: { status: 'active' } });
    assert.equal(approved.status, 200);
    const login = await req('/api/auth/login', { method: 'POST', cookie: null, body: credentials });
    assert.equal(login.status, 200);
  });

  it('keeps a project to its members and its settings to project admins', async () => {
    const login = await req('/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'sato@tasklog.example', password: PASSWORD },
    });
    const satoCookie = sessionCookie(login);
    const satoId = login.data.user.id;

    assert.equal((await req('/api/projects/WEB', { cookie: satoCookie })).status, 404);
    assert.equal((await req('/api/issues/WEB-1', { cookie: satoCookie })).status, 404);
    assert.equal(
      (await req('/api/projects/WEB/issues', { method: 'POST', cookie: satoCookie, body: { summary: '外部から' } })).status,
      404
    );
    const search = await req(`/api/search/issues?keyword=${encodeURIComponent('トップページ')}`, { cookie: satoCookie });
    assert.deepEqual(search.data.issues, []);

    const added = await req('/api/projects/WEB/members', { method: 'POST', body: { user_id: satoId, role: 'member' } });
    assert.equal(added.status, 201);
    assert.equal((await req('/api/issues/WEB-1', { cookie: satoCookie })).status, 200);
    const project = await req('/api/projects/WEB', { cookie: satoCookie });
    assert.equal(project.data.project.my_role, 'member');
    assert.equal((await req('/api/projects/WEB', { method: 'PATCH', cookie: satoCookie, body: { name: '変更' } })).status, 403);
    assert.equal((await req('/api/projects/WEB', { method: 'DELETE', cookie: satoCookie })).status, 403);
    assert.equal(
      (await req('/api/projects/WEB/members', { method: 'POST', cookie: satoCookie, body: { user_id: satoId, role: 'admin' } })).status,
      403
    );
    assert.equal((await req('/api/teams', { method: 'POST', cookie: satoCookie, body: { name: 'チーム' } })).status, 403);
  });

  it('cross-project gantt returns issues across multiple projects', async () => {
    const r = await req('/api/gantt?projects=TASK,WEB');
    assert.equal(r.status, 200);
    assert.ok(r.data.issues.some((i: { project_key: string }) => i.project_key === 'TASK'));
    assert.ok(r.data.issues.some((i: { project_key: string }) => i.project_key === 'WEB'));
    assert.ok(r.data.issues.every((i: { project_key: string }) => i.project_key !== 'TESTP'));
  });

  it('wiki CRUD and revision history work', async () => {
    const created = await req('/api/projects/TESTP/wikis', {
      method: 'POST',
      body: { name: '設計ドキュメント', content: '# 初期設計', tags: ['設計'] },
    });
    assert.equal(created.status, 201);

    const updated = await req(`/api/projects/TESTP/wikis/${created.data.wiki.id}`, {
      method: 'PATCH',
      body: { content: '# 改訂版設計' },
    });
    assert.equal(updated.data.wiki.version, 2);

    const detail = await req(`/api/projects/TESTP/wikis/${created.data.wiki.id}`);
    assert.equal(detail.data.revisions.length, 2);
  });

  it('R2 file upload, download, and delete work', async () => {
    const up = await req('/api/projects/TESTP/files/upload', {
      method: 'POST',
      body: {
        filename: 'hello.txt',
        content_type: 'text/plain',
        content_base64: Buffer.from('Hello Tasklog R2!').toString('base64'),
        folder: '/',
      },
    });
    assert.equal(up.status, 201);
    const dl = await req(`/api/attachments/${up.data.attachment.id}/download`);
    assert.equal(dl.status, 200);
    assert.equal(dl.data, 'Hello Tasklog R2!');

    const del = await req(`/api/attachments/${up.data.attachment.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    const gone = await req(`/api/attachments/${up.data.attachment.id}/download`);
    assert.equal(gone.status, 404);
  });

  it('GitHub webhook verifies HMAC signature, links issue, and auto-closes', async () => {
    const hookSecret = 'hook-verify-value';
    await req('/api/projects/TESTP/git/repos', {
      method: 'POST',
      body: { owner: 'myorg', repo: 'myrepo', webhook_secret: hookSecret, auto_close_issues: true },
    });

    const payload = JSON.stringify({
      ref: 'refs/heads/main',
      repository: { full_name: 'myorg/myrepo' },
      pusher: { name: 'devuser' },
      commits: [
        {
          id: 'abcdef1234567890',
          message: 'feat: resolve task (fixes TESTP-2)',
          url: '',
          author: { name: 'devuser' },
        },
      ],
    });
    const hookHeaders = { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push' };

    const forged = await req('/api/webhooks/github', {
      method: 'POST',
      cookie: null,
      headers: { ...hookHeaders, 'X-Hub-Signature-256': `sha256=${'0'.repeat(64)}` },
      body: payload,
    });
    assert.equal(forged.status, 401);

    const sig = 'sha256=' + crypto.createHmac('sha256', hookSecret).update(payload).digest('hex');
    const hookRes = await req('/api/webhooks/github', {
      method: 'POST',
      cookie: null,
      headers: { ...hookHeaders, 'X-Hub-Signature-256': sig },
      body: payload,
    });
    assert.equal(hookRes.status, 200);
    assert.equal(hookRes.data.processed, 1);

    const det = await req('/api/issues/TESTP-2');
    assert.equal(det.data.issue.status_name, '完了');
    assert.equal(det.data.githubEvents.length, 1);
  });

  it('JSON export and re-import preserves issues, comments, and wikis', async () => {
    const exp = await req('/api/projects/TASK/export/json');
    assert.equal(exp.status, 200);
    const bundle = typeof exp.data === 'string' ? JSON.parse(exp.data) : exp.data;
    assert.equal(bundle.format, 'tasklog-export-v1');
    assert.equal(bundle.issues.length, 4);
    assert.equal(bundle.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-1').comments.length, 1);
    assert.ok(bundle.wikis.some((w: { name: string }) => w.name === 'API設計メモ'));

    const imp = await req('/api/migration/json/import', {
      method: 'POST',
      cookie: null,
      headers: { 'X-API-Key': adminApiKey },
      body: bundle,
    });
    assert.equal(imp.status, 201);
    assert.equal(imp.data.project.project_key, 'TASK_2');
    assert.deepEqual(imp.data.counts, { issues: 4, comments: 1, wikis: bundle.wikis.length });

    assert.deepEqual(imp.data.users, { linked: 1, invited: 0 });

    const copied = await req('/api/issues/TASK_2-1');
    assert.equal(copied.status, 200);
    assert.equal(copied.data.issue.summary, 'D1スキーマ設計');
    assert.equal(copied.data.issue.assignee_name, '管理者 太郎');
    assert.equal(copied.data.comments.length, 1);
  });

  it('links imported issues and comments to users by email, and adds the rest as invite-pending accounts', async () => {
    const bundle = {
      format: 'tasklog-export-v1',
      project: { project_key: 'IMP', name: 'JSONインポート検証' },
      users: [
        { ref: '101', name: '佐藤 花子', email: 'SATO@tasklog.example', role: 'member' },
        { ref: '102', name: '田中 次郎', email: 'tanaka@example.com', role: 'member' },
        { ref: '103', name: '外部 ゲスト', email: '', role: 'guest' },
      ],
      issues: [
        {
          key_id: 1,
          summary: '移行した課題',
          assignee_ref: '102',
          created_by_ref: '101',
          comments: [
            { content: '佐藤のコメント', author: '佐藤 花子', author_ref: '101', created_at: '2026-01-05 10:00:00' },
            { content: '古い形式のコメント', author: '管理者 太郎', created_at: '2026-01-06 10:00:00' },
          ],
        },
        { key_id: 2, summary: 'メールのない人の課題', assignee_ref: '103', created_by_ref: '103', comments: [] },
      ],
    };
    const imp = await req('/api/migration/json/import', { method: 'POST', body: bundle });
    assert.equal(imp.status, 201);
    assert.deepEqual(imp.data.users, { linked: 2, invited: 1 });

    const issue = await req('/api/issues/IMP-1');
    assert.equal(issue.data.issue.assignee_name, '田中 次郎');
    assert.equal(issue.data.issue.creator_name, '佐藤 花子');
    assert.deepEqual(
      issue.data.comments.map((cm: { user_name: string }) => cm.user_name),
      ['佐藤 花子', '管理者 太郎']
    );
    const unlinked = await req('/api/issues/IMP-2');
    assert.equal(unlinked.data.issue.assignee_name, null);
    assert.equal(unlinked.data.issue.creator_name, '管理者 太郎');

    const satoLogin = await req('/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'sato@tasklog.example', password: PASSWORD },
    });
    assert.equal((await req('/api/issues/IMP-1', { cookie: sessionCookie(satoLogin) })).status, 200);

    const invited = await req('/api/users?status=invited');
    const tanaka = invited.data.users.find((u: { email: string }) => u.email === 'tanaka@example.com');
    assert.equal(tanaka.name, '田中 次郎');
    const active = await req('/api/users');
    assert.equal(
      active.data.users.some((u: { email: string }) => u.email === 'tanaka@example.com'),
      false
    );
    const credentials = { email: 'tanaka@example.com', password: 'tanaka-pass' };
    assert.equal((await req('/api/auth/login', { method: 'POST', cookie: null, body: credentials })).status, 401);
    assert.equal((await req(`/api/org/users/${adminId}/invite`, { method: 'POST' })).status, 409);

    const issued = await req(`/api/org/users/${tanaka.id}/invite`, { method: 'POST' });
    assert.equal(issued.status, 200);
    const token = issued.data.token;
    const greeting = await req(`/api/auth/invite?token=${token}`, { cookie: null });
    assert.deepEqual(greeting.data.invitee, { name: '田中 次郎', email: 'tanaka@example.com' });
    const tooShort = await req('/api/auth/invite', { method: 'POST', cookie: null, body: { token, password: '123' } });
    assert.equal(tooShort.status, 400);
    const accepted = await req('/api/auth/invite', { method: 'POST', cookie: null, body: { token, password: credentials.password } });
    assert.equal(accepted.status, 200);
    assert.equal((await req('/api/issues/IMP-1', { cookie: sessionCookie(accepted) })).status, 200);
    const reused = await req('/api/auth/invite', { method: 'POST', cookie: null, body: { token, password: 'another-pass' } });
    assert.equal(reused.status, 404);
    assert.equal((await req('/api/auth/login', { method: 'POST', cookie: null, body: credentials })).status, 200);
  });

  it('adds one account for a person several projects of a space bundle name', async () => {
    const person = { ref: '501', name: '山本 五郎', email: 'yamamoto@example.com', role: 'member' };
    const project = (project_key: string) => ({
      project: { project_key, name: project_key },
      users: [person],
      issues: [{ key_id: 1, summary: `${project_key}の課題`, assignee_ref: '501', comments: [] }],
    });
    const imp = await req('/api/migration/json/import', {
      method: 'POST',
      body: { format: 'tasklog-space-export-v1', projects: [project('SPA'), project('SPB')] },
    });
    assert.equal(imp.status, 201);
    assert.deepEqual(imp.data.users, { linked: 1, invited: 1 });
    for (const key of ['SPA', 'SPB']) {
      const detail = await req(`/api/projects/${key}`);
      assert.deepEqual(detail.data.members.map((m: { name: string }) => m.name).sort(), ['山本 五郎', '管理者 太郎'].sort());
      assert.equal((await req(`/api/issues/${key}-1`)).data.issue.assignee_name, '山本 五郎');
    }
  });

  it('adds no accounts when a non-admin imports, and still imports bundles without users', async () => {
    const satoLogin = await req('/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'sato@tasklog.example', password: PASSWORD },
    });
    const satoCookie = sessionCookie(satoLogin);
    const bundle = {
      project: { project_key: 'SATO', name: '佐藤の移行' },
      users: [
        { ref: '1', name: '管理者 太郎', email: 'admin@tasklog.example', role: 'member' },
        { ref: '2', name: '新人 三郎', email: 'newcomer@example.com', role: 'member' },
      ],
      issues: [
        { key_id: 1, summary: '管理者の課題', assignee_ref: '1', comments: [] },
        { key_id: 2, summary: '新人の課題', assignee_ref: '2', comments: [] },
      ],
    };
    const imp = await req('/api/migration/json/import', { method: 'POST', cookie: satoCookie, body: bundle });
    assert.equal(imp.status, 201);
    assert.deepEqual(imp.data.users, { linked: 1, invited: 0 });
    assert.equal((await req('/api/issues/SATO-1', { cookie: satoCookie })).data.issue.assignee_name, '管理者 太郎');
    assert.equal((await req('/api/issues/SATO-2', { cookie: satoCookie })).data.issue.assignee_name, null);
    const invited = await req('/api/users?status=invited');
    assert.equal(
      invited.data.users.some((u: { email: string }) => u.email === 'newcomer@example.com'),
      false
    );

    const noUsers = await req('/api/migration/json/import', {
      method: 'POST',
      body: {
        project: { project_key: 'BARE', name: 'ユーザー一覧なし' },
        issues: [{ key_id: 1, summary: 'ユーザー一覧のない課題', comments: [] }],
      },
    });
    assert.equal(noUsers.status, 201);
    assert.deepEqual(noUsers.data.users, { linked: 0, invited: 0 });
    assert.equal((await req('/api/issues/BARE-1')).data.issue.creator_name, '管理者 太郎');
  });

  it('CSV import adds issues from standard CSV columns', async () => {
    const csvData = '件名,詳細,種別,状態,優先度,開始日,期限日\nCSV課題1,詳細1,バグ,処理中,高,2026-12-01,2026-12-05';
    const r = await req('/api/projects/TESTP/import/csv', {
      method: 'POST',
      body: { csv: csvData },
    });
    assert.equal(r.status, 201);
    assert.equal(r.data.imported, 1);
  });

  it('supports per-project themes, documents tree, teams, space usage, watchlist, batch create, relations, and ics calendar', async () => {
    const th = await req('/api/projects/TESTP', { method: 'PATCH', body: { theme: 'charcoal' } });
    assert.equal(th.status, 200);
    assert.equal(th.data.project.theme, 'charcoal');
    const badTheme = await req('/api/projects/TESTP', { method: 'PATCH', body: { theme: 'unknown-theme' } });
    assert.equal(badTheme.status, 400);
    assert.equal(badTheme.data.error.code, 'INVALID_SETTING');

    const doc1 = await req('/api/projects/TESTP/documents', {
      method: 'POST',
      body: { title: 'アーキテクチャ設計', content: '# 概要\nCloudflare Workers構成' },
    });
    assert.equal(doc1.status, 201);
    const doc2 = await req('/api/projects/TESTP/documents', {
      method: 'POST',
      body: { title: 'DBスキーマ', parent_id: doc1.data.document.id, content: '## テーブル一覧' },
    });
    assert.equal(doc2.status, 201);
    const docList = await req('/api/projects/TESTP/documents');
    assert.equal(docList.data.documents.length, 2);

    const batch = await req('/api/projects/TESTP/issues/batch', {
      method: 'POST',
      body: { issues: [{ summary: '一括課題A' }, { summary: '一括課題B' }] },
    });
    assert.equal(batch.status, 201);
    assert.equal(batch.data.created, 2);

    const rel = await req('/api/issues/TESTP-1/relations', {
      method: 'POST',
      body: { related_issue_key: 'TESTP-2' },
    });
    assert.equal(rel.status, 201);
    const det = await req('/api/issues/TESTP-1');
    assert.equal(det.data.relations.length, 1);

    const wl = await req('/api/watchlist');
    assert.equal(wl.status, 200);
    assert.ok(wl.data.items.some((x: { issue_key: string }) => x.issue_key === 'TESTP-1'));

    const ics = await req('/api/dashboard/calendar.ics');
    assert.equal(ics.status, 200);
    assert.ok(ics.data.includes('BEGIN:VCALENDAR'));

    const team = await req('/api/teams', { method: 'POST', body: { name: '開発チームA' } });
    assert.equal(team.status, 201);

    const usage = await req('/api/space/usage');
    assert.equal(usage.status, 200);
    assert.ok(usage.data.projects >= 4);
    assert.ok(usage.data.issues >= 10);
  });

  it('rejects private/loopback webhook URLs and supports CRUD over HTTPS webhooks', async () => {
    const blocked = await req('/api/projects/TESTP/webhooks', {
      method: 'POST',
      body: {
        name: 'ローカル送信先',
        url: 'http://127.0.0.1:8080/hook',
        payload_format: 'json',
        events: ['issue.created'],
      },
    });
    assert.equal(blocked.status, 400);

    const createdWh = await req('/api/projects/TESTP/webhooks', {
      method: 'POST',
      body: {
        name: 'テスト受信サーバー',
        url: 'https://hooks.example.com/hook',
        secret: 'whsec_test_12345',
        payload_format: 'json',
        events: ['issue.created', 'issue.commented'],
      },
    });
    assert.equal(createdWh.status, 201);
    const whId = createdWh.data.webhook.id;

    const listed = await req('/api/projects/TESTP/webhooks');
    assert.equal(listed.status, 200);
    assert.ok(listed.data.webhooks.some((w: { id: number; has_secret: number }) => w.id === whId && w.has_secret === 1));

    const patched = await req(`/api/projects/TESTP/webhooks/${whId}`, {
      method: 'PATCH',
      body: { name: '更新後Webhook', active: false },
    });
    assert.equal(patched.status, 200);

    const delWh = await req(`/api/projects/TESTP/webhooks/${whId}`, { method: 'DELETE' });
    assert.equal(delWh.status, 200);
  });

  it('supports issue templates CRUD, IP restriction enforcement, and OIDC SSO redirect', async () => {
    const tpl = await req('/api/projects/TESTP/templates', {
      method: 'POST',
      body: {
        name: 'バグ報告テンプレート',
        summary_template: '[Bug] ',
        description_template: '## 再現手順\n1. ',
        default_priority_id: 2,
      },
    });
    assert.equal(tpl.status, 201);
    const meta = await req('/api/projects/TESTP');
    assert.ok(meta.data.templates.some((t: { name: string }) => t.name === 'バグ報告テンプレート'));
    await req(`/api/projects/TESTP/templates/${tpl.data.template.id}`, { method: 'DELETE' });

    await req('/api/org', {
      method: 'PATCH',
      body: {
        sso_enabled: true,
        sso_provider_name: 'Google Workspace',
        sso_issuer: 'https://accounts.google.com',
        sso_login_url: 'https://accounts.google.com/o/oauth2/v2/auth',
        sso_token_url: 'https://oauth2.googleapis.com/token',
        sso_client_id: 'tasklog-oidc-client',
      },
    });
    const ssoRes = await req('/api/auth/sso/login', { cookie: null });
    assert.equal(ssoRes.status, 302);
    assert.ok((ssoRes.headers.get('Location') || '').includes('client_id=tasklog-oidc-client'));

    await req('/api/org', {
      method: 'PATCH',
      body: { ip_restriction_enabled: true, allowed_ips: ['10.20.30.0/24', '127.0.0.1'] },
    });
    try {
      const blocked = await req('/api/projects', { headers: { 'CF-Connecting-IP': '203.0.113.99' } });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.data.error.code, 'IP_NOT_ALLOWED');

      const allowed = await req('/api/projects', { headers: { 'CF-Connecting-IP': '10.20.30.42' } });
      assert.equal(allowed.status, 200);
    } finally {
      await req('/api/org', {
        method: 'PATCH',
        headers: { 'CF-Connecting-IP': '127.0.0.1' },
        body: { ip_restriction_enabled: false, sso_enabled: false },
      });
    }
  });

  it('takes Wiki and document changes into Tasklog Brain on D1 and shows them only to project members', async () => {
    assert.equal((await req('/api/projects', { method: 'POST', body: { name: 'Brain 検証', project_key: 'BRN' } })).status, 201);
    assert.equal((await req('/api/brain', { method: 'PATCH', body: { enabled: true } })).status, 200);
    assert.equal((await req('/api/brain/projects', { method: 'PATCH', body: { project: 'BRN', wikis: 2, documents: 2 } })).status, 200);
    const wiki = await req('/api/projects/BRN/wikis', {
      method: 'POST',
      body: { name: '締めの手順', content: '## 月末\n月末の締めは第3営業日に行い、遅れる場合は前日までに経理へ連絡する。' },
    });
    const doc = await req('/api/projects/BRN/documents', {
      method: 'POST',
      body: { title: 'リリース手順', content: '## 当日\nリリースは平日の午前に行い、金曜の午後は避ける。' },
    });
    const [wikiNode, docNode] = [`w${wiki.data.wiki.id}`, `d${doc.data.document.id}`];
    // Edits wait two minutes for the next one; taking existing originals makes them due now.
    const take = async () => {
      assert.equal(
        (await req('/api/brain/backfill', { method: 'POST', body: { project: 'BRN', types: ['wiki', 'document'] } })).status,
        200
      );
      assert.equal((await req('/api/brain/process', { method: 'POST', body: {} })).data.failed, 0);
    };
    const recall = async (q: string, cookie?: string) => {
      const r = await req(`/api/memories/recall?project=BRN&q=${encodeURIComponent(q)}`, { cookie });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data.memories as { body: string; version: number }[];
    };
    const nodes = async (path: string, cookie?: string) => {
      const r = await req(path, { cookie });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return (r.data.nodes as { id: string; project_key: string | null }[]).filter((n) => n.project_key === 'BRN').map((n) => n.id);
    };
    await take();

    const found = await recall('月末の締めはいつ？');
    assert.ok(found[0].body.includes('第3営業日'), JSON.stringify(found));
    assert.ok((await nodes('/api/brain/graph')).includes(wikiNode));
    assert.ok((await nodes('/api/brain/graph?project=BRN&candidates=1')).includes(docNode));
    assert.equal((await req('/api/brain/stats?project=BRN')).status, 200);
    const reflected = await req('/api/brain/reflect', { method: 'POST', body: { project: 'BRN' } });
    assert.equal(reflected.status, 201, JSON.stringify(reflected.data));
    const skill = reflected.data.skill.id;
    assert.equal((await req(`/api/brain/skills/${skill}`, { method: 'PATCH', body: { action: 'approve', version: 1 } })).status, 200);
    const context = await req('/api/brain/context?project=BRN&max_tokens=800');
    assert.ok(context.status === 200 && context.data.text.includes('第3営業日'), JSON.stringify(context.data));
    for (const body of ['毎週金曜に売上を集計する', '毎週金曜に売上を集計し、翌週の月曜に共有する'])
      await req('/api/memories', {
        method: 'POST',
        body: { scope_type: 'project', project: 'BRN', status: 'approved', kind: 'rule', title: '集計日', body },
      });
    await req('/api/brain/process', { method: 'POST', body: {} });
    const overview = (await req('/api/brain')).data;
    assert.ok(Array.isArray(overview.leg_stats), JSON.stringify(overview));
    const [edge] = overview.pending_edges as { id: number; relation: string }[];
    assert.equal(edge.relation, 'updates', JSON.stringify(overview.pending_edges));
    assert.equal((await req(`/api/brain/edges/${edge.id}`, { method: 'PATCH', body: { action: 'accept' } })).status, 200);

    const login = await req('/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'sato@tasklog.example', password: PASSWORD },
    });
    const sato = sessionCookie(login);
    assert.deepEqual(await nodes('/api/brain/graph', sato), []);
    assert.deepEqual((await req('/api/brain/skills?project=BRN', { cookie: sato })).data.skills, []);
    assert.deepEqual(await recall('月末の締めはいつ？', sato), []);
    await req('/api/projects/BRN/members', { method: 'POST', body: { user_id: login.data.user.id, role: 'member' } });
    assert.ok((await nodes('/api/brain/graph', sato)).includes(wikiNode));
    const skills = await req('/api/brain/skills?project=BRN', { cookie: sato });
    assert.deepEqual(
      skills.data.skills.map((k: { id: number }) => k.id),
      [skill]
    );

    await req(`/api/projects/BRN/wikis/${wiki.data.wiki.id}`, {
      method: 'PATCH',
      body: { content: '## 月末\n月末の締めは第5営業日に行う。' },
    });
    await take();
    const revised = await recall('月末の締めはいつ？', sato);
    assert.ok(revised[0].body.includes('第5営業日') && revised[0].version === 2, JSON.stringify(revised));

    assert.equal((await req(`/api/projects/BRN/wikis/${wiki.data.wiki.id}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(await recall('月末の締めはいつ？', sato), []);
    await req('/api/brain/process', { method: 'POST', body: {} });
    assert.ok(!(await nodes('/api/brain/graph', sato)).includes(wikiNode));
    assert.deepEqual((await req('/api/brain/skills?project=BRN', { cookie: sato })).data.skills, []);

    // Suspending a member through SCIM clears the outside copies of their personal memories in the same D1 write.
    const mine = (
      await req('/api/memories', { method: 'POST', cookie: sato, body: { status: 'approved', title: '自分用', body: '自分の手順' } })
    ).data.memory;
    assert.ok(mine.index_key, JSON.stringify(mine));
    const { token } = (await req('/api/org/scim-token', { method: 'POST' })).data;
    const off = await req(`/api/scim/v2/Users/${login.data.user.id}`, {
      method: 'PATCH',
      cookie: null,
      headers: { Authorization: `Bearer ${token}` },
      body: { Operations: [{ op: 'replace', value: { active: false } }] },
    });
    assert.equal(off.status, 200, JSON.stringify(off.data));
    assert.equal((await req('/api/memories/recall?q=手順', { cookie: sato })).status, 401);
    assert.equal((await req(`/api/org/users/${login.data.user.id}`, { method: 'PATCH', body: { status: 'active' } })).status, 200);
    await req('/api/org', { method: 'PATCH', body: { scim_enabled: false } });
    const again = sessionCookie(
      await req('/api/auth/login', { method: 'POST', cookie: null, body: { email: 'sato@tasklog.example', password: PASSWORD } })
    );
    const kept = (await req(`/api/memories/${mine.id}`, { cookie: again })).data.memory;
    assert.deepEqual([kept.index_key, kept.sync_state], [null, 'failed']);
    const synced = (await req(`/api/memories/${mine.id}/sync`, { method: 'POST', cookie: again })).data.memory;
    assert.ok(synced.index_key && synced.sync_state === 'synced', JSON.stringify(synced));
    const { health } = (await req('/api/brain')).data;
    assert.ok(health.write_queue_lag_seconds >= 0 && 'conflict_rate' in health && 'usefulness_rate' in health, JSON.stringify(health));
  });

  /** SQL on the dev server's local D1, for what only time can do: memories approved over 30 days ago. */
  const d1 = async (sql: string) => {
    const res = await fetch(`${baseUrl}/cdn-cgi/local/explorer/api/d1/database/local/raw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql }),
    });
    const data = await res.json<{ result: { results: { columns: string[]; rows: unknown[][] } }[] }>();
    assert.equal(res.status, 200, JSON.stringify(data));
    const [{ results }] = data.result;
    return results.rows.map((row) => Object.fromEntries(results.columns.map((c, i) => [c, row[i]])));
  };
  const nightly = async (day: string) => {
    const token = fs.readFileSync(path.join(import.meta.dirname, '../../.void/dev-trigger-token'), 'utf8').trim();
    const res = await fetch(`${baseUrl}/__void/scheduled`, {
      method: 'POST',
      headers: { 'x-void-dev-trigger': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: '0 * * * *', scheduledTime: Date.parse(`${day}T18:00:00Z`) }),
    });
    assert.equal(res.status, 200, await res.text());
  };
  it('drafts nightly digests on D1, hides one the moment a member changes or goes, and keeps an accepted contradiction', async () => {
    const digests = async () =>
      (await d1("SELECT id, status, index_key, sync_state FROM shared_memories WHERE source_fingerprint LIKE 'digest:%' ORDER BY id")) as {
        id: number;
        status: string;
      }[];
    assert.equal((await req('/api/projects', { method: 'POST', body: { name: 'まとめ検証', project_key: 'DGT' } })).status, 201);
    const issue = (await req('/api/projects/DGT/issues', { method: 'POST', body: { summary: '月次の作業' } })).data.issue;
    const members: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const created = await req('/api/memories', {
        method: 'POST',
        body: {
          scope_type: 'project',
          project: 'DGT',
          status: 'approved',
          kind: 'observation',
          title: `観測 ${i}`,
          body: `${i} 回目の観測`,
          source_issue: issue.issue_key,
        },
      });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      members.push(created.data.memory.id);
    }
    await d1(
      `UPDATE shared_memories SET approved_at = datetime('now', '-40 days'), created_at = datetime('now', '-40 days') WHERE id IN (${members.join(',')})`
    );

    await nightly('2026-01-01');
    const [first] = await digests();
    assert.equal(first.status, 'proposed', JSON.stringify(first));
    assert.equal((await d1(`SELECT COUNT(*) AS n FROM brain_digest_members WHERE digest_id = ${first.id}`))[0].n, 5);
    assert.equal((await req(`/api/memories/${first.id}`, { method: 'PATCH', body: { action: 'approve' } })).status, 200);
    assert.equal((await req(`/api/memories/${first.id}`)).status, 200);
    assert.equal((await req(`/api/memories/${members[0]}`, { method: 'PATCH', body: { body: '1 回目の観測（訂正）' } })).status, 200);
    assert.equal((await req(`/api/memories/${first.id}`)).status, 404);
    assert.deepEqual(await digests(), [{ id: first.id, status: 'proposed', index_key: null, sync_state: 'local_only' }]);

    await nightly('2026-01-02');
    const [second] = await digests();
    assert.ok(second.id !== first.id, 'the stale digest is gone and the current versions get a new one');
    assert.deepEqual(await d1('SELECT COUNT(*) AS n FROM brain_digest_dismissed'), [{ n: 0 }], 'deleting a stale digest dismisses nothing');
    assert.equal((await req(`/api/memories/${second.id}`, { method: 'PATCH', body: { action: 'approve' } })).status, 200);
    assert.equal((await req(`/api/memories/${members[1]}`, { method: 'DELETE' })).status, 200);
    assert.equal((await req(`/api/memories/${second.id}`)).status, 404);
    assert.equal((await digests())[0].status, 'proposed');
    assert.equal((await req('/api/memories/recall?project=DGT&q=観測')).status, 200);

    for (const [kind, title, body] of [
      ['decision', '自動送信', '確認なしで自動送信してよい'],
      ['denial', '自動送信の否定', '自動送信はしない。担当者が見てから送る'],
    ])
      await req('/api/memories', {
        method: 'POST',
        body: { scope_type: 'project', project: 'DGT', status: 'approved', kind, title, body },
      });
    await req('/api/brain/process', { method: 'POST', body: {} });
    const edge = (
      (await req('/api/brain')).data.pending_edges as { id: number; relation: string; memory_id: number; target_id: number }[]
    ).find((e) => e.relation === 'contradicts');
    assert.ok(edge);
    assert.equal((await req(`/api/brain/edges/${edge.id}`, { method: 'PATCH', body: { action: 'accept' } })).status, 200);
    await req(`/api/memories/${edge.target_id}`, { method: 'PATCH', body: { body: '確認なしで自動送信してよい。' } });
    await req('/api/brain/process', { method: 'POST', body: {} });
    assert.deepEqual(await d1(`SELECT state FROM brain_edges WHERE id = ${edge.id}`), [{ state: 'accepted' }]);
    const disputed = (await req(`/api/memories/recall?project=DGT&q=${encodeURIComponent('確認なしでいい？')}`)).data.memories as {
      id: number;
      denied_by: number[];
    }[];
    assert.deepEqual(
      disputed.map((m) => m.id),
      [edge.memory_id, edge.target_id]
    );
    assert.deepEqual(disputed[1].denied_by, [edge.memory_id]);

    await d1("INSERT INTO brain_external_deletes (target, scope_key, ref, attempts) VALUES ('vector', 'k', 'tired', 10)");
    const { health } = (await req('/api/brain')).data;
    assert.equal(health.exhausted_external_deletes, 1, JSON.stringify(health));
  });

  it('dreams on D1: a card, a contradiction and a task a member turns into one issue, and hides the card when a member changes', async () => {
    assert.equal((await req('/api/projects', { method: 'POST', body: { name: 'Dreaming 検証', project_key: 'DRM' } })).status, 201);
    const login = await req('/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'sato@tasklog.example', password: PASSWORD },
    });
    const sato = sessionCookie(login);
    assert.equal(
      (await req('/api/projects/DRM/members', { method: 'POST', body: { user_id: login.data.user.id, role: 'member' } })).status,
      201
    );
    const issue = (await req('/api/projects/DRM/issues', { method: 'POST', body: { summary: '請求の締め' } })).data.issue;
    const wiki = (await req('/api/projects/DRM/wikis', { method: 'POST', body: { name: '請求の手順', content: '締め日は 25 日' } })).data
      .wiki;
    const remember = async (body: Record<string, unknown>) => {
      const created = await req('/api/memories', {
        method: 'POST',
        body: { scope_type: 'project', project: 'DRM', status: 'approved', ...body },
      });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      return created.data.memory.id as number;
    };
    await remember({ kind: 'rule', title: '見積もりの承認', body: '見積もりは部長の承認後に送る', source_issue: issue.issue_key });
    const decision = await remember({
      kind: 'decision',
      title: '月次の締め処理',
      body: '請求書の締め日は毎月20日とする',
      source_issue: issue.issue_key,
    });
    const denial = await remember({
      kind: 'denial',
      title: '経理からの訂正',
      body: '請求書の締め日は毎月20日ではなく25日です',
      source_issue: issue.issue_key,
    });
    const handoff = await remember({
      kind: 'handoff',
      title: '請求の引き継ぎ',
      body: '手順は Wiki にある',
      source_wiki_id: wiki.id,
      source_wiki_version: 1,
    });
    assert.equal(
      (await req(`/api/projects/DRM/wikis/${wiki.id}`, { method: 'PATCH', body: { content: '締め日は 25 日。祝日は前倒し' } })).status,
      200
    );

    // This project's shared audience comes first in the night, whatever other tests left.
    await d1(
      "UPDATE brain_consolidation_state SET dream_cursor = 'project-p' || (SELECT id FROM projects WHERE project_key = 'DRM') || '-internal'"
    );
    await nightly('2026-01-03');
    const scope = "scope_key = 'project-p' || (SELECT id FROM projects WHERE project_key = 'DRM') || '-shared'";
    const [card] = (await d1(`SELECT id, status FROM shared_memories WHERE source_fingerprint LIKE 'dream:card:%' AND ${scope}`)) as {
      id: number;
      status: string;
    }[];
    assert.equal(card.status, 'proposed');
    assert.deepEqual(await d1(`SELECT memory_id, target_id FROM brain_edges WHERE relation = 'contradicts' AND memory_id = ${denial}`), [
      { memory_id: denial, target_id: decision },
    ]);
    const [task] = ((await req('/api/brain')).data.task_proposals as { id: number; project_key: string; memory_ids: number[] }[]).filter(
      (t) => t.project_key === 'DRM'
    );
    assert.deepEqual(task.memory_ids, [handoff]);
    const accepted = await req(`/api/brain/proposals/${task.id}`, { method: 'POST', cookie: sato, body: { action: 'accept' } });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
    assert.equal((await req(`/api/brain/proposals/${task.id}`, { method: 'POST', cookie: sato, body: { action: 'accept' } })).status, 409);
    const listed = (await req('/api/projects/DRM/issues')).data.issues as { id: number }[];
    assert.ok(listed.some((i) => i.id === accepted.data.issue.id));

    assert.equal((await req(`/api/memories/${card.id}`, { method: 'PATCH', body: { action: 'approve' } })).status, 200);
    const context = (await req('/api/brain/context?project=DRM&max_tokens=4000')).data;
    assert.equal(context.project_card.id, card.id);
    assert.equal((await req(`/api/memories/${decision}`, { method: 'PATCH', body: { body: '請求書の締め日は毎月末とする' } })).status, 200);
    assert.equal((await req(`/api/memories/${card.id}`)).status, 404);
    assert.deepEqual(await d1(`SELECT status, index_key FROM shared_memories WHERE id = ${card.id}`), [
      { status: 'proposed', index_key: null },
    ]);
    assert.equal((await req('/api/brain/context?project=DRM')).data.project_card, null);
  });

  it('keeps a comment made internal out of every proposal and hides a card whose member expired, on D1 and inside its depth limit', async () => {
    // The local D1 refuses an expression deeper than 100, as production does, so the statements below are held to it.
    const deep = await fetch(`${baseUrl}/cdn-cgi/local/explorer/api/d1/database/local/raw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: `SELECT ${Array.from({ length: 120 }, () => '1').join(' + ')} AS n` }),
    });
    assert.match(await deep.text(), /maximum depth 100/);
    assert.equal((await req('/api/brain', { method: 'PATCH', body: { enabled: true } })).status, 200);

    assert.equal((await req('/api/projects', { method: 'POST', body: { name: 'Dreaming 社内', project_key: 'DRI' } })).status, 201);
    const login = await req('/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'sato@tasklog.example', password: PASSWORD },
    });
    const sato = sessionCookie(login);
    const satoId = login.data.user.id as number;
    assert.equal((await req('/api/projects/DRI/members', { method: 'POST', body: { user_id: satoId, role: 'member' } })).status, 201);
    const issue = (await req('/api/projects/DRI/issues', { method: 'POST', body: { summary: '値引きの相談' } })).data.issue;
    const comments: number[] = [];
    for (const content of ['大口の値引きは 35% まで役員が認める', '特別価格は 18% まで部長が認める']) {
      assert.equal((await req(`/api/issues/${issue.issue_key}/comments`, { method: 'POST', body: { content } })).status, 200);
      const [row] = (await d1(`SELECT MAX(id) AS id FROM issue_comments WHERE issue_id = ${issue.id}`)) as { id: number }[];
      comments.push(row.id);
    }
    const remember = async (body: Record<string, unknown>) => {
      const created = await req('/api/memories', {
        method: 'POST',
        body: { scope_type: 'project', project: 'DRI', status: 'approved', ...body },
      });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      return created.data.memory.id as number;
    };
    const rule = await remember({ kind: 'rule', title: '値引きの承認', body: '値引きは承認後に伝える', source_issue: issue.issue_key });
    await remember({ kind: 'decision', title: '見積もりの期限', body: '見積もりは 30 日有効とする', source_issue: issue.issue_key });
    const taken: number[] = [];
    for (const [i, comment] of comments.entries()) {
      const wiki = (await req('/api/projects/DRI/wikis', { method: 'POST', body: { name: `値引き表 ${i}`, content: '初版' } })).data.wiki;
      const id = await remember({
        kind: 'handoff',
        title: `値引きの引き継ぎ ${i}`,
        body: '値引き表は Wiki にある',
        source_wiki_id: wiki.id,
        source_wiki_version: 1,
      });
      await d1(`UPDATE shared_memories SET origin = 'ai' WHERE id = ${id}`);
      await d1(`INSERT INTO brain_sources (memory_id, source_type, source_id, project_id, source_version)
        VALUES (${id}, 'issue', ${issue.id}, ${issue.project_id}, ''), (${id}, 'comment', ${comment}, ${issue.project_id}, '')`);
      assert.equal((await req(`/api/projects/DRI/wikis/${wiki.id}`, { method: 'PATCH', body: { content: '第 2 版' } })).status, 200);
      taken.push(id);
    }

    await d1(
      "UPDATE brain_consolidation_state SET dream_cursor = 'project-p' || (SELECT id FROM projects WHERE project_key = 'DRI') || '-internal'"
    );
    await nightly('2026-01-05');
    const proposals = async () =>
      ((await req('/api/brain')).data.task_proposals as { id: number; project_key: string; memory_ids: number[] }[]).filter(
        (t) => t.project_key === 'DRI'
      );
    const made = await proposals();
    assert.deepEqual(
      made.map((t) => t.memory_ids[0]).sort((a, b) => a - b),
      taken
    );

    const scope = "scope_key = 'project-p' || (SELECT id FROM projects WHERE project_key = 'DRI') || '-shared'";
    const [card] = (await d1(`SELECT id FROM shared_memories WHERE source_fingerprint LIKE 'dream:card:%' AND ${scope}`)) as {
      id: number;
    }[];
    assert.equal((await req(`/api/memories/${card.id}`, { method: 'PATCH', body: { action: 'approve' } })).status, 200);
    assert.equal((await req('/api/brain/context?project=DRI')).data.project_card.id, card.id);
    await d1(`UPDATE shared_memories SET expires_at = datetime('now', '-1 minute') WHERE id = ${rule}`);
    assert.equal((await req('/api/brain/context?project=DRI')).data.project_card, null, 'a member past its end hides the card at once');
    assert.equal((await req(`/api/memories/${card.id}`)).status, 404);
    const token = fs.readFileSync(path.join(import.meta.dirname, '../../.void/dev-trigger-token'), 'utf8').trim();
    const tick = await fetch(`${baseUrl}/__void/scheduled`, {
      method: 'POST',
      headers: { 'x-void-dev-trigger': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: '*/5 * * * *', scheduledTime: Date.now() }),
    });
    assert.equal(tick.status, 200, await tick.text());
    assert.deepEqual(await d1(`SELECT id FROM shared_memories WHERE id = ${card.id}`), [], 'the five-minute pass deletes it');

    await d1(`UPDATE issue_comments SET is_internal = 1 WHERE id = ${comments[0]}`);
    const patched = await req(`/api/issues/${issue.issue_key}/comments/${comments[1]}`, { method: 'PATCH', body: { is_internal: true } });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));
    assert.deepEqual(await d1(`SELECT id, is_internal FROM shared_memories WHERE id IN (${taken.join(', ')}) ORDER BY id`), [
      { id: taken[0], is_internal: 0 },
      { id: taken[1], is_internal: 1 },
    ]);
    assert.deepEqual(await proposals(), [], 'neither proposal is listed');
    for (const p of made)
      assert.equal((await req(`/api/brain/proposals/${p.id}`, { method: 'POST', cookie: sato, body: { action: 'accept' } })).status, 409);
    await d1(`UPDATE project_members SET role = 'guest' WHERE user_id = ${satoId} AND project_id = ${issue.project_id}`);
    for (const id of taken) assert.equal((await req(`/api/memories/${id}`, { cookie: sato })).status, 404, `a guest never reads M${id}`);
  });

  describe('API reference, MCP server and CLI', () => {
    let apiKey = '';
    let memberKey = '';
    let memberId = 0;
    let configDir = '';

    interface ToolResult {
      text: string;
      isError: boolean;
    }

    /** Sends one JSON-RPC message to the MCP endpoint, with the admin's API key unless another is given. */
    function mcp(message: unknown, options: { key?: string | null; query?: string } = {}): Promise<ApiResponse> {
      const key = options.key === undefined ? apiKey : options.key;
      return req(`/api/mcp${options.query ?? ''}`, {
        method: 'POST',
        cookie: null,
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        body: message,
      });
    }

    async function callTool(
      name: string,
      args: Record<string, unknown>,
      options: { key?: string; query?: string } = {}
    ): Promise<ToolResult> {
      const r = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, options);
      assert.equal(r.status, 200);
      assert.ok(r.data.result, JSON.stringify(r.data));
      return { text: r.data.result.content[0].text, isError: r.data.result.isError === true };
    }

    /** Runs the `tasklog` command as a user would, against the test server. */
    function tasklog(
      args: string[],
      options: { input?: string; env?: Record<string, string> } = {}
    ): Promise<{ code: number | null; stdout: string; stderr: string }> {
      const env = {
        ...process.env,
        TASKLOG_URL: baseUrl,
        TASKLOG_API_KEY: apiKey,
        TASKLOG_PROJECT: '',
        TASKLOG_CONFIG: path.join(configDir, 'config.json'),
        ...options.env,
      };
      return new Promise((resolve, reject) => {
        // The CLI is a Node program, whatever runs the tests.
        const child = spawn('node', [CLI, ...args], { env, cwd: configDir, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(options.input ?? '');
      });
    }

    beforeAll(async () => {
      apiKey = adminApiKey;
      const member = await req('/api/auth/login', {
        method: 'POST',
        cookie: null,
        body: { email: 'sato@tasklog.example', password: PASSWORD },
      });
      assert.equal(member.status, 200);
      const memberCookie = sessionCookie(member);
      const memberKeyRes = await req('/api/users/me/api-keys', { method: 'POST', cookie: memberCookie, body: { memo: 'sato-cli' } });
      assert.equal(memberKeyRes.status, 201);
      memberKey = memberKeyRes.data.api_key.api_key;
      memberId = member.data.user.id;
      configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-cli-e2e-'));

      const project = await req('/api/projects', { method: 'POST', body: { name: 'ツール連携', project_key: 'TOOL' } });
      assert.equal(project.status, 201);
      const addedMember = await req('/api/projects/TOOL/members', { method: 'POST', body: { user_id: memberId, role: 'member' } });
      assert.equal(addedMember.status, 201);
      for (const [setting, name] of [
        ['milestones', 'v1.0'],
        ['categories', 'バックエンド'],
      ]) {
        const added = await req(`/api/projects/TOOL/${setting}`, { method: 'POST', body: { name } });
        assert.equal(added.status, 201);
      }
    });

    afterAll(() => fs.rmSync(configDir, { recursive: true, force: true }));

    it('publishes the API reference and its OpenAPI document to anyone', async () => {
      const spec = await req('/api/openapi.json', { cookie: null });
      assert.equal(spec.status, 200);
      assert.equal(spec.data.openapi, '3.1.0');
      assert.deepEqual(spec.data.servers, [{ url: baseUrl }]);
      assert.equal(spec.data.paths['/api/projects/{project}/issues'].post.operationId, 'issues.create');
      assert.equal(spec.data.paths['/api/projects/{project}/git/repos/{repo}'].patch['x-tasklog-mcp-tool'], 'update_repository');

      const docs = await req('/api/docs', { cookie: null });
      assert.equal(docs.status, 200);
      assert.ok((docs.headers.get('Content-Type') ?? '').includes('text/html'));
      assert.ok(docs.data.includes('Tasklog API リファレンス'));
      assert.ok(docs.data.includes(`${baseUrl}/api/mcp`));
    });

    it('changes the settings of a linked GitHub repository without ever returning its secrets', async () => {
      const added = await req('/api/projects/TOOL/git/repos', {
        method: 'POST',
        body: { full_name: 'https://github.com/acme/widgets.git', access_token: 'ghp_original', webhook_secret: 'hook-init' },
      });
      assert.equal(added.status, 201);
      const repoPath = `/api/projects/TOOL/git/repos/${added.data.repo.id}`;
      const settings = (repo: Record<string, unknown>) => [
        repo.display_name,
        repo.default_branch,
        repo.auto_close_issues,
        repo.has_token,
        repo.has_webhook_secret,
      ];

      const changed = await req(repoPath, {
        method: 'PATCH',
        body: { display_name: 'ウィジェット', default_branch: 'develop', auto_close_issues: false, webhook_secret: 'hook-value' },
      });
      assert.equal(changed.status, 200);
      assert.deepEqual(settings(changed.data.repo), ['ウィジェット', 'develop', 0, 1, 1]);
      assert.ok(!JSON.stringify(changed.data).includes('ghp_original'));
      assert.ok(!JSON.stringify(changed.data).includes('hook-value'));

      // What is not sent stays. An empty token clears it, and an empty name falls back to owner/repo.
      const cleared = await req(repoPath, { method: 'PATCH', body: { access_token: '', display_name: ' ' } });
      assert.deepEqual(settings(cleared.data.repo), ['acme/widgets', 'develop', 0, 0, 1]);
      const listed = await req('/api/projects/TOOL/git/repos');
      assert.deepEqual(settings(listed.data.repos[0]), ['acme/widgets', 'develop', 0, 0, 1]);

      // The secret set here is the one deliveries from GitHub are checked against.
      const payload = JSON.stringify({
        ref: 'refs/heads/develop',
        repository: { full_name: 'acme/widgets' },
        pusher: { name: 'dev' },
        commits: [],
      });
      const deliver = (secret: string) =>
        req('/api/webhooks/github', {
          method: 'POST',
          cookie: null,
          headers: {
            'Content-Type': 'application/json',
            'X-GitHub-Event': 'push',
            'X-Hub-Signature-256': `sha256=${crypto.createHmac('sha256', secret).update(payload).digest('hex')}`,
          },
          body: payload,
        });
      assert.equal((await deliver('some-other-value')).status, 401);
      assert.equal((await deliver('hook-value')).status, 200);

      // A repository is reached only through its own project, by a signed-in user.
      assert.equal((await req(repoPath.replace('TOOL', 'WEB'), { method: 'PATCH', body: { display_name: 'x' } })).status, 404);
      assert.equal((await req('/api/projects/TOOL/git/repos/999999', { method: 'PATCH', body: {} })).status, 404);
      assert.equal((await req('/api/projects/TOOL/git/repos/abc', { method: 'PATCH', body: {} })).status, 404);
      assert.equal((await req(repoPath, { method: 'PATCH', cookie: null, body: { display_name: 'x' } })).status, 401);
      assert.deepEqual(settings((await req('/api/projects/TOOL/git/repos')).data.repos[0]), ['acme/widgets', 'develop', 0, 0, 1]);
    });

    it('reads one document of a project', async () => {
      const created = await req('/api/projects/TOOL/documents', { method: 'POST', body: { title: '設計メモ', content: '# 構成' } });
      assert.equal(created.status, 201);
      const id = created.data.document.id;

      const read = await req(`/api/projects/TOOL/documents/${id}`);
      assert.equal(read.status, 200);
      assert.equal(read.data.document.title, '設計メモ');
      assert.equal(read.data.document.content, '# 構成');

      assert.equal((await req(`/api/projects/WEB/documents/${id}`)).status, 404);
      assert.equal((await req('/api/projects/TOOL/documents/999999')).status, 404);
      assert.equal((await req('/api/projects/TOOL/documents/abc')).status, 404);
      assert.equal((await req('/api/projects/NOPE/documents/1')).status, 404);
      assert.equal((await req(`/api/projects/TOOL/documents/${id}`, { cookie: null })).status, 401);
    });

    it('speaks MCP over HTTP to a caller with an API key', async () => {
      const anonymous = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize' }, { key: null });
      assert.equal(anonymous.status, 401);
      assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize' }, { key: 'pk_not_a_key' })).status, 401);

      const hello = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
      assert.equal(hello.status, 200);
      assert.equal(hello.data.result.protocolVersion, '2025-06-18');
      assert.equal(hello.data.result.serverInfo.name, 'tasklog');

      const notified = await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.deepEqual([notified.status, notified.data], [202, '']);

      const batch = await mcp([
        { jsonrpc: '2.0', id: 'a', method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ]);
      assert.deepEqual(batch.data, [{ jsonrpc: '2.0', id: 'a', result: {} }]);

      const garbled = await req('/api/mcp', { method: 'POST', cookie: null, headers: { 'X-API-Key': apiKey }, body: '{not json' });
      assert.deepEqual([garbled.status, garbled.data.error.code], [400, -32700]);

      // There is no stream to open and no session to end.
      for (const method of ['GET', 'DELETE']) {
        const refused = await req('/api/mcp', { method, cookie: null, headers: { 'X-API-Key': apiKey } });
        assert.deepEqual([refused.status, refused.headers.get('Allow')], [405, 'POST']);
      }
      assert.equal((await req('/api/mcp', { cookie: null })).status, 401);
    });

    it('offers the tools of the catalogue, narrowed by toolset and to reading on request', async () => {
      const all = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      assert.deepEqual(
        all.data.result.tools.map((tool: { name: string }) => tool.name),
        OPERATIONS.flatMap((op) => op.tool ?? [])
      );

      const narrowed = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { query: '?toolsets=issue,wiki&readOnly=1' });
      const names: string[] = narrowed.data.result.tools.map((tool: { name: string }) => tool.name);
      assert.ok(names.includes('list_issues') && names.includes('get_wiki'));
      assert.ok(!names.includes('create_issue') && !names.includes('list_projects'));

      const refused = await mcp(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'create_issue', arguments: { project: 'TOOL', summary: '作られない課題' } },
        },
        { query: '?readOnly=1' }
      );
      assert.equal(refused.data.error.code, -32602);
      assert.equal((await req('/api/projects/TOOL/issues')).data.total, 0);
    });

    it('runs tools in the worker as the caller, taking names where the API takes ids', async () => {
      const created = await callTool('create_issue', {
        project: 'TOOL',
        summary: 'MCP から登録した課題',
        description: '詳細',
        issue_type: 'バグ',
        status: '処理中',
        priority: '高',
        assignee: 'sato',
        category: 'バックエンド',
        milestone: 'v1.0',
        due_date: '2026-12-24',
      });
      assert.equal(created.isError, false, created.text);
      const key: string = JSON.parse(created.text).issue.issue_key;
      assert.equal(key, 'TOOL-1');

      const stored = (await req(`/api/issues/${key}`)).data.issue;
      assert.deepEqual(
        [
          stored.issue_type_name,
          stored.status_name,
          stored.priority_id,
          stored.assignee_id,
          stored.category_name,
          stored.milestone_name,
          stored.due_date,
        ],
        ['バグ', '処理中', 2, memberId, 'バックエンド', 'v1.0', '2026-12-24']
      );
      assert.equal(stored.creator_name, '管理者 太郎');

      // The member's key makes the member the author: the tool acts as whoever calls the endpoint.
      const commented = await callTool(
        'add_comment',
        { issue: key, body: '対応しました', status: '完了', resolution: '対応済み' },
        { key: memberKey }
      );
      assert.equal(commented.isError, false, commented.text);
      const after = (await req(`/api/issues/${key}`)).data;
      assert.deepEqual([after.issue.status_name, after.issue.resolution_id], ['完了', 0]);
      assert.deepEqual([after.comments.at(-1).content, after.comments.at(-1).user_name], ['対応しました', '佐藤 花子']);

      const listed = JSON.parse(
        (await callTool('list_issues', { project: 'TOOL', assignee: '佐藤 花子', fields: 'issue_key,status_name' })).text
      );
      assert.deepEqual(listed.issues, [{ issue_key: key, status_name: '完了' }]);
      assert.deepEqual(JSON.parse((await callTool('list_issues', { project: 'TOOL', status: 'not_closed' })).text).issues, []);

      // Paths with parameters, an encoded slash and a body all reach the right handler.
      const wiki = await callTool('create_wiki', { project: 'TOOL', name: '手順/デプロイ', content: '# 手順', tags: ['運用'] });
      assert.equal(wiki.isError, false, wiki.text);
      assert.equal(JSON.parse((await callTool('get_wiki', { project: 'TOOL', wiki: '手順/デプロイ' })).text).wiki.content, '# 手順');
      const repoId: number = JSON.parse((await callTool('list_repositories', { project: 'TOOL', fields: 'id' })).text).repos[0].id;
      const repo = await callTool('update_repository', { project: 'TOOL', repo: repoId, default_branch: 'main', auto_close_issues: true });
      assert.deepEqual([JSON.parse(repo.text).repo.default_branch, JSON.parse(repo.text).repo.auto_close_issues], ['main', 1]);

      const me = JSON.parse((await callTool('get_myself', {}, { key: memberKey })).text);
      assert.equal(me.user.user_id, 'sato');
      assert.equal(me.user.api_key, undefined);
    });

    it('reports a failed tool call as a result the model can read', async () => {
      const missing = await callTool('get_issue', { issue: 'TOOL-999' });
      assert.deepEqual(missing, { text: 'エラー (404 NOT_FOUND): 課題が見つかりません', isError: true });

      const badName = await callTool('update_issue', { issue: 'TOOL-1', status: '保留' });
      assert.equal(badName.isError, true);
      assert.equal(badName.text, '引数エラー: 状態「保留」はプロジェクト TOOL にありません。指定できる値: 未対応, 処理中, 処理済み, 完了');

      const unknownProject = await callTool('list_issues', { project: 'NOPE' });
      assert.equal(unknownProject.isError, true);
      assert.ok(unknownProject.text.includes('プロジェクトが見つかりません'));
    });

    it('works from the command line: login, issues, files and deletion', async () => {
      const saved = { TASKLOG_URL: '', TASKLOG_API_KEY: '' };
      const rejected = await tasklog(['auth', 'login', '--url', baseUrl, '--with-token'], { env: saved, input: 'pk_wrong\n' });
      assert.equal(rejected.code, 2);
      assert.ok(rejected.stderr.includes('API キーが正しくありません'));

      const login = await tasklog(['auth', 'login', '--url', baseUrl, '--with-token', '--project', 'TOOL'], {
        env: saved,
        input: `${apiKey}\n`,
      });
      assert.equal(login.code, 0, login.stderr);
      assert.ok(login.stdout.includes('管理者 太郎（admin）としてログインしました'));
      const status = await tasklog(['auth', 'status'], { env: saved });
      assert.equal(status.code, 0, status.stderr);
      assert.ok(status.stdout.includes('既定のプロジェクト: TOOL') && !status.stdout.includes(apiKey));

      // From here on the saved login is used: no URL, key or project is passed.
      const created = await tasklog(
        [
          'issue',
          'create',
          '--summary',
          'CLI から登録した課題',
          '--issue-type',
          'バグ',
          '--priority',
          '高',
          '--assignee',
          'sato',
          '--description',
          '-',
          '--json',
        ],
        { env: saved, input: '再現手順\n1. 開く\n' }
      );
      assert.equal(created.code, 0, created.stderr);
      const issue = JSON.parse(created.stdout).issue;
      assert.deepEqual(
        [issue.summary, issue.description, issue.priority_id, issue.assignee_id],
        ['CLI から登録した課題', '再現手順\n1. 開く', 2, memberId]
      );
      const key: string = issue.issue_key;

      const table = await tasklog(['issue', 'list', '--status', 'not_closed'], { env: saved });
      assert.equal(table.code, 0, table.stderr);
      const [header, row, ...rest] = table.stdout.trimEnd().split('\n');
      assert.ok(header.startsWith('ISSUE_KEY') && header.endsWith('SUMMARY'));
      assert.ok(row.startsWith(key) && row.includes('バグ') && row.includes('佐藤 花子') && row.endsWith('CLI から登録した課題'));
      assert.deepEqual(rest, []);

      const commented = await tasklog(['issue', 'comment', key, '--body', '修正しました', '--status', '完了', '--resolution', '対応済み'], {
        env: saved,
      });
      assert.equal(commented.code, 0, commented.stderr);
      const viewed = await tasklog(['issue', 'view', key, '--json', '--fields', 'issue.status_name,issue.resolution_id'], { env: saved });
      assert.deepEqual(JSON.parse(viewed.stdout), { 'issue.status_name': '完了', 'issue.resolution_id': 0 });

      const bytes = Buffer.from(Array.from({ length: 512 }, (_, index) => index % 256));
      fs.writeFileSync(path.join(configDir, '資料.bin'), bytes);
      const uploaded = await tasklog(['file', 'upload', '資料.bin', '--issue', key, '--json'], { env: saved });
      assert.equal(uploaded.code, 0, uploaded.stderr);
      const attachment = JSON.parse(uploaded.stdout).attachment;
      assert.deepEqual([attachment.filename, attachment.size_bytes, attachment.issue_id], ['資料.bin', 512, issue.id]);
      const downloaded = await tasklog(['file', 'download', String(attachment.id), '-o', 'copy.bin'], { env: saved });
      assert.equal(downloaded.code, 0, downloaded.stderr);
      assert.ok(fs.readFileSync(path.join(configDir, 'copy.bin')).equals(bytes));

      const any = await tasklog(['api', '-X', 'POST', `/api/issues/${key}/comments`, '-f', 'content=api コマンドから'], { env: saved });
      assert.equal(any.code, 0, any.stderr);
      assert.equal((await req(`/api/issues/${key}`)).data.comments.at(-1).content, 'api コマンドから');

      const kept = await tasklog(['issue', 'delete', key], { env: saved });
      assert.equal(kept.code, 2);
      assert.ok(kept.stderr.includes('--yes'));
      assert.equal((await req(`/api/issues/${key}`)).status, 200);
      const deleted = await tasklog(['issue', 'delete', key, '--yes'], { env: saved });
      assert.equal(deleted.code, 0, deleted.stderr);
      const gone = await tasklog(['issue', 'view', key], { env: saved });
      assert.deepEqual([gone.code, gone.stdout, gone.stderr.trim()], [1, '', 'エラー: 課題が見つかりません（404 NOT_FOUND）']);

      const unreachable = await tasklog(['project', 'list'], { env: { TASKLOG_URL: 'http://127.0.0.1:9' } });
      assert.equal(unreachable.code, 1);
      assert.ok(unreachable.stderr.includes('サーバーに接続できません'));

      assert.equal((await tasklog(['auth', 'logout'], { env: saved })).code, 0);
      assert.equal((await tasklog(['issue', 'list'], { env: saved })).code, 2);
    }, 120_000);

    it('serves MCP over standard input and output with tasklog mcp', async () => {
      const input = [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_issue', arguments: { issue: 'TOOL-1' } } },
      ]
        .map((message) => `${JSON.stringify(message)}\n`)
        .join('');
      const run = await tasklog(['mcp', '--toolsets', 'issue'], { input });
      assert.equal(run.code, 0, run.stderr);

      const answers: any[] = run.stdout
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        answers.map((answer): number => answer.id).sort((a, b) => a - b),
        [1, 2, 3]
      );
      const byId = (id: number) => answers.find((answer) => answer.id === id).result;
      assert.equal(byId(1).serverInfo.name, 'tasklog');
      assert.ok(byId(2).tools.every((tool: { name: string }) => OPERATIONS.find((op) => op.tool === tool.name)!.group === 'issue'));
      assert.equal(JSON.parse(byId(3).content[0].text).issue.summary, 'MCP から登録した課題');
    });
  });

  it('gives CORS headers to no external or extension origin', async () => {
    for (const origin of ['https://external.example', 'https://attacker.example', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop']) {
      const page = await req('/api/health', { cookie: null, headers: { Origin: origin } });
      assert.equal(page.status, 200, origin);
      assert.equal(page.headers.get('Access-Control-Allow-Origin'), null, origin);
    }
  });

  it('answers unknown API paths with a JSON 404 and serves the SPA for page URLs', async () => {
    const missing = await req('/api/no-such-endpoint');
    assert.equal(missing.status, 404);
    assert.equal(missing.data.error.code, 'NOT_FOUND');

    for (const path of ['/', '/projects/TASK/board']) {
      const page = await req(path, { cookie: null });
      assert.equal(page.status, 200);
      assert.ok((page.headers.get('Content-Type') ?? '').includes('text/html'));
      assert.ok(page.data.includes('<title>Tasklog'));
    }
  });

  it('keeps the CLI sign-in page, whose URL carries the code, out of Referer headers, caches and search indexes', async () => {
    const page = await req('/cli-auth?code=ABCD-EFGH', { cookie: null });
    assert.equal(page.status, 200);
    assert.deepEqual(
      ['Referrer-Policy', 'Cache-Control', 'X-Robots-Tag'].map((name) => page.headers.get(name)),
      ['strict-origin', 'no-store', 'noindex']
    );
    assert.ok(page.headers.get('Content-Security-Policy')?.includes("frame-ancestors 'none'"));

    const home = await req('/', { cookie: null });
    assert.equal(home.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.equal(home.headers.get('X-Robots-Tag'), null);
  });
});
