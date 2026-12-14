import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as registerRoute from '../../routes/api/auth/register.ts';
import * as jsonImportRoute from '../../routes/api/migration/json/import.ts';
import * as orgUserRoute from '../../routes/api/org/users/[id].ts';
import * as gitResourceRoute from '../../routes/api/projects/[key]/git/repos/[id]/[resource].ts';
import * as gitReposRoute from '../../routes/api/projects/[key]/git/repos/index.ts';
import * as projectHomeRoute from '../../routes/api/projects/[key]/home.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as membersRoute from '../../routes/api/projects/[key]/members/index.ts';
import * as templatesRoute from '../../routes/api/projects/[key]/templates/index.ts';
import * as projectsRoute from '../../routes/api/projects/index.ts';
import * as usersRoute from '../../routes/api/users/index.ts';
import type { Env } from '../../server/types.ts';
import { requestHeaders, requestUrl } from '../helpers/fetch.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers every GitHub API call with an empty list and returns the path fetch resolves and the Authorization header of each call. */
function githubStub(): { path: string; authorization: string | null }[] {
  const sent: { path: string; authorization: string | null }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ path: new URL(requestUrl(input)).pathname, authorization: requestHeaders(input, init).get('Authorization') });
    return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return sent;
}

/** The demo space: admin is the space administrator, suzuki a plain member of TASK only, plus one space guest. */
async function workspace(extraEnv: Record<string, unknown> = {}) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, APP_URL: 'http://localhost:8787', ...extraEnv } as unknown as Env, {
    '/api/auth/register': registerRoute,
    '/api/migration/json/import': jsonImportRoute,
    '/api/org/users/:id': orgUserRoute,
    '/api/projects': projectsRoute,
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/home': projectHomeRoute,
    '/api/projects/:key/git/repos': gitReposRoute,
    '/api/projects/:key/git/repos/:id/:resource': gitResourceRoute,
    '/api/projects/:key/members': membersRoute,
    '/api/projects/:key/templates': templatesRoute,
    '/api/users': usersRoute,
  });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  const guestId = (
    sqlite
      .prepare(
        "INSERT INTO users (user_id, email, name, password_hash, role, avatar_color) VALUES ('guest1', 'guest1@example.com', 'ゲスト', '', 'guest', '#000') RETURNING id"
      )
      .get() as { id: number }
  ).id;
  const projectRoleOf = (projectKey: string, userId: number) =>
    (
      sqlite
        .prepare(
          'SELECT pm.role FROM project_members pm JOIN projects p ON p.id = pm.project_id WHERE p.project_key = ? AND pm.user_id = ?'
        )
        .get(projectKey, userId) as { role: string } | null
    )?.role ?? null;
  return { app, sqlite, idOf, as, guestId, projectRoleOf };
}

describe('the space-wide GitHub token', () => {
  it('reads a repository only through a link a space administrator made', async () => {
    const w = await workspace({ GITHUB_TOKEN: 'space-wide-token' });
    w.sqlite.prepare("UPDATE space_settings SET github_default_token = 'saved-space-token' WHERE id = 1").run();
    const sent = githubStub();
    const link = { owner: 'acme', repo: 'private-app', webhook_secret: 'hook-secret' };

    const suzuki = w.as('suzuki');
    const project = await w.app.request('/api/projects', { method: 'POST', headers: suzuki, body: { name: 'side', project_key: 'SIDE' } });
    assert.equal(project.status, 201);
    const byMember = await w.app.request('/api/projects/SIDE/git/repos', { method: 'POST', headers: suzuki, body: link });
    assert.equal(byMember.status, 201);
    const memberRead = await w.app.request(`/api/projects/SIDE/git/repos/${byMember.data.repo.id}/contents?path=secret.txt`, {
      headers: suzuki,
    });
    assert.equal(memberRead.status, 200);

    const admin = w.as('admin');
    const byAdmin = await w.app.request('/api/projects/TASK/git/repos', { method: 'POST', headers: admin, body: link });
    assert.equal(byAdmin.status, 201);
    const adminRead = await w.app.request(`/api/projects/TASK/git/repos/${byAdmin.data.repo.id}/pulls`, { headers: suzuki });
    assert.equal(adminRead.status, 200);

    assert.deepEqual(
      sent.map((call) => call.authorization),
      [null, 'Bearer saved-space-token']
    );
  });
});

describe('the GitHub proxy', () => {
  it('sends the token of a link only to the contents of the linked repository, whatever dot segments the path holds', async () => {
    const w = await workspace();
    const sent = githubStub();
    const linked = await w.app.request('/api/projects/TASK/git/repos', {
      method: 'POST',
      headers: w.as('admin'),
      body: { owner: 'acme', repo: 'app', access_token: 'link-token', webhook_secret: 'hook-secret' },
    });
    assert.equal(linked.status, 201);
    const read = (repoId: number, resource: string, path = '') =>
      w.app.request(`/api/projects/TASK/git/repos/${repoId}/${resource}?path=${encodeURIComponent(path)}`, { headers: w.as('suzuki') });

    for (const path of ['../../../../user/repos', '../issues', '..', 'docs/../../../other/contents/secret.txt']) {
      const res = await read(linked.data.repo.id, 'contents', path);
      assert.deepEqual([res.status, res.data.error.message], [400, 'パスが正しくありません'], path);
    }
    for (const name of [
      { owner: '..', repo: 'user' },
      { owner: 'acme', repo: '.' },
      { owner: 'acme', repo: 'app?x=1' },
      { owner: 'ac me', repo: 'app' },
    ]) {
      const refused = await w.app.request('/api/projects/TASK/git/repos', {
        method: 'POST',
        headers: w.as('admin'),
        body: { ...name, access_token: 'link-token', webhook_secret: 'hook-secret' },
      });
      assert.deepEqual(
        [refused.status, refused.data.error.message],
        [400, 'owner と repo には、英数字と「.」「_」「-」だけを使えます'],
        JSON.stringify(name)
      );
    }
    const packId = (w.sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
    const dotOwnerId = Number(
      w.sqlite
        .prepare("INSERT INTO github_repos (project_id, owner, repo, access_token) VALUES (?, '..', 'user', 'link-token')")
        .run(packId).lastInsertRowid
    );
    assert.equal((await read(dotOwnerId, 'pulls')).status, 400);
    assert.deepEqual(sent, []);

    for (const path of ['docs/./guide.md', 'docs/../README.md', '%2e%2e/user']) {
      assert.equal((await read(linked.data.repo.id, 'contents', path)).status, 200, path);
    }
    assert.deepEqual(sent, [
      { path: '/repos/acme/app/contents/docs/guide.md', authorization: 'Bearer link-token' },
      { path: '/repos/acme/app/contents/README.md', authorization: 'Bearer link-token' },
      { path: '/repos/acme/app/contents/%252e%252e/user', authorization: 'Bearer link-token' },
    ]);
  });
});

describe('a redirect from the GitHub API', () => {
  /** Answers each request with the next response in `answers`, and records where the token went. */
  function redirectingGithub(answers: Response[]): { url: string; authorization: string | null }[] {
    const sent: { url: string; authorization: string | null }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: requestUrl(input), authorization: requestHeaders(input, init).get('Authorization') });
      return answers.shift()!;
    }) as typeof fetch;
    return sent;
  }
  const redirect = (location: string) => new Response(null, { status: 301, headers: { Location: location } });
  const linkAndRead = async (answers: Response[]) => {
    const w = await workspace();
    const sent = redirectingGithub(answers);
    const linked = await w.app.request('/api/projects/TASK/git/repos', {
      method: 'POST',
      headers: w.as('admin'),
      body: { owner: 'acme', repo: 'renamed', access_token: 'link-token', webhook_secret: 'hook-secret' },
    });
    const res = await w.app.request(`/api/projects/TASK/git/repos/${linked.data.repo.id}/branches`, { headers: w.as('suzuki') });
    return { res, sent };
  };

  it('is followed with the token while it stays inside the GitHub API, as for a renamed repository', async () => {
    const { res, sent } = await linkAndRead([
      redirect('https://api.github.com/repositories/42/branches?per_page=50'),
      new Response('[{"name":"main"}]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ]);

    assert.deepEqual(res.data, { source: 'github', items: [{ name: 'main' }] });
    assert.deepEqual(sent, [
      { url: 'https://api.github.com/repos/acme/renamed/branches?per_page=50', authorization: 'Bearer link-token' },
      { url: 'https://api.github.com/repositories/42/branches?per_page=50', authorization: 'Bearer link-token' },
    ]);
  });

  it('is not followed to another host, so the token never leaves the GitHub API', async () => {
    const { res, sent } = await linkAndRead([redirect('https://attacker.example/collect'), new Response('[]', { status: 200 })]);

    assert.deepEqual(res.data, {
      source: 'error',
      github_error: 'GitHub API (301): GitHub API の外へのリダイレクトには従いません',
      items: [],
    });
    assert.deepEqual(
      sent.map((call) => call.url),
      ['https://api.github.com/repos/acme/renamed/branches?per_page=50']
    );
  });
});

describe('a JSON import', () => {
  it('records the importer as the author of every issue and comment unless a space administrator imports', async () => {
    const w = await workspace();
    const adminId = w.idOf('admin');
    const satoId = w.idOf('sato');
    const suzukiId = w.idOf('suzuki');
    const nameOf = (id: number) => (w.sqlite.prepare('SELECT name FROM users WHERE id = ?').get(id) as { name: string }).name;
    const bundle = (projectKey: string) => ({
      project: { project_key: projectKey, name: 'imported' },
      users: [
        { ref: 'a', name: 'x' },
        { ref: 'e', name: 'by email', email: 'sato@tasklog.example' },
      ],
      user_links: { a: adminId },
      issues: [
        {
          key_id: 1,
          summary: '承認',
          created_by_ref: 'e',
          assignee_ref: 'a',
          comments: [
            { content: '紐付けで指定', author_ref: 'a' },
            { content: 'メールアドレスで一致', author_ref: 'e' },
            { content: '表示名で一致', author: nameOf(satoId) },
          ],
        },
      ],
    });
    const recorded = (issueKey: string) => {
      const issue = w.sqlite.prepare('SELECT id, created_by, assignee_id FROM issues WHERE issue_key = ?').get(issueKey) as {
        id: number;
        created_by: number;
        assignee_id: number | null;
      };
      const comments = w.sqlite.prepare('SELECT created_by FROM issue_comments WHERE issue_id = ? ORDER BY id').all(issue.id) as {
        created_by: number;
      }[];
      return { creator: issue.created_by, assignee: issue.assignee_id, commentAuthors: comments.map((row) => row.created_by) };
    };

    const byMember = await w.app.request('/api/migration/json/import', { method: 'POST', headers: w.as('suzuki'), body: bundle('MEM') });
    assert.equal(byMember.status, 201);
    assert.deepEqual(recorded('MEM-1'), { creator: suzukiId, assignee: adminId, commentAuthors: [suzukiId, suzukiId, suzukiId] });

    const byAdmin = await w.app.request('/api/migration/json/import', { method: 'POST', headers: w.as('admin'), body: bundle('ADM') });
    assert.equal(byAdmin.status, 201);
    assert.deepEqual(recorded('ADM-1'), { creator: satoId, assignee: adminId, commentAuthors: [adminId, satoId, satoId] });
  });
});

describe('a space guest', () => {
  it('acts as a project member even where the stored role is administrator', async () => {
    const w = await workspace();
    const packId = (w.sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
    w.sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'admin')").run(packId, w.guestId);

    const guest = { 'X-API-Key': issueApiKey(w.sqlite, w.guestId) };
    const add = await w.app.request('/api/projects/TASK/members', { method: 'POST', headers: guest, body: { user_id: w.idOf('tanaka') } });
    assert.equal(add.status, 403);
    assert.equal(add.data.error.code, 'FORBIDDEN');
    const list = await w.app.request('/api/projects', { headers: guest });
    assert.deepEqual(
      list.data.projects.map((p: { project_key: string; my_role: string }) => [p.project_key, p.my_role]),
      [['TASK', 'member']]
    );
    for (const path of ['/api/projects/TASK', '/api/projects/TASK/home']) {
      const shown = await w.app.request(path, { headers: w.as('admin') });
      const guestRow = shown.data.members.find((m: { id: number }) => m.id === w.guestId);
      assert.equal(guestRow.role, 'member', path);
    }
  });

  it('joins as a member through an import that names it project administrator, and stays one when made a space member', async () => {
    const w = await workspace();
    const imported = await w.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: w.as('suzuki'),
      body: {
        project: { project_key: 'IMP', name: 'imported' },
        users: [
          { ref: 'g', name: 'g', project_role: 'admin' },
          { ref: 't', name: 't', project_role: 'admin' },
        ],
        user_links: { g: w.guestId, t: w.idOf('tanaka') },
      },
    });
    assert.equal(imported.status, 201);
    assert.deepEqual([w.projectRoleOf('IMP', w.guestId), w.projectRoleOf('IMP', w.idOf('tanaka'))], ['member', 'admin']);

    const promoted = await w.app.request(`/api/org/users/${w.guestId}`, {
      method: 'PATCH',
      headers: w.as('admin'),
      body: { role: 'member' },
    });
    assert.equal(promoted.status, 200);
    const add = await w.app.request('/api/projects/IMP/members', {
      method: 'POST',
      headers: { 'X-API-Key': issueApiKey(w.sqlite, w.guestId) },
      body: { user_id: w.idOf('sato'), role: 'admin' },
    });
    assert.equal(add.status, 403);
  });

  it('loses project administration when a project administrator is made a guest, and does not get it back as a member again', async () => {
    const w = await workspace();
    const suzuki = w.as('suzuki');
    const project = await w.app.request('/api/projects', { method: 'POST', headers: suzuki, body: { name: 'side', project_key: 'SIDE' } });
    assert.equal(project.status, 201);
    const setRole = (role: string) =>
      w.app.request(`/api/org/users/${w.idOf('suzuki')}`, { method: 'PATCH', headers: w.as('admin'), body: { role } });
    const addAdmin = () =>
      w.app.request('/api/projects/SIDE/members', { method: 'POST', headers: suzuki, body: { user_id: w.idOf('tanaka'), role: 'admin' } });

    assert.equal((await setRole('guest')).status, 200);
    assert.equal((await addAdmin()).status, 403);

    assert.equal((await setRole('member')).status, 200);
    assert.equal((await addAdmin()).status, 403);
    assert.equal(w.projectRoleOf('SIDE', w.idOf('tanaka')), null);
  });
});

describe('an issue template', () => {
  it('takes only an issue type of its own project and shows no name for one that is not', async () => {
    const w = await workspace();
    const webId = (w.sqlite.prepare("SELECT id FROM projects WHERE project_key = 'WEB'").get() as { id: number }).id;
    const packId = (w.sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
    const webType = (
      w.sqlite
        .prepare("INSERT INTO issue_types (project_id, name, color, display_order) VALUES (?, 'WEBの種別', '#123456', 99) RETURNING id")
        .get(webId) as {
        id: number;
      }
    ).id;

    const refused = await w.app.request('/api/projects/TASK/templates', {
      method: 'POST',
      headers: w.as('admin'),
      body: { name: 't', issue_type_id: webType },
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.data.error.message, '種別にはこのプロジェクトのものを指定してください');

    w.sqlite.prepare("INSERT INTO issue_templates (project_id, issue_type_id, name) VALUES (?, ?, '直接書いた行')").run(packId, webType);
    const list = await w.app.request('/api/projects/TASK/templates', { headers: w.as('suzuki') });
    const direct = list.data.templates.find((t: { name: string }) => t.name === '直接書いた行');
    assert.deepEqual([direct.issue_type_name, direct.issue_type_color], [null, null]);
  });
});

describe('a new account', () => {
  it('needs an email address, so it cannot take a string that is another user ID', async () => {
    const w = await workspace();
    const before = (w.sqlite.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;

    const signup = await w.app.request('/api/auth/register', {
      method: 'POST',
      body: { email: 'suzuki', name: '偽の鈴木', password: 'Tasklog-12345' },
    });
    assert.equal(signup.status, 400);
    assert.equal(signup.data.error.message, 'メールアドレスの形式が正しくありません');
    const byAdmin = await w.app.request('/api/users', {
      method: 'POST',
      headers: w.as('admin'),
      body: { email: 'suzuki', name: '偽の鈴木', password: 'Tasklog-12345' },
    });
    assert.equal(byAdmin.status, 400);
    assert.equal(byAdmin.data.error.message, 'メールアドレスの形式が正しくありません');
    const byImport = await w.app.request('/api/migration/json/import', {
      method: 'POST',
      headers: w.as('admin'),
      body: { project: { project_key: 'IMP', name: 'imported' }, users: [{ ref: 'x', name: '偽の鈴木', email: 'suzuki' }] },
    });
    assert.equal(byImport.status, 201);

    assert.equal((w.sqlite.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, before);
  });
});
