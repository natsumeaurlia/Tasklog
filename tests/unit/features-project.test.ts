import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as reviewRoute from '../../routes/api/ai/review.ts';
import * as downloadRoute from '../../routes/api/attachments/[id]/download.ts';
import * as attachmentRoute from '../../routes/api/attachments/[id]/index.ts';
import * as ganttRoute from '../../routes/api/gantt.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as folderRoute from '../../routes/api/projects/[key]/files/folder.ts';
import * as filesRoute from '../../routes/api/projects/[key]/files/index.ts';
import * as uploadRoute from '../../routes/api/projects/[key]/files/upload.ts';
import * as gitResourceRoute from '../../routes/api/projects/[key]/git/repos/[id]/[resource].ts';
import * as gitReposRoute from '../../routes/api/projects/[key]/git/repos/index.ts';
import * as homeRoute from '../../routes/api/projects/[key]/home.ts';
import * as projectRoute from '../../routes/api/projects/[key]/index.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as membersRoute from '../../routes/api/projects/[key]/members/index.ts';
import * as templatesRoute from '../../routes/api/projects/[key]/templates/index.ts';
import * as wikiRoute from '../../routes/api/projects/[key]/wikis/[...wiki].ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import * as githubHookRoute from '../../routes/api/webhooks/github.ts';
import { parseBody } from '../../server/http.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const bucket = createMemoryBucket();
  const app = createRouteApp({ DB, STORAGE: bucket, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/ai/review': reviewRoute,
    '/api/attachments/:id': attachmentRoute,
    '/api/attachments/:id/download': downloadRoute,
    '/api/projects/:key/files/folder': folderRoute,
    '/api/gantt': ganttRoute,
    '/api/issues/:key': issueRoute,
    '/api/projects/:key': projectRoute,
    '/api/projects/:key/files': filesRoute,
    '/api/projects/:key/files/upload': uploadRoute,
    '/api/projects/:key/git/repos': gitReposRoute,
    '/api/projects/:key/git/repos/:id/:resource': gitResourceRoute,
    '/api/projects/:key/home': homeRoute,
    '/api/projects/:key/issues': issuesRoute,
    '/api/projects/:key/members': membersRoute,
    '/api/projects/:key/templates': templatesRoute,
    '/api/projects/:key/wikis': wikisRoute,
    '/api/projects/:key/wikis/:wiki{.+}': wikiRoute,
    '/api/webhooks/github': githubHookRoute,
  });
  const as = (handle: string) => {
    return { 'X-API-Key': seededApiKey(sqlite, handle) };
  };
  return { app, sqlite, bucket, as };
}

const file = (name: string, extra: Record<string, unknown> = {}) => ({
  filename: name,
  content_type: 'image/png',
  content_base64: Buffer.from('png-bytes').toString('base64'),
  ...extra,
});

describe('project feature switches', () => {
  it('turn off the wiki, shared files, Git and charts on the server, not only in the menu', async () => {
    const { app, as } = await workspace();
    const admin = as('admin');
    const off = await app.request('/api/projects/TASK', {
      method: 'PATCH',
      headers: admin,
      body: { wiki_enabled: false, files_enabled: false, git_enabled: false, chart_enabled: false },
    });
    assert.equal(off.status, 200);

    for (const path of ['/api/projects/TASK/wikis', '/api/projects/TASK/files', '/api/projects/TASK/git/repos']) {
      const res = await app.request(path, { headers: admin });
      assert.equal(res.status, 403, path);
      assert.equal(res.data.error.code, 'FEATURE_DISABLED');
    }
    const sharedUpload = await app.request('/api/projects/TASK/files/upload', { method: 'POST', headers: admin, body: file('a.png') });
    assert.equal(sharedUpload.status, 403);
    const issueAttachment = await app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: admin,
      body: file('a.png', { issue_id: 1 }),
    });
    assert.equal(issueAttachment.status, 201);

    const home = await app.request('/api/projects/TASK/home', { headers: admin });
    assert.equal(home.data.burndown, null);
    const gantt = await app.request('/api/gantt?projects=TASK,WEB', { headers: admin });
    assert.deepEqual([...new Set(gantt.data.issues.map((i: { project_key: string }) => i.project_key))], ['WEB']);
  });
});

describe('inline editor uploads', () => {
  it('stay out of the shared files and attach to the issue or wiki page saved with them', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');
    const fileActivities = () => (sqlite.prepare('SELECT COUNT(*) AS c FROM activities WHERE type = 8').get() as { c: number }).c;
    const before = fileActivities();

    const pasted = await app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: admin,
      body: file('paste.png', { inline: true }),
    });
    assert.equal(pasted.status, 201);
    assert.equal(pasted.data.attachment.is_shared_file, 0);
    assert.equal(fileActivities(), before);
    const shared = await app.request('/api/projects/TASK/files?folder=/', { headers: admin });
    assert.equal(
      shared.data.items.some((f: { filename: string }) => f.filename === 'paste.png'),
      false
    );

    const url = `/api/attachments/${pasted.data.attachment.id}/download`;
    const issue = await app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: admin,
      body: { summary: '画像つき', description: `![paste.png](${url})` },
    });
    const detail = await app.request(`/api/issues/${issue.data.issue.issue_key}`, { headers: admin });
    assert.deepEqual(
      detail.data.attachments.map((a: { filename: string }) => a.filename),
      ['paste.png']
    );

    const wikiImage = await app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: admin,
      body: file('wiki.png', { inline: true }),
    });
    await app.request('/api/projects/TASK/wikis', {
      method: 'POST',
      headers: admin,
      body: { name: '画像ページ', content: `![wiki.png](/api/attachments/${wikiImage.data.attachment.id}/download)` },
    });
    const page = await app.request(`/api/projects/TASK/wikis/${encodeURIComponent('画像ページ')}`, { headers: admin });
    assert.deepEqual(
      page.data.attachments.map((a: { filename: string }) => a.filename),
      ['wiki.png']
    );
  });

  it('refuse an issue of another project', async () => {
    const { app, sqlite, as } = await workspace();
    const webIssue = sqlite.prepare("SELECT id FROM issues WHERE issue_key = 'WEB-1'").get() as { id: number };
    const res = await app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: as('admin'),
      body: file('a.png', { issue_id: webIssue.id }),
    });
    assert.equal(res.status, 400);
  });

  it('rejects non-string folder or filename fields instead of moving shared files to root', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');

    const createdFolder = await app.request('/api/projects/TASK/files/folder', {
      method: 'POST',
      headers: admin,
      body: { name: 'docs', folder: '/' },
    });
    assert.equal(createdFolder.status, 201);

    const uploaded = await app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: admin,
      body: file('spec.png', { folder: '/docs' }),
    });
    assert.equal(uploaded.status, 201);
    const attId = uploaded.data.attachment.id as number;
    assert.equal(uploaded.data.attachment.folder_path, '/docs');

    for (const badFolder of [['sub'], { nested: true }, 123, true]) {
      const badPatch = await app.request(`/api/attachments/${attId}`, {
        method: 'PATCH',
        headers: admin,
        body: { folder_path: badFolder },
      });
      assert.equal(badPatch.status, 400);

      const badCreate = await app.request('/api/projects/TASK/files/folder', {
        method: 'POST',
        headers: admin,
        body: { name: 'bad', folder: badFolder },
      });
      assert.equal(badCreate.status, 400);

      const badUpload = await app.request('/api/projects/TASK/files/upload', {
        method: 'POST',
        headers: admin,
        body: file('bad.png', { folder: badFolder }),
      });
      assert.equal(badUpload.status, 400);
    }

    for (const badName of [['spec.png'], { name: 'x' }, null, 42]) {
      const badRename = await app.request(`/api/attachments/${attId}`, {
        method: 'PATCH',
        headers: admin,
        body: { filename: badName },
      });
      assert.equal(badRename.status, 400);
    }

    const row = sqlite.prepare('SELECT filename, folder_path FROM attachments WHERE id = ?').get(attId) as {
      filename: string;
      folder_path: string;
    };
    assert.deepEqual({ ...row }, { filename: 'spec.png', folder_path: '/docs' });
  });
});

describe('burndown chart', () => {
  it('draws the open issues of the running milestone per day from the recorded status changes', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');
    const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
    sqlite.exec('UPDATE milestones SET release_due_date = start_date');
    const ms = sqlite
      .prepare("INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (1, 'スプリント', ?, ?) RETURNING id")
      .get(day(-2), day(5)) as { id: number };
    sqlite.prepare('UPDATE issues SET milestone_id = NULL').run();
    const keys: string[] = [];
    for (const summary of ['一', '二', '三']) {
      const res = await app.request('/api/projects/TASK/issues', {
        method: 'POST',
        headers: admin,
        body: { summary, milestone_id: ms.id },
      });
      keys.push(res.data.issue.issue_key);
    }
    sqlite.prepare('UPDATE issues SET created_at = ? WHERE milestone_id = ?').run(`${day(-2)} 09:00:00`, ms.id);
    const closed = sqlite.prepare("SELECT id FROM statuses WHERE project_id = 1 AND name = '完了'").get() as { id: number };
    await app.request(`/api/issues/${keys[0]}`, { method: 'PATCH', headers: admin, body: { status_id: closed.id } });
    sqlite
      .prepare(
        "UPDATE issue_comments SET created_at = ? WHERE issue_id = (SELECT id FROM issues WHERE issue_key = ?) AND change_log_json LIKE '%status_id%'"
      )
      .run(`${day(-1)} 10:00:00`, keys[0]);

    const home = await app.request('/api/projects/TASK/home', { headers: admin });
    const { burndown } = home.data;
    assert.equal(burndown.milestone.name, 'スプリント');
    assert.deepEqual([burndown.total, burndown.remaining, burndown.closed], [3, 2, 1]);
    assert.deepEqual(burndown.series, [
      { date: day(-2), remaining: 3 },
      { date: day(-1), remaining: 2 },
      { date: day(0), remaining: 2 },
    ]);
  });
});

describe('GitHub auto-close', () => {
  it('closes only from the default branch and logs the real status names, an activity and the webhook event', async () => {
    const { app, sqlite } = await workspace();
    sqlite.exec("UPDATE github_repos SET webhook_secret = 'hook-secret', default_branch = 'main' WHERE owner = 'tasklog-demo'");
    const issue = sqlite
      .prepare(
        "SELECT i.issue_key, i.status_id, s.name AS status FROM issues i JOIN statuses s ON s.id = i.status_id WHERE i.issue_key = 'TASK-3'"
      )
      .get() as { issue_key: string; status_id: number; status: string };
    assert.notEqual(issue.status, '完了');
    const push = async (ref: string) => {
      const body = JSON.stringify({
        ref,
        repository: { full_name: 'tasklog-demo/tasklog' },
        commits: [
          { id: crypto.randomUUID().replaceAll('-', ''), message: `fix: done (fixes ${issue.issue_key})`, author: { name: 'dev' } },
        ],
      });
      const sig = 'sha256=' + crypto.createHmac('sha256', 'hook-secret').update(body).digest('hex');
      const res = await fetchRoute(app, body, sig);
      assert.equal(res.status, 200);
    };
    const status = () =>
      (
        sqlite.prepare("SELECT s.name FROM issues i JOIN statuses s ON s.id = i.status_id WHERE i.issue_key = 'TASK-3'").get() as {
          name: string;
        }
      ).name;

    await push('refs/heads/feature/x');
    assert.equal(status(), issue.status);
    await push('refs/heads/main');
    assert.equal(status(), '完了');
    const log = sqlite
      .prepare(
        "SELECT change_log_json FROM issue_comments WHERE issue_id = (SELECT id FROM issues WHERE issue_key = 'TASK-3') AND change_log_json != '[]'"
      )
      .all() as { change_log_json: string }[];
    const closedId = (sqlite.prepare("SELECT status_id FROM issues WHERE issue_key = 'TASK-3'").get() as { status_id: number }).status_id;
    assert.deepEqual(JSON.parse(log.at(-1)!.change_log_json), [
      { field: 'status_id', label: '状態', old: issue.status, new: '完了', old_id: issue.status_id, new_id: closedId },
    ]);
    const activity = sqlite.prepare("SELECT COUNT(*) AS c FROM activities WHERE type = 2 AND content_json LIKE '%TASK-3%'").get() as {
      c: number;
    };
    assert.equal(activity.c, 1);
  });
});

describe('GitHub webhook without a secret', () => {
  it('is refused, so an unsigned push cannot close an issue', async () => {
    const { app, sqlite } = await workspace();
    sqlite.exec("UPDATE github_repos SET webhook_secret = '', default_branch = 'main' WHERE owner = 'tasklog-demo'");
    const before = sqlite.prepare("SELECT status_id FROM issues WHERE issue_key = 'TASK-3'").get() as { status_id: number };
    const res = await app.request('/api/webhooks/github', {
      method: 'POST',
      headers: { 'X-GitHub-Event': 'push' },
      body: {
        ref: 'refs/heads/main',
        repository: { full_name: 'tasklog-demo/tasklog' },
        commits: [{ id: 'f'.repeat(40), message: 'fixes TASK-3', author: { name: 'someone' } }],
      },
    });
    assert.equal(res.status, 401);
    const after = sqlite.prepare("SELECT status_id FROM issues WHERE issue_key = 'TASK-3'").get() as { status_id: number };
    assert.equal(after.status_id, before.status_id);
  });
});

describe('Git pull requests from the received events', () => {
  it('follow the open, closed and all tabs when GitHub cannot be reached', async () => {
    const { app, sqlite, as } = await workspace();
    const repo = sqlite.prepare("SELECT id, project_id FROM github_repos WHERE owner = 'tasklog-demo'").get() as {
      id: number;
      project_id: number;
    };
    sqlite.prepare("DELETE FROM github_events WHERE repo_id = ? AND event_type = 'pull_request'").run(repo.id);
    for (const [n, state] of [
      [1, 'open'],
      [2, 'closed'],
      [3, 'merged'],
    ] as const) {
      sqlite
        .prepare(
          "INSERT INTO github_events (project_id, repo_id, event_type, ref_number, title, state, linked_issue_keys_json) VALUES (?, ?, 'pull_request', ?, ?, ?, '[]')"
        )
        .run(repo.project_id, repo.id, n, `PR ${n}`, state);
    }
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('rate limited', { status: 403 })) as unknown as typeof fetch;
    try {
      const pulls = async (state: string) => {
        const res = await app.request(`/api/projects/TASK/git/repos/${repo.id}/pulls?state=${state}`, { headers: as('sato') });
        assert.equal(res.data.source, 'local_cache');
        assert.match(res.data.github_error, /403/);
        return res.data.items.map((e: { ref_number: number }) => e.ref_number).sort();
      };
      assert.deepEqual(await pulls('open'), [1]);
      assert.deepEqual(await pulls('closed'), [2, 3]);
      assert.deepEqual(await pulls('all'), [1, 2, 3]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('a JSON body that is not an object', () => {
  it('is read as a body without fields', async () => {
    for (const body of [null, 'text', 5, true, []]) {
      const request = new Request('https://tasklog.example.net/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.deepEqual(await parseBody(request), {});
    }
    const { app, as } = await workspace();
    const res = await app.request('/api/projects/TASK/issues', { method: 'POST', headers: as('admin'), body: null });
    assert.equal(res.status, 400);
  });
});

describe('project members', () => {
  it('are members or administrators; a guest role that grants the same as a member is refused', async () => {
    const { app, sqlite, as } = await workspace();
    const suzuki = sqlite.prepare("SELECT id FROM users WHERE user_id = 'suzuki'").get() as { id: number };
    const guest = await app.request('/api/projects/WEB/members', {
      method: 'POST',
      headers: as('admin'),
      body: { user_id: suzuki.id, role: 'guest' },
    });
    assert.equal(guest.status, 400);
    const member = await app.request('/api/projects/WEB/members', { method: 'POST', headers: as('admin'), body: { user_id: suzuki.id } });
    assert.equal(member.status, 201);
    const row = sqlite
      .prepare("SELECT role FROM project_members WHERE user_id = ? AND project_id = (SELECT id FROM projects WHERE project_key = 'WEB')")
      .get(suzuki.id) as { role: string };
    assert.equal(row.role, 'member');
  });

  it('take the active members a team has now, keep a role already given, and add nobody twice', async () => {
    const { app, sqlite, as } = await workspace();
    const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
    const web = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'WEB'").get() as { id: number }).id;
    sqlite.prepare('DELETE FROM project_members WHERE project_id = ?').run(web);
    sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'admin')").run(web, idOf('sato'));
    const team = Number(sqlite.prepare("INSERT INTO teams (name, description) VALUES ('設計チーム', '')").run().lastInsertRowid);
    for (const handle of ['sato', 'suzuki', 'tanaka']) {
      sqlite.prepare('INSERT INTO team_members (team_id, user_id) VALUES (?, ?)').run(team, idOf(handle));
    }
    sqlite.prepare("UPDATE users SET status = 'pending' WHERE user_id = 'tanaka'").run();
    const addTeam = (teamId: number) =>
      app.request('/api/projects/WEB/members', { method: 'POST', headers: as('admin'), body: { team_id: teamId } });

    const added = await addTeam(team);
    assert.deepEqual([added.status, added.data], [201, { ok: true, added: 1, team: '設計チーム' }]);
    const members = sqlite
      .prepare(
        'SELECT u.user_id, pm.role FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ? ORDER BY u.user_id'
      )
      .all(web);
    assert.deepEqual(
      members.map((row) => ({ ...row })),
      [
        { user_id: 'sato', role: 'admin' },
        { user_id: 'suzuki', role: 'member' },
      ]
    );
    const audit = sqlite.prepare('SELECT action, target FROM audit_logs ORDER BY id DESC LIMIT 1').all();
    assert.deepEqual(
      audit.map((row) => ({ ...row })),
      [{ action: 'チームのメンバーをプロジェクトに追加', target: 'WEB / チーム 設計チーム' }]
    );

    assert.equal((await addTeam(team)).data.added, 0);
    assert.equal((await addTeam(team + 100)).status, 404);
    const unknownUser = await app.request('/api/projects/WEB/members', { method: 'POST', headers: as('admin'), body: { user_id: 99999 } });
    assert.equal(unknownUser.status, 404);
  });
});

async function fetchRoute(app: Awaited<ReturnType<typeof workspace>>['app'], body: string, sig: string) {
  return app.request('/api/webhooks/github', {
    method: 'POST',
    headers: { 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sig },
    body: JSON.parse(body),
  });
}

describe('issue templates and AI review', () => {
  it('store a default assignee who is a project member', async () => {
    const { app, sqlite, as } = await workspace();
    const sato = sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number };
    const suzuki = sqlite.prepare("SELECT id FROM users WHERE user_id = 'suzuki'").get() as { id: number };
    const outsider = await app.request('/api/projects/WEB/templates', {
      method: 'POST',
      headers: as('admin'),
      body: { name: 'バグ', default_assignee_id: suzuki.id },
    });
    assert.equal(outsider.status, 400);
    const ok = await app.request('/api/projects/WEB/templates', {
      method: 'POST',
      headers: as('admin'),
      body: { name: 'バグ', default_assignee_id: sato.id },
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.template.default_assignee_id, sato.id);
  });

  it('refuses an unknown review target', async () => {
    const { app, as } = await workspace();
    const res = await app.request('/api/ai/review', { method: 'POST', headers: as('admin'), body: { text: '本文', target: 'tweet' } });
    assert.equal(res.status, 400);
  });
});

describe('shared files', () => {
  it('rename, move and delete a folder together with everything inside it', async () => {
    const { app, sqlite, bucket, as } = await workspace();
    const admin = as('admin');
    const folder = async (name: string, parent: string) =>
      (await app.request('/api/projects/TASK/files/folder', { method: 'POST', headers: admin, body: { name, folder: parent } })).data
        .folder;
    const docs = await folder('資料', '/');
    await folder('2026', '/資料');
    const inner = await app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: admin,
      body: file('plan.png', { folder: '/資料/2026' }),
    });
    await app.request('/api/projects/TASK/files/upload', { method: 'POST', headers: admin, body: file('top.png', { folder: '/資料' }) });
    const list = async (path: string) =>
      (await app.request(`/api/projects/TASK/files?folder=${encodeURIComponent(path)}`, { headers: admin })).data.items.map(
        (i: { filename: string }) => i.filename
      );

    const intoItself = await app.request(`/api/attachments/${docs.id}`, {
      method: 'PATCH',
      headers: admin,
      body: { folder_path: '/資料/2026' },
    });
    assert.equal(intoItself.status, 400);
    const renamed = await app.request(`/api/attachments/${docs.id}`, { method: 'PATCH', headers: admin, body: { filename: '設計資料' } });
    assert.equal(renamed.status, 200);
    assert.deepEqual(await list('/設計資料'), ['2026', 'top.png']);
    assert.deepEqual(await list('/設計資料/2026'), ['plan.png']);
    assert.deepEqual(await list('/資料'), []);

    const download = await app.request(`/api/attachments/${inner.data.attachment.id}/download?download=1`, { headers: admin });
    assert.ok(download.headers.get('Content-Disposition')!.startsWith('attachment;'));

    const before = bucket.objects.size;
    const deleted = await app.request(`/api/attachments/${docs.id}`, { method: 'DELETE', headers: admin });
    assert.deepEqual(deleted.data, { ok: true, deleted: 4 });
    assert.equal(bucket.objects.size, before - 2);
    const left = sqlite.prepare("SELECT COUNT(*) AS c FROM attachments WHERE folder_path LIKE '/設計資料%'").get() as { c: number };
    assert.equal(left.c, 0);
  });

  it('keep the folder when narrowed to one uploader', async () => {
    const { app, sqlite, as } = await workspace();
    const admin = as('admin');
    const adminId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'admin'").get() as { id: number }).id;
    await app.request('/api/projects/TASK/files/folder', { method: 'POST', headers: admin, body: { name: 'A', folder: '/' } });
    await app.request('/api/projects/TASK/files/upload', { method: 'POST', headers: admin, body: file('in-a.png', { folder: '/A' }) });
    await app.request('/api/projects/TASK/files/upload', { method: 'POST', headers: admin, body: file('at-root.png', { folder: '/' }) });
    const res = await app.request(`/api/projects/TASK/files?folder=/A&uploaderId=${adminId}`, { headers: admin });
    assert.deepEqual(
      res.data.items.map((i: { filename: string }) => i.filename),
      ['in-a.png']
    );
  });

  it('go from the bucket with their project', async () => {
    const { app, bucket, as } = await workspace();
    await app.request('/api/projects/WEB/files/upload', { method: 'POST', headers: as('admin'), body: file('web.png') });
    assert.equal(bucket.objects.size, 1);
    const res = await app.request('/api/projects/WEB', { method: 'DELETE', headers: as('admin') });
    assert.equal(res.status, 200);
    assert.equal(bucket.objects.size, 0);
  });
});

describe('wiki pages', () => {
  it('list every page right after its parent at any depth, whatever a sibling is called', async () => {
    const { app, as } = await workspace();
    const admin = as('admin');
    for (const name of [
      '親-メモ',
      '親 2',
      '親/子-メモ',
      '親/子/孫 2',
      '親/子/孫/ひ孫',
      '親/子2',
      '親/子/孫',
      '親/子',
      '親',
      'Home-メモ',
      'home/メモ',
      'Home/メモ',
      'API',
    ])
      assert.equal((await app.request('/api/projects/WEB/wikis', { method: 'POST', headers: admin, body: { name } })).status, 201, name);
    const list = await app.request('/api/projects/WEB/wikis', { headers: admin });
    assert.deepEqual(
      list.data.wikis.map((w: { name: string }) => w.name),
      [
        'Home',
        'Home/メモ',
        'API',
        'Home-メモ',
        'home/メモ',
        '親',
        '親/子',
        '親/子/孫',
        '親/子/孫/ひ孫',
        '親/子/孫 2',
        '親/子-メモ',
        '親/子2',
        '親 2',
        '親-メモ',
      ]
    );
    const page = await app.request(`/api/projects/WEB/wikis/${encodeURIComponent('親/子/孫/ひ孫')}`, { headers: admin });
    assert.equal(page.data.wiki.name, '親/子/孫/ひ孫');
  });

  it('list tags in plain page-name order, apart from the nested order of the pages', async () => {
    const { app, as } = await workspace();
    const admin = as('admin');
    for (const [name, tags] of [
      ['Guide/Setup', 'setup'],
      ['Guide 2', 'overview'],
    ])
      await app.request('/api/projects/WEB/wikis', { method: 'POST', headers: admin, body: { name, tags } });
    const tagNames = async (query: string) =>
      (await app.request(`/api/projects/WEB/wikis${query}`, { headers: admin })).data.tags.map((t: { name: string }) => t.name);
    assert.deepEqual(await tagNames(''), ['ドキュメント', 'overview', 'setup']);
    assert.deepEqual((await tagNames('?q=Guide')).sort(), ['overview', 'setup', 'ドキュメント']);
  });

  it('open a page whose name is a number by its name', async () => {
    const { app, as } = await workspace();
    const admin = as('admin');
    const page = await app.request('/api/projects/TASK/wikis', {
      method: 'POST',
      headers: admin,
      body: { name: '2026', content: '年次計画' },
    });
    assert.equal(page.status, 201);
    const byName = await app.request('/api/projects/TASK/wikis/2026', { headers: admin });
    assert.equal(byName.data.wiki.content, '年次計画');
    const byId = await app.request(`/api/projects/TASK/wikis/${page.data.wiki.id}`, { headers: admin });
    assert.equal(byId.data.wiki.name, '2026');
  });
});

describe('gantt', () => {
  it('counts every undated issue while listing the first 50', async () => {
    const { app, sqlite, as } = await workspace();
    sqlite.exec("UPDATE issues SET start_date = '', due_date = '' WHERE project_id = 1");
    const insert = sqlite.prepare(
      "INSERT INTO issues (project_id, key_id, issue_key, summary, created_at, updated_at) VALUES (1, ?, ?, 'x', datetime('now'), datetime('now'))"
    );
    for (let n = 1000; n < 1060; n++) insert.run(n, `TASK-${n}`);
    const total = (sqlite.prepare('SELECT COUNT(*) AS c FROM issues WHERE project_id = 1').get() as { c: number }).c;
    const res = await app.request('/api/gantt?projects=TASK', { headers: as('admin') });
    assert.equal(res.data.undatedCount, total);
    assert.equal(res.data.undatedIssues.length, 50);
    assert.equal(res.data.issues.length, 0);
    assert.equal(res.data.truncated, false);
  });
});
