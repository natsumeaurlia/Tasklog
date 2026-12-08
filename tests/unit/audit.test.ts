import { describe, expect, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as auditLogsRoute from '../../routes/api/org/audit-logs.ts';
import * as orgRoute from '../../routes/api/org/index.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as projectIssuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as membersRoute from '../../routes/api/projects/[key]/members/index.ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as spaceRoute from '../../routes/api/space/index.ts';
import * as teamsRoute from '../../routes/api/teams/index.ts';
import { recordAuditLog } from '../../server/audit.ts';
import { AUDIT_EXEMPT_ROUTES, AUDIT_EXEMPT_TREES, AUDIT_ROUTES, auditExemption } from '../../server/audit-registry.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const ROUTES_DIR = path.join(import.meta.dirname, '../../routes');
const MUTATING_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

/** The URL pattern Void serves a route file at: `api/projects/[key]/wikis/[...wiki].ts` is `/api/projects/:key/wikis/:wiki{.+}`. */
function routePattern(relativePath: string): string {
  const segments = relativePath.replace(/\.(ts|tsx|js|jsx|mts|mjs)$/, '').split('/');
  segments[segments.length - 1] = segments.at(-1)!.replace(/\.(dev|prod)$/, '');
  if (segments.at(-1) === 'index') segments.pop();
  const parts = segments
    .filter((s) => !(s.startsWith('(') && s.endsWith(')')))
    .map((s) => {
      if (s === '[...]') return '*';
      if (s.startsWith('[...')) return `:${s.slice(4, -1)}{.+}`;
      if (s.startsWith('[')) return `:${s.slice(1, -1)}`;
      return s;
    });
  return `/${parts.join('/')}`;
}

/** `METHOD pattern` of every POST, PUT, PATCH and DELETE handler exported under routes/api. */
async function mutatingRoutes(): Promise<string[]> {
  const files = fs
    .readdirSync(path.join(ROUTES_DIR, 'api'), { recursive: true, encoding: 'utf8' })
    .map((file) => `api/${file.split(path.sep).join('/')}`)
    .filter((file) => /\.(ts|tsx|js|jsx|mts|mjs)$/.test(file) && !file.split('/').some((s) => s.startsWith('_') || s.startsWith('.')));
  const routes: string[] = [];
  for (const file of files.sort()) {
    const module: Record<string, unknown> = await import(path.join(ROUTES_DIR, file));
    for (const method of MUTATING_METHODS) if (module[method]) routes.push(`${method} ${routePattern(file)}`);
  }
  return routes;
}

describe('audit registry', () => {
  it('covers every state-changing API handler with an entry or an exemption, and lists nothing else', async () => {
    const routes = await mutatingRoutes();
    const patterns = new Set(routes.map((route) => route.slice(route.indexOf(' ') + 1)));
    expect(routes).toContain('POST /api/projects');
    expect(routes).toContain('PATCH /api/projects/:key/wikis/:wiki{.+}');

    const uncovered = routes.filter((route) => {
      const [method, pattern] = route.split(' ');
      return !AUDIT_ROUTES[route] && auditExemption(method, pattern) === null;
    });
    expect(uncovered).toEqual([]);

    const both = routes.filter((route) => AUDIT_ROUTES[route] && auditExemption(...(route.split(' ') as [string, string])) !== null);
    expect(both).toEqual([]);

    const stale = [...Object.keys(AUDIT_ROUTES), ...Object.keys(AUDIT_EXEMPT_ROUTES)].filter((route) => !routes.includes(route));
    expect(stale).toEqual([]);
    const staleTrees = Object.keys(AUDIT_EXEMPT_TREES).filter((tree) => ![...patterns].some((p) => p === tree || p.startsWith(`${tree}/`)));
    expect(staleTrees).toEqual([]);
  });
});

interface AuditRow {
  id: number;
  actor_id: number | null;
  actor_name: string;
  category: string;
  action: string;
  target: string;
  ip_address: string;
  user_agent: string;
  location: string;
  created_at: string;
}

async function seededApp() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const user = (userId: string) =>
    sqlite.prepare('SELECT u.id, u.name, k.api_key FROM users u JOIN api_keys k ON k.user_id = u.id WHERE u.user_id = ?').get(userId) as {
      id: number;
      name: string;
      api_key: string;
    };
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/projects': projectsRoute,
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/members': membersRoute,
    '/api/projects/:key/issues': projectIssuesRoute,
    '/api/projects/:key/wikis': wikisRoute,
    '/api/issues/:key': issueRoute,
    '/api/issues/:key/comments': commentsRoute,
    '/api/space': spaceRoute,
    '/api/teams': teamsRoute,
    '/api/org': orgRoute,
    '/api/org/audit-logs': auditLogsRoute,
  });
  return { DB, sqlite, app, admin: user('admin'), sato: user('sato') };
}

/** Rows recorded since the previous call, oldest first. */
function auditTail(sqlite: DatabaseSync): () => AuditRow[] {
  let lastId = (sqlite.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM audit_logs').get() as { id: number }).id;
  return () => {
    const rows = sqlite.prepare('SELECT * FROM audit_logs WHERE id > ? ORDER BY id').all(lastId) as unknown as AuditRow[];
    if (rows.length) lastId = rows.at(-1)!.id;
    return rows;
  };
}

const summary = ({ category, action, target, actor_name }: AuditRow) => ({ category, action, target, actor_name });

describe('audit log recording', () => {
  it('records one row per successful change, with category, action, readable target and actor', async () => {
    const { sqlite, app, admin, sato } = await seededApp();
    const asAdmin = { 'X-API-Key': admin.api_key };
    const newRows = auditTail(sqlite);
    const expectOne = (row: Omit<ReturnType<typeof summary>, 'actor_name'>) =>
      assert.deepEqual(newRows().map(summary), [{ ...row, actor_name: admin.name }]);

    assert.equal(
      (await app.request('/api/projects', { method: 'POST', headers: asAdmin, body: { name: '監査テスト', project_key: 'AUD' } })).status,
      201
    );
    expectOne({ category: 'project', action: 'プロジェクトを作成', target: 'AUD' });

    const member = await app.request('/api/projects/AUD/members', {
      method: 'POST',
      headers: asAdmin,
      body: { user_id: sato.id, role: 'member' },
    });
    assert.equal(member.status, 201);
    expectOne({ category: 'project', action: 'プロジェクトメンバーを追加', target: `AUD / メンバー #${sato.id}` });

    const issue = await app.request('/api/projects/AUD/issues', { method: 'POST', headers: asAdmin, body: { summary: '監査ログの確認' } });
    assert.equal(issue.status, 201);
    expectOne({ category: 'issue', action: '課題を追加', target: 'AUD-1' });

    assert.equal(
      (await app.request('/api/issues/AUD-1', { method: 'PATCH', headers: asAdmin, body: { summary: '監査ログの確認（改）' } })).status,
      200
    );
    expectOne({ category: 'issue', action: '課題を更新', target: 'AUD-1' });

    const comment = await app.request('/api/issues/AUD-1/comments', {
      method: 'POST',
      headers: asAdmin,
      body: { content: '確認しました' },
    });
    assert.equal(comment.status, 200);
    expectOne({ category: 'issue', action: 'コメントを追加', target: `AUD-1 / コメント #${comment.data.commentId}` });

    const wiki = await app.request('/api/projects/AUD/wikis', {
      method: 'POST',
      headers: asAdmin,
      body: { name: '運用手順', content: '# 手順' },
    });
    assert.equal(wiki.status, 201);
    expectOne({ category: 'wiki', action: 'Wikiページを作成', target: 'AUD / Wiki 運用手順' });

    assert.equal(
      (await app.request('/api/space', { method: 'PATCH', headers: asAdmin, body: { space_name: '監査スペース' } })).status,
      200
    );
    expectOne({ category: 'space', action: 'スペース設定を更新', target: '監査スペース' });

    assert.equal((await app.request('/api/teams', { method: 'POST', headers: asAdmin, body: { name: '監査チーム' } })).status, 201);
    expectOne({ category: 'team', action: 'チームを作成', target: '監査チーム' });

    // The organization route records its own row; the middleware must not add a second one.
    assert.equal((await app.request('/api/org', { method: 'PATCH', headers: asAdmin, body: { session_timeout_days: 14 } })).status, 200);
    expectOne({ category: 'org', action: '組織設定を更新', target: 'session_timeout_days' });
  });

  it('records nothing for a failed request', async () => {
    const { sqlite, app, admin, sato } = await seededApp();
    const newRows = auditTail(sqlite);

    const invalid = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'X-API-Key': admin.api_key },
      body: { name: '', project_key: '' },
    });
    assert.equal(invalid.status, 400);
    const forbidden = await app.request('/api/projects/TASK/members', {
      method: 'POST',
      headers: { 'X-API-Key': sato.api_key },
      body: { user_id: sato.id, role: 'admin' },
    });
    assert.equal(forbidden.status, 403);
    const missing = await app.request('/api/issues/NOPE-1', {
      method: 'PATCH',
      headers: { 'X-API-Key': admin.api_key },
      body: { summary: 'x' },
    });
    assert.equal(missing.status, 404);
    const anonymous = await app.request('/api/teams', { method: 'POST', body: { name: '匿名チーム' } });
    assert.equal(anonymous.status, 401);

    assert.deepEqual(newRows(), []);
  });

  it('stores the browser, the client IP and the edge location of the request', async () => {
    const { DB, sqlite, app, admin } = await seededApp();
    const newRows = auditTail(sqlite);
    const userAgent =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    const created = await app.request('/api/teams', {
      method: 'POST',
      headers: { 'X-API-Key': admin.api_key, 'User-Agent': userAgent, 'CF-Connecting-IP': '203.0.113.7' },
      body: { name: '接続元チーム' },
    });
    assert.equal(created.status, 201);
    const [row] = newRows();
    assert.equal(row.user_agent, userAgent);
    assert.equal(row.ip_address, '203.0.113.7');
    assert.equal(row.location, '');

    const fromTokyo = new Request('http://localhost/api/auth/login', { headers: { 'User-Agent': 'curl/8.7.1' } });
    Object.defineProperty(fromTokyo, 'cf', { value: { country: 'JP', city: 'Tokyo' } });
    await recordAuditLog(DB, { action: 'ログイン', category: 'auth', request: fromTokyo });
    assert.deepEqual(
      newRows().map(({ user_agent, location }) => ({ user_agent, location })),
      [{ user_agent: 'curl/8.7.1', location: 'Tokyo, JP' }]
    );
  });
});

describe('GET /api/org/audit-logs', () => {
  async function appWithLog() {
    const seeded = await seededApp();
    const { sqlite, app, admin, sato } = seeded;
    sqlite.exec('DELETE FROM audit_logs');
    const insert = sqlite.prepare(
      'INSERT INTO audit_logs (actor_id, actor_name, actor_email, action, category, target, ip_address, user_agent, location, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const rows: [number, string, string, string, string][] = [
      [admin.id, '課題を追加', 'issue', 'TASK-1', '2026-12-01 09:00:00'],
      [sato.id, '課題を更新', 'issue', 'TASK-1', '2026-12-02 10:00:00'],
      [sato.id, 'Wikiページを作成', 'wiki', 'TASK / Wiki 100%達成', '2026-12-03 23:30:00'],
      [admin.id, 'プロジェクトを作成', 'project', 'WEB', '2026-12-04 00:30:00'],
      [admin.id, '課題を削除', 'issue', 'WEB-2', '2026-12-05 12:00:00'],
    ];
    for (const [actorId, action, category, target, createdAt] of rows) {
      const actor = actorId === admin.id ? admin : sato;
      insert.run(actorId, actor.name, '', action, category, target, '198.51.100.1', 'curl/8.7.1', 'Tokyo, JP', createdAt);
    }
    const list = (query: string, apiKey = admin.api_key) =>
      app.request(`/api/org/audit-logs?${query}`, { headers: { 'X-API-Key': apiKey } });
    return { ...seeded, list };
  }

  const targets = (data: { logs: { target: string }[] }) => data.logs.map((l) => l.target);

  it('filters by category, actor, keyword and local date range, newest first, with the real total', async () => {
    const { list, sato } = await appWithLog();

    const all = await list('');
    assert.equal(all.status, 200);
    assert.equal(all.data.total, 5);
    assert.deepEqual(targets(all.data), ['WEB-2', 'WEB', 'TASK / Wiki 100%達成', 'TASK-1', 'TASK-1']);
    assert.equal(all.data.categories.length, 15);
    assert.deepEqual(
      all.data.actors.map((a: { user_id: string }) => a.user_id),
      ['sato', 'admin']
    );

    const issues = await list('category=issue');
    assert.equal(issues.data.total, 3);
    assert.deepEqual(targets(issues.data), ['WEB-2', 'TASK-1', 'TASK-1']);

    const bySato = await list(`actor=${sato.id}`);
    assert.deepEqual(targets(bySato.data), ['TASK / Wiki 100%達成', 'TASK-1']);

    const keyword = await list(`q=${encodeURIComponent('100%')}`);
    assert.deepEqual(targets(keyword.data), ['TASK / Wiki 100%達成']);
    const wildcard = await list(`q=${encodeURIComponent('%')}`);
    assert.equal(wildcard.data.total, 1);

    const utcDays = await list('from=2026-12-02&to=2026-12-03');
    assert.deepEqual(targets(utcDays.data), ['TASK / Wiki 100%達成', 'TASK-1']);
    // In Tokyo (UTC+9, getTimezoneOffset -540) 2026-12-03 23:30 UTC and 2026-12-04 00:30 UTC both fall on 12/04.
    const tokyoDay = await list('from=2026-12-04&to=2026-12-04&tz=-540');
    assert.deepEqual(targets(tokyoDay.data), ['WEB', 'TASK / Wiki 100%達成']);
  });

  it('pages with limit and offset while the total stays the number of matching rows', async () => {
    const { list } = await appWithLog();
    const first = await list('limit=2');
    assert.deepEqual([first.data.total, first.data.limit, first.data.offset], [5, 2, 0]);
    assert.deepEqual(targets(first.data), ['WEB-2', 'WEB']);
    const last = await list('limit=2&offset=4');
    assert.deepEqual(targets(last.data), ['TASK-1']);
    assert.equal(last.data.total, 5);
    const filteredPage = await list('category=issue&limit=1&offset=1');
    assert.deepEqual([filteredPage.data.total, ...targets(filteredPage.data)], [3, 'TASK-1']);
  });

  it('rejects malformed filters and answers 403 to a member', async () => {
    const { list, sato } = await appWithLog();
    for (const query of [
      'category=bogus',
      'actor=abc',
      'from=2026-13-01',
      'to=2026-02-30',
      'limit=0',
      'limit=201',
      'offset=-1',
      'tz=9999',
    ]) {
      const res = await list(query);
      assert.equal(res.status, 400, query);
      assert.equal(res.data.error.code, 'INVALID_QUERY');
    }
    const member = await list('', sato.api_key);
    assert.equal(member.status, 403);
    const memberCsv = await list('format=csv', sato.api_key);
    assert.equal(memberCsv.status, 403);
  });

  it('exports every matching row as CSV with the browser and location columns', async () => {
    const { list } = await appWithLog();
    const csv = await list('format=csv&category=issue&limit=1');
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('Content-Type') ?? '', /text\/csv/);
    const lines = (csv.data as string).replace(/^﻿/, '').split('\r\n');
    assert.deepEqual(lines, [
      '日時 (UTC),カテゴリ,操作ユーザー,メール,アクション,対象,IPアドレス,ブラウザー,地域',
      '2026-12-05 12:00:00,課題,山田 太郎,,課題を削除,WEB-2,198.51.100.1,curl/8.7.1,"Tokyo, JP"',
      '2026-12-02 10:00:00,課題,佐藤 美咲,,課題を更新,TASK-1,198.51.100.1,curl/8.7.1,"Tokyo, JP"',
      '2026-12-01 09:00:00,課題,山田 太郎,,課題を追加,TASK-1,198.51.100.1,curl/8.7.1,"Tokyo, JP"',
    ]);
  });

  it('exports what a spreadsheet would take for a formula as text', async () => {
    const { list, sqlite } = await appWithLog();
    sqlite.exec('DELETE FROM audit_logs');
    // A CLI names itself when it starts a sign-in, and that name becomes the target of the denial.
    sqlite
      .prepare(
        'INSERT INTO audit_logs (actor_name, actor_email, action, category, target, ip_address, user_agent, location, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        '=1+2',
        '+mail@example.com',
        'CLIのログインを拒否',
        'security',
        '=HYPERLINK("https://example.com","x")',
        '-1',
        '@SUM(A1)',
        '\tTokyo',
        '2026-12-06 00:00:00'
      );
    const lines = ((await list('format=csv')).data as string).replace(/^﻿/, '').split('\r\n');
    assert.equal(
      lines[1],
      `2026-12-06 00:00:00,セキュリティ,'=1+2,'+mail@example.com,CLIのログインを拒否,"'=HYPERLINK(""https://example.com"",""x"")",'-1,'@SUM(A1),'\tTokyo`
    );
  });

  it('exports as text a cell that starts with a line feed or a full-width formula sign', async () => {
    const { list, sqlite } = await appWithLog();
    sqlite.exec('DELETE FROM audit_logs');
    // In Japanese spreadsheets a full-width ＝ ＋ － ＠ starts a formula just as the ASCII sign does.
    sqlite
      .prepare(
        'INSERT INTO audit_logs (actor_name, actor_email, action, category, target, ip_address, user_agent, location, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('＝1+2', '＋mail@example.com', 'CLIのログインを拒否', 'security', '－1', '＠SUM(A1)', '\n=1+2', '東京', '2026-12-06 00:00:00');
    const lines = ((await list('format=csv')).data as string).replace(/^\uFEFF/, '').split('\r\n');
    assert.equal(
      lines[1],
      `2026-12-06 00:00:00,セキュリティ,'＝1+2,'＋mail@example.com,CLIのログインを拒否,'－1,'＠SUM(A1),"'\n=1+2",東京`
    );
  });
});
