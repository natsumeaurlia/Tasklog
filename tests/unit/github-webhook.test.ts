import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as gitRepoRoute from '../../routes/api/projects/[key]/git/repos/[id]/index.ts';
import * as gitReposRoute from '../../routes/api/projects/[key]/git/repos/index.ts';
import * as githubHookRoute from '../../routes/api/webhooks/github.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp, type RouteApp } from '../helpers/route-app.ts';

const REPO = 'tasklog-demo/tasklog';
const BAD_SIGNATURE = { error: { code: 'ERROR', message: 'Invalid webhook signature' } };
const SECRET_REQUIRED = {
  error: {
    code: 'ERROR',
    message: 'Webhook Secret を入力してください（省略できるのは、GITHUB_WEBHOOK_SECRET を設定した環境のスペース管理者だけです）',
  },
};

/** The demo space: TASK links tasklog-demo/tasklog with no secret as a space administrator's link, WEB links nothing, and only `admin` is a space administrator. */
async function workspace(env: { GITHUB_WEBHOOK_SECRET?: string } = {}) {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, ...env } as unknown as Env, {
    '/api/projects/:key/git/repos': gitReposRoute,
    '/api/projects/:key/git/repos/:id': gitRepoRoute,
    '/api/webhooks/github': githubHookRoute,
  });
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const link = (projectKey: string, handle: string, body: Record<string, unknown>) =>
    app.request(`/api/projects/${projectKey}/git/repos`, { method: 'POST', headers: as(handle), body });
  const links = (projectKey: string) =>
    sqlite
      .prepare(
        `SELECT r.owner, r.repo, r.webhook_secret FROM github_repos r JOIN projects p ON p.id = r.project_id
          WHERE p.project_key = ? ORDER BY r.id`
      )
      .all(projectKey)
      .map((row) => ({ ...row }));
  const received = () =>
    sqlite
      .prepare(
        `SELECT p.project_key || ': ' || e.title AS line FROM github_events e JOIN projects p ON p.id = e.project_id
          WHERE e.author = 'hook-test' ORDER BY e.id`
      )
      .all()
      .map((row) => row.line);
  const statusOf = (issueKey: string) =>
    (
      sqlite.prepare('SELECT s.name FROM issues i JOIN statuses s ON s.id = i.status_id WHERE i.issue_key = ?').get(issueKey) as {
        name: string;
      }
    ).name;
  return { app, sqlite, link, links, received, statusOf };
}

function deliver(app: RouteApp, event: 'push' | 'pull_request', body: unknown, secret?: string) {
  const headers: Record<string, string> = { 'X-GitHub-Event': event };
  // The route app sends JSON.stringify(body), so this signs the bytes the receiver reads.
  if (secret) headers['X-Hub-Signature-256'] = `sha256=${crypto.createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex')}`;
  return app.request('/api/webhooks/github', { method: 'POST', headers, body });
}

const push = (message: string, repo = REPO) => ({
  ref: 'refs/heads/main',
  repository: { full_name: repo },
  commits: [{ id: 'a'.repeat(40), message, author: { name: 'hook-test' } }],
});

const mergedPullRequest = (number: number, base: string) => ({
  action: 'closed',
  repository: { full_name: REPO },
  pull_request: {
    number,
    title: 'fixes TASK-3',
    state: 'closed',
    merged: true,
    base: { ref: base },
    head: { ref: 'topic', sha: 'b'.repeat(40) },
    user: { login: 'hook-test' },
  },
});

it('rejects duplicate repository links in the same project regardless of case', async () => {
  const { link, links } = await workspace({ GITHUB_WEBHOOK_SECRET: 'deploy-secret' });
  const original = links('TASK');
  for (const body of [{ owner: 'tasklog-demo', repo: 'tasklog' }, { full_name: REPO.toUpperCase() }]) {
    const res = await link('TASK', 'admin', body);
    assert.equal(res.status, 409);
    assert.equal(res.data.error.code, 'CONFLICT');
  }
  assert.deepEqual(links('TASK'), original);
});

describe('linking a GitHub repository without its own webhook secret', () => {
  it('is refused for a project administrator, so the deployment-wide secret cannot bring them the events of another project', async () => {
    const { app, sqlite, link, links, received } = await workspace({ GITHUB_WEBHOOK_SECRET: 'deploy-secret' });
    sqlite.exec(
      `UPDATE project_members SET role = 'admin'
        WHERE user_id = (SELECT id FROM users WHERE user_id = 'sato') AND project_id = (SELECT id FROM projects WHERE project_key = 'WEB')`
    );

    const none = await link('WEB', 'sato', { owner: 'tasklog-demo', repo: 'tasklog' });
    assert.deepEqual([none.status, none.data], [400, SECRET_REQUIRED]);
    const blank = await link('WEB', 'sato', { owner: 'tasklog-demo', repo: 'tasklog', webhook_secret: '   ' });
    assert.deepEqual([blank.status, blank.data], [400, SECRET_REQUIRED]);
    assert.deepEqual(links('WEB'), []);

    const own = await link('WEB', 'sato', { owner: 'tasklog-demo', repo: 'tasklog', webhook_secret: ' web-secret ' });
    assert.equal(own.status, 201);
    assert.deepEqual(links('WEB'), [{ owner: 'tasklog-demo', repo: 'tasklog', webhook_secret: 'web-secret' }]);

    const res = await deliver(app, 'push', push('private commit'), 'deploy-secret');
    assert.deepEqual([res.status, res.data], [200, { ok: true, processed: 1 }]);
    assert.deepEqual(received(), ['TASK: private commit']);
  });

  it('is allowed for a space administrator, and only where the deployment-wide secret is set', async () => {
    const withSecret = await workspace({ GITHUB_WEBHOOK_SECRET: 'deploy-secret' });
    const linked = await withSecret.link('WEB', 'admin', { owner: 'acme', repo: 'site' });
    assert.equal(linked.status, 201);
    assert.deepEqual(withSecret.links('WEB'), [{ owner: 'acme', repo: 'site', webhook_secret: '' }]);
    const res = await deliver(withSecret.app, 'push', push('site commit', 'acme/site'), 'deploy-secret');
    assert.deepEqual([res.status, res.data], [200, { ok: true, processed: 1 }]);
    assert.deepEqual(withSecret.received(), ['WEB: site commit']);

    const withoutSecret = await workspace();
    const refused = await withoutSecret.link('WEB', 'admin', { owner: 'acme', repo: 'site' });
    assert.deepEqual([refused.status, refused.data], [400, SECRET_REQUIRED]);
    assert.deepEqual(withoutSecret.links('WEB'), []);
  });
});

describe('a GitHub delivery for a repository that two projects link with different secrets', () => {
  it('reaches the project whose secret signed it, and is refused only when no link verifies', async () => {
    const { app, sqlite, link, received } = await workspace();
    sqlite.exec("UPDATE github_repos SET webhook_secret = 'task-secret' WHERE owner = 'tasklog-demo'");
    assert.equal((await link('WEB', 'admin', { owner: 'tasklog-demo', repo: 'tasklog', webhook_secret: 'web-secret' })).status, 201);

    const toWeb = await deliver(app, 'push', push('for web'), 'web-secret');
    assert.deepEqual([toWeb.status, toWeb.data], [200, { ok: true, processed: 1 }]);
    assert.deepEqual(received(), ['WEB: for web']);

    const toPack = await deliver(app, 'push', push('for task'), 'task-secret');
    assert.deepEqual([toPack.status, toPack.data], [200, { ok: true, processed: 1 }]);
    assert.deepEqual(received(), ['WEB: for web', 'TASK: for task']);

    const toNobody = await deliver(app, 'push', push('for nobody'), 'other-secret');
    assert.deepEqual([toNobody.status, toNobody.data], [401, BAD_SIGNATURE]);
    assert.deepEqual(received(), ['WEB: for web', 'TASK: for task']);
  });
});

describe('a GitHub delivery that no secret verifies', () => {
  it('gets the same answer for a linked and an unlinked repository', async () => {
    const { app, sqlite, received } = await workspace({ GITHUB_WEBHOOK_SECRET: 'deploy-secret' });
    sqlite.exec("UPDATE github_repos SET webhook_secret = 'task-secret' WHERE owner = 'tasklog-demo'");
    for (const repo of [REPO, 'nobody/unlinked']) {
      const forged = await deliver(app, 'push', push('forged', repo), 'guess');
      assert.deepEqual([forged.status, forged.data], [401, BAD_SIGNATURE], repo);
      const unsigned = await deliver(app, 'push', push('unsigned', repo));
      assert.deepEqual([unsigned.status, unsigned.data], [401, BAD_SIGNATURE], repo);
    }
    assert.deepEqual(received(), []);

    const fromDeployment = await deliver(app, 'push', push('org-wide hook', 'nobody/unlinked'), 'deploy-secret');
    assert.deepEqual([fromDeployment.status, fromDeployment.data], [200, { ok: true, matched: 0 }]);
  });

  it('gets that answer too when the link has no secret and the deployment has none', async () => {
    const { app, received } = await workspace();
    for (const repo of [REPO, 'nobody/unlinked']) {
      const forged = await deliver(app, 'push', push('forged', repo), 'guess');
      assert.deepEqual([forged.status, forged.data], [401, BAD_SIGNATURE], repo);
      const unsigned = await deliver(app, 'push', push('unsigned', repo));
      assert.deepEqual([unsigned.status, unsigned.data], [401, BAD_SIGNATURE], repo);
    }
    assert.deepEqual(received(), []);
  });
});

describe('closing an issue from GitHub', () => {
  for (const table of ['issue_comments', 'activities']) {
    it(`rolls back a failed ${table} insert and records the change on retry`, async () => {
      const { app, sqlite, statusOf, received } = await workspace({ GITHUB_WEBHOOK_SECRET: 'deploy-secret' });
      const send = () => deliver(app, 'push', push('fixes TASK-3'), 'deploy-secret');
      const comments = sqlite.prepare("SELECT id, change_log_json FROM issue_comments WHERE content LIKE '%fixes TASK-3%'");
      sqlite.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
      assert.equal((await send()).status, 500);
      assert.equal(statusOf('TASK-3'), '処理中');
      assert.deepEqual(comments.all(), []);
      assert.deepEqual(received(), []);

      sqlite.exec('DROP TRIGGER fail_insert');
      assert.equal((await send()).status, 200);
      assert.equal(statusOf('TASK-3'), '完了');
      const rows = comments.all();
      assert.equal(rows.length, 1);
      assert.equal(JSON.parse(String(rows[0].change_log_json))[0].field, 'status_id');
      assert.ok(sqlite.prepare('SELECT 1 FROM activities WHERE type = 2 AND comment_id = ?').get(rows[0].id));
    });
  }
});

describe('a merged pull request', () => {
  it('closes the issues it names only when its base is the default branch of the link', async () => {
    const { app, sqlite, statusOf } = await workspace();
    sqlite.exec("UPDATE github_repos SET webhook_secret = 'task-secret', default_branch = 'main' WHERE owner = 'tasklog-demo'");
    const stored = (number: number) => ({
      ...sqlite
        .prepare('SELECT state, linked_issue_keys_json FROM github_events WHERE ref_number = ? AND author = ?')
        .get(number, 'hook-test'),
    });
    assert.equal(statusOf('TASK-3'), '処理中');

    const intoFeature = await deliver(app, 'pull_request', mergedPullRequest(901, 'feature/experimental'), 'task-secret');
    assert.deepEqual([intoFeature.status, intoFeature.data], [200, { ok: true, processed: 1 }]);
    assert.deepEqual(stored(901), { state: 'merged', linked_issue_keys_json: '["TASK-3"]' });
    assert.equal(statusOf('TASK-3'), '処理中');

    const intoMain = await deliver(app, 'pull_request', mergedPullRequest(902, 'main'), 'task-secret');
    assert.deepEqual([intoMain.status, intoMain.data], [200, { ok: true, processed: 1 }]);
    assert.equal(statusOf('TASK-3'), '完了');
  });

  it('ignores non-object JSON payloads such as null without throwing', async () => {
    const { app } = await workspace();
    const res = await app.request('/api/webhooks/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'push' },
      body: null,
    });
    assert.deepEqual([res.status, res.data], [200, { ok: true, ignored: true }]);
  });

  it('rejects non-string token fields on linked repo PATCH without clearing stored credentials', async () => {
    const { app, sqlite, link } = await workspace();
    const created = await link('TASK', 'admin', {
      owner: 'acme',
      repo: 'app',
      access_token: 'ghp_keep_me',
      webhook_secret: 'secret_keep_me',
    });
    assert.equal(created.status, 201);
    const id = created.data.repo.id as number;
    const asAdmin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };

    for (const body of [{ access_token: { bad: 1 } }, { webhook_secret: { bad: 1 } }]) {
      const res = await app.request(`/api/projects/TASK/git/repos/${id}`, { method: 'PATCH', headers: asAdmin, body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }

    const row = sqlite.prepare('SELECT access_token, webhook_secret FROM github_repos WHERE id = ?').get(id) as {
      access_token: string;
      webhook_secret: string;
    };
    assert.deepEqual({ ...row }, { access_token: 'ghp_keep_me', webhook_secret: 'secret_keep_me' });
  });
});

describe('a pull request delivery after the merge', () => {
  it('links the issues its text names but closes none of them', async () => {
    const { app, sqlite, statusOf } = await workspace();
    sqlite.exec("UPDATE github_repos SET webhook_secret = 'task-secret', default_branch = 'main' WHERE owner = 'tasklog-demo'");
    const edited = { ...mergedPullRequest(903, 'main'), action: 'edited' };
    const res = await deliver(app, 'pull_request', edited, 'task-secret');
    assert.deepEqual([res.status, res.data], [200, { ok: true, processed: 1 }]);
    const linked = sqlite.prepare('SELECT linked_issue_keys_json AS keys FROM github_events WHERE ref_number = 903').get();
    assert.deepEqual({ ...linked }, { keys: '["TASK-3"]' });
    assert.equal(statusOf('TASK-3'), '処理中');
  });
});
