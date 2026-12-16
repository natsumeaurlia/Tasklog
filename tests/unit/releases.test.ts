import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as releaseRoute from '../../routes/api/projects/[key]/releases/[id].ts';
import * as releasesRoute from '../../routes/api/projects/[key]/releases/index.ts';
import * as hookRoute from '../../routes/api/webhooks/github.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const path = '/api/projects/TASK/releases';
const secret = 'release-fixture';
const repository = { full_name: 'tasklog-demo/tasklog' };
const published = {
  id: 21,
  tag_name: 'v3.3.1',
  draft: false,
  prerelease: false,
  published_at: '2025-06-03T12:00:00Z',
  body: '* feat: search ([#71](https://github.com/tasklog-demo/tasklog/pull/71))\nhttps://github.com/tasklog-demo/tasklog/compare/v3.3.0...v3.3.1',
};

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, GITHUB_WEBHOOK_SECRET: secret } as unknown as Env, {
    '/api/projects/:key/releases': releasesRoute,
    '/api/projects/:key/releases/:id': releaseRoute,
    '/api/projects/:key/home': homeRoute,
    '/api/issues/:key': issueRoute,
    '/api/webhooks/github': hookRoute,
  });
  sqlite.exec(`UPDATE projects SET chart_enabled=1 WHERE id=1;
    INSERT INTO milestones(id,project_id,name,start_date,release_due_date)
      VALUES(800,1,'3.3','2025-06-01','2025-06-05'),(801,1,'3.4','2025-06-01','2025-06-15'),(802,2,'3.3','2025-06-01','2025-06-15');
    INSERT INTO issues(project_id,key_id,issue_key,summary,milestone_id,status_id,created_at) VALUES
      (1,901,'TASK-901','Closed later',800,4,'2025-06-01 10:00:00'),
      (1,902,'TASK-902','Reopened',800,1,'2025-06-01 10:00:00'),
      (1,903,'TASK-903','Moved out',801,1,'2025-06-02 10:00:00'),
      (1,904,'TASK-904','Moved in',800,1,'2025-06-02 11:00:00'),
      (1,905,'TASK-905','Created later',800,1,'2025-06-03 12:00:01'),
      (1,906,'TASK-906','Early',801,4,'2025-06-01 10:00:00');`);
  const log = (key: number, at: string, change: object) =>
    sqlite
      .prepare('INSERT INTO issue_comments (issue_id, created_at, change_log_json) SELECT id,?,? FROM issues WHERE issue_key=?')
      .run('2025-06-' + at, JSON.stringify([change]), 'TASK-' + key);
  log(901, '03 12:01:00', { field: 'status_id', old_id: 1, new_id: 4 });
  log(902, '02 14:00:00', { field: 'status_id', old: '未対応', new: '完了' });
  log(902, '04 10:00:00', { field: 'status_id', old: '完了', new: '未対応' });
  log(903, '04 11:00:00', { field: 'milestone_id', old_id: 800, new_id: 801, old: '旧名' });
  log(904, '04 11:00:00', { field: 'milestone_id', old: '3.4', new: '3.3' });
  const call = (url: string, method = 'GET', body?: unknown, handle = 'admin') =>
    app.request(url, { method, body, headers: { 'X-API-Key': seededApiKey(sqlite, handle) } });
  const deliver = (event: string, payload: object, key = secret) => {
    const body = { repository, ...payload };
    return app.request('/api/webhooks/github', {
      method: 'POST',
      body,
      headers: {
        'X-GitHub-Event': event,
        'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', key).update(JSON.stringify(body)).digest('hex'),
      },
    });
  };
  const merge = (number: number, body: string) =>
    deliver('pull_request', {
      action: 'edited',
      pull_request: { number, title: 'fix: improve search', body, state: 'closed', merged: true, base: { ref: 'main' } },
    });
  return { sqlite, call, deliver, merge };
}

async function withGithub(reply: (url: URL) => Response, run: () => Promise<void>) {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      reply(new URL(input instanceof Request ? input.url : String(input)))) as typeof fetch;
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

describe('project releases', () => {
  it('freezes the scope and open list at the publication second and returns current progress separately', async () => {
    const { call, sqlite } = await workspace();
    const body = { tag: 'v3.3.1', published_at: '2025-06-03T21:00:00+09:00', issue_keys: 'TASK-901, TASK-906、task-901' };
    const result = await call(path, 'POST', body);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    const { id, milestone_id } = result.data.release;
    assert.equal(milestone_id, 800);
    assert.equal((await call(path, 'POST', body)).status, 409);
    const { snapshot, current, issues, release } = (await call(path + '/' + id)).data;
    assert.equal(release.published_at, '2025-06-03 12:00:00');
    assert.deepEqual([snapshot.total, snapshot.closed, snapshot.remaining], [3, 1, 2]);
    assert.deepEqual(snapshot.series, [
      { date: '2025-06-01', remaining: 2 },
      { date: '2025-06-02', remaining: 2 },
      { date: '2025-06-03', remaining: 2 },
    ]);
    assert.deepEqual(
      snapshot.open_issues.map((i: { issue_key: string }) => i.issue_key),
      ['TASK-901', 'TASK-903']
    );
    assert.deepEqual([current.total, current.closed, current.remaining], [4, 1, 3]);
    assert.deepEqual(
      issues.map((i: { issue_key: string; planned: boolean }) => [i.issue_key, i.planned]),
      [
        ['TASK-901', true],
        ['TASK-906', false],
      ]
    );
    sqlite.exec("UPDATE issues SET status_id=4 WHERE issue_key='TASK-902'");
    const changed = (await call(path + '/' + id)).data;
    assert.equal(changed.current.remaining, 2);
    assert.deepEqual(changed.snapshot, snapshot);
    const home = (await call('/api/projects/TASK/home?milestoneId=800')).data;
    assert.equal(home.burndown.milestone.id, 800);
    assert.equal(home.releases[0].remaining, 2);
    const issue = (await call('/api/issues/TASK-906')).data;
    assert.equal(issue.issue.milestone_id, 801);
    assert.equal(issue.releases[0].tag, body.tag);
  });

  it('rejects foreign keys and invalid dates, allows an explicit plan or none and never changes the issue', async () => {
    const { call, sqlite } = await workspace();
    for (const invalid of [
      { tag: '../dev' },
      { tag: 'ok', issue_keys: 'TASK-901, WEB-1' },
      { tag: 'ok', milestone_id: 802 },
      { tag: 'ok', issue_keys: 'TASK-999999' },
      { tag: 'ok', published_at: '2025-02-30T12:00:00Z' },
      { tag: 'ok', published_at: '2099-01-01T00:00:00Z' },
    ]) {
      assert.equal((await call(path, 'POST', invalid)).status, 400, JSON.stringify(invalid));
    }
    assert.deepEqual((await call(path)).data.releases, []);
    sqlite.exec("INSERT INTO milestones(project_id,name) VALUES(1,'v3.3')");
    const ambiguous = await call(path, 'POST', { tag: 'v3.3.2', issue_keys: 'TASK-904' });
    const { id, milestone_id } = ambiguous.data.release;
    assert.equal(milestone_id, null);
    const url = path + '/' + id;
    assert.equal((await call(url, 'PATCH', { milestone_id: 802 })).status, 400);
    assert.equal((await call(url, 'PATCH', { milestone_id: 801 })).status, 200);
    assert.equal((await call(url)).data.snapshot.milestone.id, 801);
    assert.equal((await call(url, 'PATCH', { milestone_id: 0 })).status, 200);
    assert.equal((await call(url)).data.snapshot, null);
    assert.equal((await call('/api/projects/WEB/releases/' + id)).status, 404);
    assert.equal((await call(url, 'DELETE')).status, 200);
    assert.equal((await call(url)).status, 404);
    const issue = (await call('/api/issues/TASK-904')).data;
    assert.equal(issue.issue.milestone_id, 800);
    assert.equal(issue.issue.status_id, 1);
    assert.deepEqual(issue.releases, []);
  });

  it('restricts writes to project admins and hides release data from guests on every surface', async () => {
    const { sqlite, call } = await workspace();
    const created = await call(path, 'POST', { tag: 'v3.3', issue_keys: 'TASK-902' });
    const url = path + '/' + created.data.release.id;
    const member = (url: string, method = 'GET', body?: unknown) => call(url, method, body, 'sato');
    assert.equal((await member(path)).data.can_manage, false);
    assert.equal((await member(url)).status, 200);
    assert.equal((await member(path, 'POST', { tag: 'v3.3.1' })).status, 403);
    assert.equal((await member(url, 'PATCH', { milestone_id: 0 })).status, 403);
    assert.equal((await member(url, 'DELETE')).status, 403);
    sqlite.exec("UPDATE project_members SET role='guest' WHERE project_id=1 AND user_id=(SELECT id FROM users WHERE user_id='sato')");
    assert.equal((await member(path)).status, 403);
    assert.equal((await member(url)).status, 403);
    for (const page of ['/api/issues/TASK-902', '/api/projects/TASK/home']) {
      const result = await member(page);
      assert.equal(result.status, 200);
      assert.equal(result.data.releases, undefined);
    }
  });

  it('accepts signed stable publications once and resolves merged PR links added or corrected after publication', async () => {
    const { deliver, merge, call, sqlite } = await workspace();
    const send = (release: object, action = 'published', key = secret) => deliver('release', { action, release }, key);
    assert.equal((await send(published, 'published', 'wrong')).status, 401);
    assert.equal((await send(published, 'edited')).data.processed, 0);
    for (const flags of [{ prerelease: true }, { draft: true }, { published_at: null }])
      assert.equal((await send({ ...published, ...flags })).data.processed, 0);
    await merge(71, 'TASK-903');
    const requests: string[] = [];
    await withGithub(
      (url) => {
        requests.push(url.href);
        if (url.pathname.endsWith('/pulls/72'))
          return Response.json({ number: 72, title: 'fix: filter', merged_at: '2025-06-03T10:00:00Z', body: 'Closes TASK-904' });
        return Response.json({
          status: 'ahead',
          total_commits: 2,
          commits: [{ commit: { message: 'fix: filter (#72)' } }, { commit: { message: 'feat: TASK-906' } }],
        });
      },
      async () => {
        assert.equal((await send(published)).data.processed, 1);
        assert.equal((await send(published)).data.processed, 0);
      }
    );
    assert.deepEqual(requests, [
      'https://api.github.com/repos/tasklog-demo/tasklog/compare/v3.3.0...v3.3.1?per_page=100&page=1',
      'https://api.github.com/repos/tasklog-demo/tasklog/pulls/72',
    ]);
    const url = path + '/' + (await call(path)).data.releases[0].id;
    const keys = async () => (await call(url)).data.issues.map((i: { issue_key: string }) => i.issue_key);
    assert.deepEqual(await keys(), ['TASK-903', 'TASK-904', 'TASK-906']);
    assert.equal((await call('/api/issues/TASK-904')).data.releases.length, 1);
    await merge(71, 'TASK-901');
    await merge(72, 'TASK-902');
    assert.deepEqual(await keys(), ['TASK-901', 'TASK-902', 'TASK-906']);
    assert.deepEqual((await call('/api/issues/TASK-904')).data.releases, []);
    assert.equal((await call('/api/issues/TASK-902')).data.releases.length, 1);
    await merge(72, 'TASK-901');
    assert.deepEqual(await keys(), ['TASK-901', 'TASK-906']);
    assert.deepEqual((await call('/api/issues/TASK-902')).data.releases, []);
    assert.equal((await call('/api/issues/TASK-902')).data.issue.status_id, 1);
    sqlite.exec('UPDATE projects SET git_enabled=0 WHERE id=1');
    assert.equal((await call(url)).status, 404);
    assert.deepEqual((await call(path)).data.releases, []);
    assert.deepEqual((await call('/api/issues/TASK-901')).data.releases, []);
    assert.equal((await call(path, 'POST', { tag: 'manual', milestone_id: 0 })).status, 201);
  });

  it('imports a tag from a project repository and keeps its notes when comparison is unavailable', async () => {
    const { call } = await workspace();
    const requests: string[] = [];
    await withGithub(
      (url) => {
        requests.push(url.pathname);
        if (url.pathname.endsWith('/pulls/71'))
          return Response.json({ number: 71, title: 'feat: search', merged_at: '2025-06-01T03:00:00Z', body: 'Closes TASK-902' });
        return url.pathname.includes('/compare/') ? new Response(null, { status: 403 }) : Response.json(published);
      },
      async () => {
        assert.equal((await call(path, 'POST', { tag: published.tag_name, repo_id: 45 })).status, 404);
        assert.equal((await call(path, 'POST', { tag: published.tag_name, repo_id: 1, notes: 'ignore' })).status, 400);
        const created = await call(path, 'POST', { tag: published.tag_name, repo_id: 1 });
        assert.equal(created.status, 201);
        const detail = (await call(path + '/' + created.data.release.id)).data;
        assert.equal(detail.release.coverage, 'notes');
        assert.equal(detail.pulls.length, 1);
        assert.equal(detail.pulls[0].number, 71);
        assert.equal(detail.issues[0].issue_key, 'TASK-902');
      }
    );
    assert.deepEqual(requests, [
      '/repos/tasklog-demo/tasklog/releases/tags/v3.3.1',
      '/repos/tasklog-demo/tasklog/compare/v3.3.0...v3.3.1',
      '/repos/tasklog-demo/tasklog/pulls/71',
    ]);
  });
  it('uses batched PR metadata and includes only proven merges into the parent branch', async () => {
    const { call, deliver } = await workspace();
    const requests: string[] = [];
    const head = 'a'.repeat(40);
    const commit = 'b'.repeat(40);
    const unrelated = 'c'.repeat(40);
    await withGithub(
      (url) => {
        requests.push(url.pathname);
        if (url.pathname.endsWith('/pulls')) {
          const merged = { merged_at: '2025-06-02T12:00:00Z', base: { ref: 'feature' }, title: 'fix: part' };
          return Response.json([
            { ...merged, number: 71, title: 'feat: feature', base: { ref: 'main' }, head: { ref: 'feature', sha: head }, body: 'TASK-901' },
            { ...merged, number: 72, merge_commit_sha: commit, body: 'TASK-902' },
            { ...merged, number: 73, merge_commit_sha: unrelated, body: 'TASK-903' },
            { ...merged, number: 74, base: { ref: 'another' }, merge_commit_sha: commit, body: 'TASK-904' },
          ]);
        }
        if (url.pathname.endsWith(commit + '...' + head)) return Response.json({ status: 'ahead' });
        if (url.pathname.endsWith(unrelated + '...' + head)) return Response.json({ status: 'diverged' });
        return Response.json({
          status: 'ahead',
          total_commits: 1,
          commits: [{ commit: { message: 'feat: feature (#71)\n\nIncludes #72, see #73 and #74.' } }],
        });
      },
      async () => {
        const result = await deliver('release', {
          action: 'published',
          release: { ...published, body: published.body + '\nhttps://github.com/foreign/repo/pull/77' },
        });
        assert.equal(result.data.processed, 1);
      }
    );
    assert.equal(requests.length, 4);
    assert.equal(requests.filter((p) => p.endsWith('/pulls')).length, 1);
    const saved = (await call(path)).data.releases[0];
    const detail = (await call(path + '/' + saved.id)).data;
    assert.equal(saved.coverage, 'compare');
    assert.deepEqual(
      detail.pulls.map((p: { number: number }) => p.number),
      [71, 72]
    );
    assert.deepEqual(
      detail.issues.map((i: { issue_key: string }) => i.issue_key),
      ['TASK-901', 'TASK-902']
    );
  });

  it('keeps separate patch publications, prefers an exact version and looks up markers within the selected milestone', async () => {
    const { call, sqlite } = await workspace();
    sqlite.exec("INSERT INTO milestones(id,project_id,name) VALUES(803,1,'3.3.1')");
    const stamp = '2025-06-03T12:00:00Z';
    const exact = await call(path, 'POST', { tag: 'v3.3.1', published_at: stamp });
    assert.equal(exact.data.release.milestone_id, 803);
    for (const tag of ['v3.3.0', 'v3.3.2']) {
      const item = await call(path, 'POST', { tag, published_at: stamp, issue_keys: 'TASK-901' });
      assert.equal(item.data.release.milestone_id, 800);
    }
    sqlite.exec(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<51)
      INSERT INTO project_releases(id,project_id,tag,published_at,milestone_id,coverage)
      SELECT 'id-'||n,1,'other-'||n,'2025-06-05 12:00:00',801,'manual' FROM numbers`);
    const first = (await call(path)).data;
    assert.equal(first.releases.length, 50);
    assert.equal(first.has_more, true);
    const next = (await call(path + '?offset=50')).data;
    assert.equal(next.releases.length, 4);
    assert.equal(next.has_more, false);
    const home = (await call('/api/projects/TASK/home?milestoneId=800')).data;
    assert.deepEqual(home.releases.map((r: { tag: string }) => r.tag).sort(), ['v3.3.0', 'v3.3.2']);
    assert.equal((await call('/api/issues/TASK-901')).data.releases.length, 2);
  });
});
