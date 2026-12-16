import { describe, it, setSystemTime } from 'bun:test';
import assert from 'node:assert/strict';
import { createInboundTestHarness } from 'void/email/testing';
import inboundHandler from '../../email/_default.ts';
import { sha256Hex } from '../../server/auth.ts';
import { reindexIssue } from '../../server/jp-search.ts';
import { LINK_ROUTES } from '../../server/project-share.ts';
import { EMOJI } from '../../spec/comment-reactions.ts';
import { createMemoryBucket, seededApiKey } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { METHODS, createRouteApp, loadApiRoutes, routeFilePattern } from '../helpers/route-app.ts';

const ORIGIN = 'http://localhost:8787';
const PASSWORD = 'correct horse';
const ROUTES = await loadApiRoutes();

const SAMPLE: Partial<Record<string, string>> = {
  id: '1',
  token: 'x'.repeat(20),
  wiki: 'Home',
  path: 'no/such',
  userId: '1',
  resource: 'commits',
};
const concrete = (p: string) =>
  p
    .replace(/:(\w+)(\{\.\+\})?/g, (_, name: string) => (name !== 'key' ? SAMPLE[name]! : p.startsWith('/api/issues/') ? 'TASK-1' : 'TASK'))
    .replaceAll('*', 'nothing');

const viewPaths = (ids: Record<string, number>): Record<string, string> => ({
  'GET /api/bootstrap': '/api/bootstrap',
  'GET /api/projects/:key': '/api/projects/TASK',
  'GET /api/projects/:key/home': '/api/projects/TASK/home',
  'GET /api/projects/:key/issues': '/api/projects/TASK/issues',
  'GET /api/issues/:key': '/api/issues/TASK-1',
  'GET /api/gantt': '/api/gantt',
  'GET /api/projects/:key/wikis': '/api/projects/TASK/wikis?q=Cloudflare',
  'GET /api/projects/:key/wikis/:wiki{.+}': '/api/projects/TASK/wikis/Guide-TASK',
  'GET /api/projects/:key/documents': '/api/projects/TASK/documents',
  'GET /api/projects/:key/documents/:id': `/api/projects/TASK/documents/${ids.TASKdoc}`,
  'GET /api/projects/:key/files': '/api/projects/TASK/files',
  'GET /api/attachments/:id/download': `/api/attachments/${ids.TASKfile}/download`,
});

async function setup() {
  const { env, sqlite } = await seededEnv({ STORAGE: createMemoryBucket(), APP_URL: ORIGIN });
  const app = createRouteApp(env, ROUTES);
  const as = (handle: string) => ({ 'X-API-Key': seededApiKey(sqlite, handle) });
  const admin = as('admin');
  const adminCall = (method: string, url: string, body?: unknown) => app.request(url, { method, headers: admin, body });
  const one = <T = Record<string, unknown>>(sql: string, ...args: (string | number)[]) => sqlite.prepare(sql).get(...args) as T;
  const count = (sql: string, ...args: (string | number)[]) => one<{ n: number }>(`SELECT COUNT(*) AS n ${sql}`, ...args).n;
  const exhaust = (key: string, n: number) =>
    sqlite
      .prepare(
        "INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES (?, ?, '2999-01-01 00:00:00') ON CONFLICT(bucket_key) DO UPDATE SET count = excluded.count"
      )
      .run(key, n);

  async function link(body: Record<string, unknown> = {}, ip = '203.0.113.1') {
    const made = await adminCall('POST', '/api/projects/TASK/shares', body);
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const open = (password?: string, from = ip, origin = ORIGIN, query = '', extra: Record<string, string> = {}) =>
      app.request(`/api/auth/share-link${query}`, {
        method: 'POST',
        headers: { Origin: origin, 'CF-Connecting-IP': from, ...extra },
        body: { token: made.data.token, password },
      });
    const opened = await open(body.password as string | undefined);
    const headers = { Cookie: String(opened.headers.get('Set-Cookie')).split(';')[0], Origin: ORIGIN, 'CF-Connecting-IP': ip };
    const call = (method: string, url: string, payload?: unknown, extra: Record<string, string> = {}) =>
      app.request(url, { method, headers: { ...headers, ...extra }, body: payload });
    return { ...made.data, open, opened, headers, call };
  }

  async function content() {
    const ids: Record<string, number> = {};
    for (const key of ['TASK', 'WEB']) {
      await adminCall('POST', `/api/projects/${key}/wikis`, { name: `Guide-${key}`, content: `wiki of ${key}` });
      ids[`${key}wiki`] = one<{ id: number }>('SELECT id FROM wikis WHERE name = ?', `Guide-${key}`).id;
      ids[`${key}doc`] = (
        await adminCall('POST', `/api/projects/${key}/documents`, { title: `Doc-${key}`, content: `doc of ${key}` })
      ).data.document.id;
      ids[`${key}file`] = (
        await adminCall('POST', `/api/projects/${key}/files/upload`, {
          filename: `note-${key}.txt`,
          content_base64: Buffer.from(`file of ${key}`).toString('base64'),
        })
      ).data.attachment.id;
    }
    await adminCall('POST', '/api/projects/TASK/wikis', { name: 'Secret', content: 'internal secret', is_internal: true });
    await adminCall('POST', '/api/issues/TASK-1/comments', { content: 'internal secret', is_internal: true });
    return ids;
  }

  return { env, sqlite, app, admin, adminCall, as, one, count, exhaust, link, content };
}

describe('project share links', () => {
  it('answers a link session like an anonymous request on every route left out of LINK_ROUTES', async () => {
    const served: string[] = [];
    const differs: string[] = [];
    // One instant for every call, so that an answer carrying the time, such as the health check, compares equal.
    setSystemTime(new Date());
    try {
      for (const [pattern, module] of Object.entries(ROUTES)) {
        for (const method of METHODS.filter((m) => module[m])) {
          const route = `${method} ${pattern}`;
          served.push(route);
          // A write changes the data, so each caller starts from a database of its own.
          const answer = async (link: boolean) => {
            const w = await setup();
            const headers = link ? (await w.link()).headers : { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.1' };
            const body = method === 'GET' || method === 'DELETE' ? undefined : {};
            const res = await w.app.request(concrete(pattern), { method, headers, body });
            // Starting CLI sign-in always generates a fresh pair, even for anonymous callers.
            if (route === 'POST /api/cli-auth/requests') {
              assert.equal(res.status, 201);
              const { device_code, user_code, verification_path, ...rest } = res.data;
              assert.match(device_code, /^[a-f0-9]{64}$/);
              assert.match(user_code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
              assert.equal(verification_path, '/cli-auth?code=' + user_code);
              return JSON.stringify(rest);
            }
            return `${res.status} ${JSON.stringify(res.data)}`;
          };
          const [anon, link] = [await answer(false), await answer(true)];
          if (!LINK_ROUTES.has(route) && link !== anon) differs.push(`${route}: ${anon} | ${link}`);
        }
      }
    } finally {
      setSystemTime();
    }
    assert.ok(served.includes('PATCH /api/projects/:key/*') && served.length > 180);
    assert.deepEqual(differs, []);
    assert.deepEqual(
      [...LINK_ROUTES].filter((route) => !served.includes(route) || !route.startsWith('GET ')),
      []
    );
  }, 120_000);

  it('sweeps every file the router serves', () => {
    assert.deepEqual(
      ['api/x.prod.ts', 'api/x.js', 'api/x/[id].dev.mts', 'api/_lib/y.ts', 'api/.hidden/y.ts', 'api/notes.md'].map(routeFilePattern),
      ['/api/x', '/api/x', '/api/x/:id', null, null, null]
    );
  });

  it('answers a link that writes as it answers nobody, and changes nothing', async () => {
    const w = await setup();
    const ids = await w.content();
    const link = await w.link();
    const nobody = { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.1' };
    const tables = ['issues', 'issue_comments', 'issue_relations', 'wikis', 'documents', 'attachments'];
    const counts = () => tables.map((table) => w.count(`FROM ${table}`));
    const before = counts();
    for (const [method, url, body] of [
      ['POST', '/api/projects/TASK/issues', { summary: 'x' }],
      ['POST', '/api/issues/TASK-1/comments', { content: 'x' }],
      ['POST', '/api/issues/TASK-1/relations', { related_issue_key: 'TASK-2' }],
      ['POST', '/api/projects/TASK/wikis', { name: 'x', content: 'x' }],
      ['DELETE', `/api/projects/TASK/documents/${ids.TASKdoc}`],
      ['POST', '/api/projects/TASK/files/upload', { filename: 'x.txt', content_base64: 'eA==' }],
      ['DELETE', `/api/attachments/${ids.TASKfile}`],
    ] as const) {
      const [byLink, byNobody] = [await link.call(method, url, body), await w.app.request(url, { method, headers: nobody, body })];
      assert.deepEqual([byLink.status, byLink.data], [401, byNobody.data], `${method} ${url}`);
    }
    assert.deepEqual(counts(), before);
  });

  it('keeps a link inside its project', async () => {
    const w = await setup();
    const ids = await w.content();
    const link = await w.link();
    const web1 = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'WEB-1'").id;
    for (const url of [
      '/api/projects/WEB',
      '/api/issues/WEB-1',
      `/api/issues/${web1}`,
      `/api/projects/TASK/wikis/${ids.WEBwiki}`,
      `/api/projects/TASK/documents/${ids.WEBdoc}`,
      `/api/attachments/${ids.WEBfile}/download`,
    ]) {
      assert.equal((await link.call('GET', url)).status, 404, url);
    }
    await w.adminCall('POST', '/api/projects/WEB/milestones', { name: 'Launch', release_due_date: '2026-12-31' });
    await w.adminCall('POST', '/api/projects/WEB/issues', { summary: 'no dates' });
    const ganttKeys = async (projects: string) => {
      const { issues, undatedIssues, milestones } = (await link.call('GET', `/api/gantt?projects=${projects}`)).data;
      return [...new Set([...issues, ...undatedIssues, ...milestones].map((i: { project_key: string }) => i.project_key))];
    };
    assert.deepEqual(await ganttKeys('WEB'), []);
    assert.deepEqual(await ganttKeys('TASK,WEB'), ['TASK']);
  });

  it('offers only the people shown in the shared project for each search filter', async () => {
    const w = await setup();
    const admin = userIdOf(w.sqlite, 'admin');
    const sato = userIdOf(w.sqlite, 'sato');
    const suzuki = userIdOf(w.sqlite, 'suzuki');
    const tanaka = userIdOf(w.sqlite, 'tanaka');
    const { id } = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'");
    w.sqlite.prepare("UPDATE issues SET assignee_id = ?, created_by = ? WHERE issue_key LIKE 'TASK-%'").run(sato, admin);
    w.sqlite
      .prepare("INSERT INTO issue_assignees (issue_id, user_id, role) VALUES (?, ?, 'assignee'), (?, ?, 'reviewer')")
      .run(id, suzuki, id, sato);
    w.sqlite.prepare('INSERT INTO issue_ball_holders (issue_id, user_id) VALUES (?, ?)').run(id, admin);
    const file = { filename: 'notes.txt', content_base64: 'eA==' };
    await w.adminCall('POST', '/api/projects/TASK/files/upload', file);
    const attached = await w.app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: w.as('tanaka'),
      body: { ...file, issue_id: id },
    });
    assert.equal(attached.status, 201);
    const view = await w.link();
    const project = async () => (await view.call('GET', '/api/projects/TASK')).data;
    const meta = await project();
    assert.deepEqual(meta.members, []);
    const people = meta.filterPeople;
    const ids = (rows: { id: number }[]) => rows.map((p) => p.id);
    assert.deepEqual(ids(people.assignee), [sato, suzuki]);
    assert.deepEqual(ids(people.creator), [admin]);
    assert.deepEqual(ids(people.reviewer), [sato]);
    assert.deepEqual(ids(people.ballHolder), [admin]);
    assert.deepEqual(ids(people.uploader), [admin]);
    assert.deepEqual(Object.keys(people.assignee[0]).sort(), ['avatar_color', 'id', 'name']);
    assert.equal((await view.call('GET', `/api/projects/TASK/issues?assigneeId=${suzuki}`)).data.total, 1);
    w.sqlite.exec("UPDATE projects SET files_enabled = 0 WHERE project_key = 'TASK'");
    assert.deepEqual((await project()).filterPeople.uploader, []);
    const signedIn = (await w.adminCall('GET', '/api/projects/TASK')).data;
    assert.equal(signedIn.filterPeople, undefined);
    assert.ok(ids(signedIn.members).includes(tanaka));
  });

  it('shows no member address, repository, other project or internal note on the view routes', async () => {
    const w = await setup();
    const ids = await w.content();
    w.sqlite.exec(`
      INSERT INTO github_event_issues (project_id, issue_key, event_id) SELECT project_id, 'TASK-1', id FROM github_events WHERE sha = 'c91e04b';
      INSERT INTO activities (project_id, type, content_json) SELECT project_id, 12, '{"sha":"c91e04b"}' FROM github_events WHERE sha = 'c91e04b';
      INSERT INTO issue_comments (issue_id, content, created_at, updated_at) SELECT id, '**GitHub Commit \`deadbee\`**: [詳細を見る](https://git.example/app/commit/deadbee)
> fixes TASK-1 hidden-branch', datetime('now'), datetime('now') FROM issues WHERE issue_key = 'TASK-1';
      INSERT INTO activities (project_id, type, issue_id, comment_id, content_json) SELECT i.project_id, 2, i.id, c.id, json_object('comment', c.content, 'via', 'github')
        FROM issue_comments c JOIN issues i ON i.id = c.issue_id WHERE c.content LIKE '%hidden-branch';
      INSERT INTO issue_comments (issue_id, content, created_by) SELECT i.id, '**GitHub PR #7 (merged)**: imported feedbee', u.id
        FROM issues i, users u WHERE i.issue_key = 'TASK-1' AND u.user_id = 'admin';
    `);
    const task1 = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    const plan = w.one<{ id: number }>(
      "SELECT id FROM milestones WHERE project_id=(SELECT project_id FROM issues WHERE issue_key='TASK-1') LIMIT 1"
    );
    const release = await w.adminCall('POST', '/api/projects/TASK/releases', {
      tag: 'private-release-tag',
      issue_keys: 'TASK-1',
      milestone_id: plan.id,
    });
    assert.equal(release.status, 201);
    const posted = await w.adminCall('POST', '/api/issues/TASK-1/comments', { content: 'a public comment' });
    await w.adminCall('POST', `/api/issues/TASK-1/comments/${posted.data.commentId}/reaction`, { emoji: EMOJI.checking });
    await w.adminCall('POST', '/api/projects/TASK/files/upload', { filename: 'spec.txt', content_base64: 'eA==', issue_id: task1 });
    await w.adminCall('POST', '/api/projects/TASK/templates', { name: 'Bug', description_template: 'template-only steps' });
    await w.adminCall('POST', '/api/issues/TASK-1/watch');
    const view = await w.link();
    const paths = viewPaths(ids);
    assert.deepEqual([...Object.keys(paths), 'GET /api/share/project/diagram-crops/:cropId'], [...LINK_ROUTES]);
    // An existing project link without an explicitly published crop grants no image.
    w.env.DIAGRAMS_ENABLED = '1';
    assert.equal((await view.call('GET', '/api/share/project/diagram-crops/c_00000000-0000-0000-0000-000000000000')).status, 404);
    const tables = (
      w.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'rate_limits'").all() as { name: string }[]
    ).map(({ name }) => name);
    const rows = () => Object.fromEntries(tables.map((table) => [table, w.sqlite.prepare(`SELECT * FROM "${table}"`).all()]));
    const before = rows();
    const needles = [
      '@tasklog.example',
      'WEB-',
      'コーポレートサイト刷新',
      'of WEB',
      'internal secret',
      'c91e04b',
      'deadbee',
      'feedbee',
      'template-only',
      'private-release-tag',
    ];
    for (const [route, url] of Object.entries(paths)) {
      const res = await view.call('GET', url);
      assert.equal(res.status, 200, route);
      const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      for (const needle of needles) {
        assert.ok(!text.includes(needle), `${route} shows ${needle}`);
      }
    }
    assert.deepEqual(rows(), before, 'a view writes nothing');
    const found = (await view.call('GET', paths['GET /api/projects/:key/wikis'])).data.wikis;
    assert.deepEqual(
      found.map((page: { name: string }) => page.name),
      ['Cloudflareデプロイ手順']
    );
    const meta = (await view.call('GET', '/api/projects/TASK')).data;
    const home = (await view.call('GET', '/api/projects/TASK/home')).data;
    assert.equal(home.releases, undefined);
    assert.deepEqual([meta.members, home.members, meta.githubRepos, meta.templates], [[], [], [], []]);
    assert.equal(meta.project.my_role, 'guest');
    const full = (await w.adminCall('GET', '/api/projects/TASK')).data;
    assert.deepEqual([full.githubRepos.length, full.templates.length, full.project.pinned], [1, 1, 1]);
    assert.ok(full.members.length > 1);
    const watched = [await view.call('GET', '/api/issues/TASK-1'), await w.adminCall('GET', '/api/issues/TASK-1')];
    assert.deepEqual(
      watched.map((res) => res.data.comments.find((c: { id: number }) => c.id === posted.data.commentId).reactions.length),
      [0, 1]
    );
    assert.deepEqual(
      watched.map((res) => res.data.watchers.length),
      [0, 1]
    );
    assert.equal(watched[0].data.releases, undefined);
    assert.equal(watched[1].data.releases[0].tag, 'private-release-tag');
    assert.match(JSON.stringify((await w.adminCall('GET', '/api/issues/TASK-1')).data.githubEvents), /c91e04b/);
    assert.match(JSON.stringify((await w.adminCall('GET', '/api/projects/TASK/home')).data.activities), /c91e04b/);

    assert.equal((await w.adminCall('GET', '/api/projects/TASK/wikis/Secret')).status, 200);
    assert.equal((await view.call('GET', '/api/projects/TASK/wikis/Secret')).status, 404);
    const note = w.one<{ id: number }>("SELECT id FROM issue_comments WHERE content = 'internal secret'").id;
    assert.equal((await w.adminCall('DELETE', `/api/issues/TASK-1/comments/${note}`)).status, 200);
    assert.equal((await w.adminCall('DELETE', '/api/projects/TASK/wikis/Secret')).status, 200);
    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(userIdOf(w.sqlite, 'suzuki'));
    const suzuki = (url: string) => w.app.request(url, { headers: w.as('suzuki') });
    for (const url of ['/api/issues/TASK-1', '/api/projects/TASK/home']) {
      assert.match(JSON.stringify((await suzuki(url)).data), /deadbee/, url);
    }
    assert.match(JSON.stringify((await suzuki('/api/issues/TASK-1')).data.comments), /feedbee/);
    for (const home of [await view.call('GET', paths['GET /api/projects/:key/home']), await suzuki(paths['GET /api/projects/:key/home'])]) {
      assert.deepEqual(
        home.data.activities.filter((a: { content: { is_internal?: number } }) => a.content.is_internal),
        []
      );
    }
    assert.equal((await view.call('GET', '/api/projects/TASK/wikis/Secret')).status, 404);
    assert.equal((await view.call('GET', paths['GET /api/attachments/:id/download'])).data, 'file of TASK');
  });

  it('shows a link the text inbound mail filed without the address it put ahead of it', async () => {
    const w = await setup();
    const ids = await w.content();
    const SATO = 'sato@tasklog.example';
    // Long enough that the copy an activity keeps of the description ends inside the address.
    const LONG = `${'q'.repeat(140)}@tasklog.example`;
    w.sqlite.prepare("UPDATE users SET email = ? WHERE user_id = 'tanaka'").run(LONG);
    const inbox = createInboundTestHarness({ routes: { _default: inboundHandler }, env: w.env, slug: null });
    const to = 'TASK@tasklog.example.com';
    const send = (from: string, subject: string) =>
      inbox.deliver({
        from,
        to,
        raw: [`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, 'Content-Type: text/plain; charset=utf-8', '', 'printer-jam', ''].join(
          '\r\n'
        ),
      });
    const newest = () =>
      w.one<{ issue_key: string; description: string }>('SELECT issue_key, description FROM issues ORDER BY id DESC LIMIT 1');
    await send(SATO, 'mailed in');
    const mailed = newest();
    await send(SATO, `Re: ${mailed.issue_key}`);
    await send(LONG, 'from a long address');
    const long = newest().issue_key;
    await send(LONG, `Re: ${long}`);
    // Both lines in one text, as when a reply is pasted under the description.
    const edited = `Triaged.\n\n${mailed.description}\n\nメール返信 (${SATO}): seen`;
    assert.equal((await w.adminCall('PATCH', `/api/issues/${mailed.issue_key}`, { description: edited })).status, 200);
    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(userIdOf(w.sqlite, 'suzuki'));

    const view = await w.link();
    const guest = (url: string) => w.app.request(url, { headers: w.as('suzuki') });
    const detail = `/api/issues/${mailed.issue_key}`;
    const search = `/api/projects/TASK/issues?keyword=${encodeURIComponent(SATO)}`;
    const leaking: string[] = [];
    for (const url of [...Object.values(viewPaths(ids)), detail, `/api/issues/${long}`, search]) {
      const res = await view.call('GET', url);
      assert.equal(res.status, 200, url);
      const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      if (/tasklog\.example|qqqq/.test(text)) leaking.push(url);
    }
    assert.deepEqual(leaking, []);

    const [linked, member] = [(await view.call('GET', detail)).data, (await guest(detail)).data];
    const shown = 'Triaged.\n\n\n\nprinter-jam\n\nメール返信: seen';
    const replies = (data: { comments: { content: string }[] }) =>
      data.comments.map((cm) => cm.content).filter((text) => text.includes('printer-jam'));
    assert.deepEqual(
      [linked.issue.description, replies(linked), member.issue.description, replies(member)],
      [shown, ['メール返信:\n\nprinter-jam'], edited, [`メール返信 (${SATO}):\n\nprinter-jam`]]
    );
    const log = (data: { comments: { change_log: { field: string; old: string; new: string }[] }[] }) =>
      data.comments.flatMap((cm) => cm.change_log).find((change) => change.field === 'description');
    assert.deepEqual(log(linked), { ...log(member), old: '\n\nprinter-jam', new: shown });
    assert.equal(log(member)?.old, mailed.description);
    // The same columns are answered as stored text too, which has to stay the JSON of what was parsed from it.
    for (const cm of linked.comments) assert.deepEqual(JSON.parse(cm.change_log_json), cm.change_log);
    const feed = (await view.call('GET', '/api/projects/TASK/home')).data.activities;
    for (const a of feed) assert.deepEqual(JSON.parse(a.content_json), a.content);
    // Text that only reads as JSON is not such a column, and stays as it was typed.
    assert.equal((await w.adminCall('POST', '/api/projects/TASK/issues', { summary: '[ 1e3 ]' })).status, 201);
    assert.equal((await view.call('GET', `/api/issues/${newest().issue_key}`)).data.issue.summary, '[ 1e3 ]');

    const found = async (who: (url: string) => Promise<{ data: { issues: { issue_key: string }[] } }>, keyword: string) =>
      (await who(`/api/projects/TASK/issues?keyword=${encodeURIComponent(keyword)}`)).data.issues.map((issue) => issue.issue_key);
    const asLink = (url: string) => view.call('GET', url);
    assert.deepEqual(
      [await found(asLink, SATO), await found(guest, SATO), await found(asLink, 'mailed in'), await found(asLink, 'printer-jam')],
      [[], [mailed.issue_key], [mailed.issue_key], []]
    );
    // A keyword of signs alone is matched by LIKE for everyone, so this is the same query with and without the link.
    assert.deepEqual([await found(asLink, '@'), (await found(guest, '@')).sort()], [[], [long, mailed.issue_key]]);
    for (const url of ['/api/projects/TASK/home', '/api/projects/TASK/issues']) {
      assert.match(JSON.stringify((await guest(url)).data), /sato@tasklog\.example/, url);
    }
    type Activity = {
      type: number;
      content: { issue_key: string; description?: string; comment?: string; change_log?: { old: string }[] };
    };
    const copies = Object.fromEntries(
      (await view.call('GET', '/api/projects/TASK/home')).data.activities
        .filter((a: Activity) => [mailed.issue_key, long].includes(a.content.issue_key))
        .map((a: Activity) => [
          `${a.content.issue_key} ${a.type}`,
          [a.content.description ?? a.content.comment, a.content.change_log?.[0].old],
        ])
    );
    assert.deepEqual(copies, {
      [`${mailed.issue_key} 1`]: ['\n\nprinter-jam', undefined],
      [`${mailed.issue_key} 3`]: ['メール返信:\n\nprinter-jam', undefined],
      [`${mailed.issue_key} 2`]: ['', '\n\nprinter-jam'],
      [`${long} 1`]: ['', undefined],
      [`${long} 3`]: ['メール返信:', undefined],
    });
  });

  it('shows a link no wiki history, and no guest what a page said while it was internal', async () => {
    const w = await setup();
    const view = await w.link();
    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(userIdOf(w.sqlite, 'suzuki'));
    const suzuki = (url: string) => w.app.request(url, { headers: w.as('suzuki') });
    await w.adminCall('POST', '/api/projects/TASK/wikis', { name: 'Secret-Plan', content: 'INTERNAL-V1', is_internal: true });
    await w.adminCall('PATCH', '/api/projects/TASK/wikis/Secret-Plan', { content: 'INTERNAL-V2' });
    await w.adminCall('PATCH', '/api/projects/TASK/wikis/Secret-Plan', { name: 'Plan', content: 'PUBLIC-V3', is_internal: false });
    await w.adminCall('POST', '/api/projects/TASK/wikis', { name: 'Later-Secret', content: 'x' });
    await w.adminCall('PATCH', '/api/projects/TASK/wikis/Later-Secret', { is_internal: true });

    const page = await view.call('GET', '/api/projects/TASK/wikis/Plan');
    assert.equal(page.status, 200);
    assert.deepEqual(page.data.revisions, []);
    assert.ok(!JSON.stringify(page.data).includes('INTERNAL-V'));
    const guestRevisions: { content: string }[] = (await suzuki('/api/projects/TASK/wikis/Plan')).data.revisions;
    assert.deepEqual(
      guestRevisions.map((r) => r.content),
      ['PUBLIC-V3']
    );
    w.sqlite
      .prepare("INSERT INTO activities (project_id, type, content_json) SELECT id, 1, ? FROM projects WHERE project_key = 'TASK'")
      .run(`{"deeper than SQLite reads":${'['.repeat(1500)}${']'.repeat(1500)}}`);
    for (const home of [await view.call('GET', '/api/projects/TASK/home'), await suzuki('/api/projects/TASK/home')]) {
      assert.equal(home.status, 200);
      assert.match(JSON.stringify(home.data.activities), /deeper than SQLite reads/);
      assert.match(JSON.stringify(home.data.activities), /"Plan"/);
      assert.doesNotMatch(JSON.stringify(home.data.activities), /Secret/);
    }
    assert.match(
      JSON.stringify((await w.adminCall('GET', '/api/projects/TASK/home')).data.activities),
      /Secret-Plan.*Later-Secret|Later-Secret.*Secret-Plan/
    );
  });

  it('counts and searches for a link only the comments it is shown', async () => {
    const w = await setup();
    const view = await w.link();
    await w.adminCall('POST', '/api/issues/TASK-1/comments', { content: 'zebraquartz in a note', is_internal: true });
    w.sqlite
      .prepare(
        "INSERT INTO issue_comments (issue_id, content, created_by) SELECT id, '**GitHub Commit `abc1234`**: zebraquartz', NULL FROM issues WHERE issue_key = 'TASK-2'"
      )
      .run();
    // Only what the webhook writes is kept from a link, not a person's comment that starts the same way.
    await w.adminCall('POST', '/api/issues/TASK-2/comments', { content: '**GitHub Actions**: CI is green.' });
    for (const key of ['TASK-1', 'TASK-2'])
      await reindexIssue(w.env.DB, w.one<{ id: number }>('SELECT id FROM issues WHERE issue_key = ?', key).id);
    const keys = (res: { data: { issues: { issue_key: string }[] } }) => res.data.issues.map((i) => i.issue_key).sort();
    assert.deepEqual(keys(await w.adminCall('GET', '/api/projects/TASK/issues?keyword=zebraquartz')), ['TASK-2']);
    assert.deepEqual(keys(await view.call('GET', '/api/projects/TASK/issues?keyword=zebraquartz')), []);
    assert.deepEqual(keys(await view.call('GET', '/api/projects/TASK/issues?keyword=Cloudflare')), ['TASK-1']);
    const rows = (await view.call('GET', '/api/projects/TASK/issues')).data.issues;
    for (const key of ['TASK-1', 'TASK-2']) {
      const shown = (await view.call('GET', `/api/issues/${key}`)).data.comments.length;
      assert.equal(rows.find((i: { issue_key: string }) => i.issue_key === key).comment_count, shown, key);
    }
    assert.deepEqual(
      (await view.call('GET', '/api/issues/TASK-2')).data.comments.map((cm: { content: string }) => cm.content),
      ['**GitHub Actions**: CI is green.']
    );
  });

  it('reads a link only the files that text it is shown on their own page cites', async () => {
    const w = await setup();
    const ids = await w.content();
    const task1 = w.one<{ id: number }>("SELECT id FROM issues WHERE issue_key = 'TASK-1'").id;
    const at = (id: number) => `/api/attachments/${id}/download`;
    const pic = (id: number) => `![f](${at(id)})`;
    const say = (key: string, content: string, is_internal = false) =>
      w.adminCall('POST', `/api/issues/${key}/comments`, { content, is_internal });
    const f: Record<string, number> = {};
    for (const [owner, names] of [
      [{ issue_id: task1 }, ['described', 'commented', 'absolute', 'noted', 'plain', 'elsewhere', 'lookalike']],
      [{ wiki_id: ids.TASKwiki }, ['paged', 'unpaged']],
      [{ inline: true }, ['documented', 'loose']],
    ] as const) {
      for (const name of names) {
        const body = { filename: `${name}.txt`, content_base64: 'eA==', ...owner };
        f[name] = (await w.adminCall('POST', '/api/projects/TASK/files/upload', body)).data.attachment.id;
      }
    }
    await w.adminCall('PATCH', '/api/issues/TASK-1', { description: pic(f.described) });
    await say('TASK-1', `${pic(f.commented)} [f](${ORIGIN}${at(f.absolute)})`);
    await say('TASK-1', pic(f.noted), true);
    // Text of another page cites no file of this one.
    await say('TASK-2', `${pic(f.elsewhere)} ${pic(f.loose)} ${pic(f.unpaged)}`);
    // Nor does the path where the page draws no link or picture to it on this site.
    const path = at(f.lookalike);
    const other = 'https://other.example';
    const drawsNone = [
      `[f](${other}${path}) ${other}${path} [f](//other.example${path})`,
      `[f](${other}/?to="${path}") [f](${other}/?to=(${path})) [f](${other}/?to=](${path}))`,
      `[f](${other}/ "${path}")`,
      `[f](${path}-history) [f](${path}.png) [f](${path}/x) [f](/x${path}) [f](/api/attachments/0${f.lookalike}/download)`,
      `${path} \`![f](${path})\``,
      `<img src="${path}"> <a href="${path}">f</a>`,
      '```\n' + pic(f.lookalike) + '\n```',
    ];
    await say('TASK-1', drawsNone.join('\n\n'));
    await w.adminCall('PATCH', '/api/projects/TASK/wikis/Guide-TASK', { content: pic(f.paged) });
    await w.adminCall('PATCH', `/api/projects/TASK/documents/${ids.TASKdoc}`, { content: `[f](${at(f.documented)}?download=1)` });

    const view = await w.link();
    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(userIdOf(w.sqlite, 'suzuki'));
    const suzuki = (_: string, url: string) => w.app.request(url, { headers: w.as('suzuki') });
    const reads = async (call: typeof suzuki) => {
      const read: string[] = [];
      for (const [name, id] of Object.entries(f)) if ((await call('GET', at(id))).status === 200) read.push(name);
      return read;
    };
    assert.deepEqual(await reads(view.call), ['described', 'commented', 'absolute', 'paged', 'documented']);
    assert.deepEqual(await reads(suzuki), Object.keys(f));
    const listed = async (call: typeof suzuki, url: string) =>
      (await call('GET', url)).data.attachments.map((a: { filename: string }) => a.filename.replace('.txt', '')).sort();
    assert.deepEqual(await listed(view.call, '/api/issues/TASK-1'), ['absolute', 'commented', 'described']);
    assert.deepEqual(await listed(view.call, '/api/projects/TASK/wikis/Guide-TASK'), ['paged']);
    assert.equal((await listed(suzuki, '/api/issues/TASK-1')).length, 7);
    assert.deepEqual(await listed(suzuki, '/api/projects/TASK/wikis/Guide-TASK'), ['paged', 'unpaged']);
    const counted = async (call: typeof suzuki) =>
      (await call('GET', '/api/projects/TASK/issues')).data.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-1')
        .attachment_count;
    assert.deepEqual([await counted(view.call), await counted(suzuki)], [0, 7]);

    w.sqlite.exec("UPDATE projects SET wiki_enabled = 0 WHERE project_key = 'TASK'");
    assert.deepEqual(await reads(view.call), ['described', 'commented', 'absolute', 'documented']);

    // A text nested deeper than the lexer can follow cites nothing. Its page is still answered, with what the next text cites.
    // How deep it can follow differs by machine (some 11,000 quotes where this was written), so this goes well past it.
    await say('TASK-1', `${'>'.repeat(64_000)} ${pic(f.plain)}`);
    await say('TASK-1', pic(f.elsewhere));
    assert.deepEqual(await listed(view.call, '/api/issues/TASK-1'), ['absolute', 'commented', 'described', 'elsewhere']);
    assert.deepEqual(await reads(view.call), ['described', 'commented', 'absolute', 'elsewhere', 'documented']);
    assert.equal((await suzuki('GET', at(f.plain))).status, 200);
  });

  it('never opens settings, members, integrations, keys, exports or imports', async () => {
    const w = await setup();
    const link = await w.link();
    const issues = w.count('FROM issues');
    for (const [method, url] of [
      ['PATCH', '/api/projects/TASK'],
      ['DELETE', '/api/projects/TASK'],
      ['PATCH', '/api/projects/TASK/'],
      ['POST', '/api/projects/TASK/members'],
      ['POST', '/api/projects/TASK/webhooks'],
      ['POST', '/api/projects/TASK/git/repos'],
      ['POST', '/api/users/me/api-keys'],
      ['GET', '/api/projects/TASK/export/json'],
      ['POST', '/api/projects/TASK/import/csv'],
      ['POST', '/api/projects/TASK/issues/bulk'],
      ['POST', '/api/projects/TASK/shares'],
      ['POST', '/api/mcp'],
      ['GET', '/api/users'],
    ] as const) {
      assert.equal((await link.call(method, url, method === 'GET' ? undefined : { name: 'x' })).status, 401, `${method} ${url}`);
    }
    const csv = await link.call('GET', '/api/projects/TASK/issues?format=csv');
    assert.deepEqual([csv.status, csv.data.error.code], [403, 'FORBIDDEN']);
    assert.equal((await w.adminCall('GET', '/api/projects/TASK/issues?format=csv')).status, 200);
    assert.equal(w.one("SELECT name FROM projects WHERE project_key = 'TASK'").name, 'Tasklog コア開発');
    assert.equal(w.count('FROM issues'), issues);
  });

  it('ends a session when its link is deleted, it expires, or its proof or password changes', async () => {
    const w = await setup();
    const first = await w.link();
    assert.equal((await w.adminCall('DELETE', `/api/projects/TASK/shares/${first.link.id}`)).status, 200);
    assert.equal((await first.call('GET', '/api/projects/TASK')).status, 401);
    const reopened = await first.open();
    assert.equal(reopened.status, 404);
    assert.equal(reopened.data.error.code, 'SHARE_NOT_FOUND');

    const view = await w.link();
    const forged = { Cookie: view.headers.Cookie.replace(/[0-9a-f]{64}$/, 'a'.repeat(64)) };
    assert.equal((await view.call('GET', '/api/projects/TASK', undefined, forged)).status, 401);
    const later = String(Math.floor(Date.now() / 1000) + 120);
    const ahead = { Cookie: `tasklog_pshare=${view.token}.${later}.${await sha256Hex(`${view.token}:null:${later}`)}` };
    assert.equal((await view.call('GET', '/api/projects/TASK', undefined, ahead)).status, 401);
    assert.equal((await view.call('GET', '/api/projects/TASK')).status, 200);
    try {
      setSystemTime(new Date(Date.now() + 12 * 3600 * 1000 + 1000));
      assert.equal((await view.call('GET', '/api/projects/TASK')).status, 401);
    } finally {
      setSystemTime();
    }
    assert.equal((await w.adminCall('DELETE', `/api/projects/TASK/shares/${view.link.id}`)).status, 200);
    assert.equal((await view.call('GET', '/api/projects/TASK')).status, 401);

    const locked = await w.link({ password: PASSWORD });
    const cookie = /^tasklog_pshare=[0-9a-f]{48}\.\d+\.[0-9a-f]{64}; HttpOnly; SameSite=Lax; Path=\/api; Max-Age=43200$/;
    assert.match(String(locked.opened.headers.get('Set-Cookie')), cookie);
    const [token, issued, proof] = locked.headers.Cookie.split('=')[1].split('.');
    const moved = { Cookie: `tasklog_pshare=${token}.${Number(issued) + 1}.${proof}` };
    assert.equal((await locked.call('GET', '/api/projects/TASK', undefined, moved)).status, 401);
    assert.equal((await locked.call('GET', '/api/projects/TASK')).status, 200);
    w.sqlite.prepare("UPDATE project_share_links SET password_hash = password_hash || 'x' WHERE id = ?").run(locked.link.id);
    assert.equal((await locked.call('GET', '/api/projects/TASK')).status, 401);
  });

  it('asks for the password, limits guesses, and refuses other sites', async () => {
    const w = await setup();
    const locked = await w.link({ password: PASSWORD });
    const probe = await locked.open();
    assert.equal(probe.status, 401);
    assert.equal(probe.data.error.code, 'PASSWORD_REQUIRED');
    assert.equal(probe.headers.get('Set-Cookie'), null);
    assert.equal((await locked.open('wrong password')).data.error.code, 'INVALID_PASSWORD');
    const guesses = await Promise.all(Array.from({ length: 12 }, () => locked.open('wrong password', '203.0.113.9')));
    assert.deepEqual(
      guesses.map((g) => g.status).sort((a, b) => a - b),
      [...Array(10).fill(401), 429, 429]
    );
    const budget = () =>
      w.one<{ count: number }>('SELECT count FROM rate_limits WHERE bucket_key = ?', `pshare:pw:${locked.link.id}`).count;
    const spent = budget();
    assert.equal((await locked.open(PASSWORD, '203.0.113.2')).status, 200);
    assert.equal(budget(), spent);

    for (const query of ['', '?apiKey=pk_nothing']) {
      const crossSite = await locked.open(PASSWORD, '203.0.113.3', 'https://evil.example', query);
      assert.equal(crossSite.data.error.code, 'CSRF_REJECTED');
      assert.equal(crossSite.headers.get('Set-Cookie'), null);
    }
    // The router reads another spelling of the path as the exchange too, so the same checks must answer it.
    const alias = (origin: string) =>
      w.app.request('/%61pi/auth/share-link', {
        method: 'POST',
        headers: { Origin: origin, 'CF-Connecting-IP': '203.0.113.7' },
        body: { token: locked.token, password: PASSWORD },
      });
    const crossSiteAlias = await alias('https://evil.example');
    assert.deepEqual([crossSiteAlias.data.error.code, crossSiteAlias.headers.get('Set-Cookie')], ['CSRF_REJECTED', null]);
    assert.equal((await alias(ORIGIN)).status, 200);
    const keyedQuery = await locked.open(PASSWORD, '203.0.113.6', ORIGIN, '?apiKey=pk_nothing');
    assert.deepEqual([keyedQuery.status, keyedQuery.data.error?.code, keyedQuery.headers.get('Set-Cookie')], [400, 'INVALID_INPUT', null]);
    for (const key of [{ 'X-API-Key': 'pk_nothing' }, { Authorization: 'Bearer nothing' }]) {
      const keyed = await locked.open(PASSWORD, '203.0.113.5', 'https://evil.example', '', key);
      assert.deepEqual([keyed.status, keyed.data.error?.code, keyed.headers.get('Set-Cookie')], [400, 'INVALID_INPUT', null]);
      assert.equal((await locked.call('GET', '/api/projects/TASK', undefined, key)).status, 401, JSON.stringify(key));
      // A session cookie that no longer signs anyone in does not hand the keyed request to the link.
      const stale = { Cookie: `${locked.headers.Cookie}; tasklog_session=stale` };
      const answers = [stale, { ...stale, ...key }].map((headers) => locked.call('GET', '/api/projects/TASK', undefined, headers));
      assert.deepEqual(
        (await Promise.all(answers)).map((res) => res.status),
        [200, 401]
      );
    }
    assert.equal((await locked.call('GET', '/api/projects/TASK?apiKey=pk_nothing')).status, 401);
  });

  it('answers a link on another spelling of a path as on the path itself', async () => {
    const w = await setup();
    const view = await w.link();
    for (const [path, spelled] of [
      ['/api/projects/TASK', '/api/%70rojects/T%41SK'],
      ['/api/issues/TASK-1', '/api/issues/TASK%2D1'],
      ['/api/projects/TASK/members', '/api/%70rojects/TASK/members'],
      ['/api/projects/WEB', '/api/projects/W%45B'],
    ]) {
      const [plain, other] = [await view.call('GET', path), await view.call('GET', spelled)];
      assert.deepEqual([other.status, other.data], [plain.status, plain.data], spelled);
    }
    assert.equal((await view.call('GET', '/api/%70rojects/TASK/members')).status, 401);
    assert.equal((await view.call('POST', '/api/issues/TASK%2D1/comments', { content: 'x' })).status, 401);
  });

  it('charges a refused password attempt to neither budget', async () => {
    const w = await setup();
    const locked = await w.link({ password: PASSWORD });
    const linkKey = `pshare:pw:${locked.link.id}`;
    const bucket = (key: string) => w.one<{ count: number } | null>('SELECT count FROM rate_limits WHERE bucket_key = ?', key)?.count ?? 0;
    const burst = await Promise.all(Array.from({ length: 20 }, () => locked.open(PASSWORD, '192.0.2.8')));
    assert.deepEqual(
      burst.map((res) => res.status).sort((a, b) => a - b),
      [...Array(10).fill(200), ...Array(10).fill(429)]
    );
    assert.deepEqual([bucket(`${linkKey}:192.0.2.8`), bucket(linkKey)], [0, 0]);

    w.exhaust(linkKey, 100);
    assert.equal((await locked.open(PASSWORD, '192.0.2.10')).status, 429);
    assert.deepEqual([bucket(`${linkKey}:192.0.2.10`), bucket(linkKey)], [0, 100]);
  });

  it('opens a link for a signed-in visitor as themselves, and tells one outside the project to sign out first', async () => {
    const w = await setup();
    const locked = await w.link({ password: PASSWORD });
    const open = (handle: string, token = locked.token) =>
      w.app.request('/api/auth/share-link', {
        method: 'POST',
        headers: { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.4', Cookie: sessionCookieFor(w.sqlite, userIdOf(w.sqlite, handle)) },
        body: { token },
      });
    const member = await open('sato');
    assert.deepEqual([member.status, member.data, member.headers.get('Set-Cookie')], [200, { project_key: 'TASK' }, null]);
    assert.equal((await open('sato', 'f'.repeat(48))).status, 404);
    w.sqlite.prepare('DELETE FROM project_members WHERE user_id = ?').run(userIdOf(w.sqlite, 'suzuki'));
    const outsider = await open('suzuki');
    assert.deepEqual([outsider.status, outsider.data.error.code, outsider.headers.get('Set-Cookie')], [409, 'SIGNED_IN', null]);
  });

  it('lets a signed-in user keep their own rights, and anyone sign out of a link', async () => {
    const w = await setup();
    const link = await w.link();
    // Signed in the way a browser is, since a request with an API key never reads the link cookie.
    const signedIn = {
      Cookie: `${sessionCookieFor(w.sqlite, userIdOf(w.sqlite, 'admin'))}; ${link.headers.Cookie}`,
      Origin: ORIGIN,
      'CF-Connecting-IP': '203.0.113.4',
    };
    const both = await w.app.request('/api/projects/WEB/issues', { method: 'POST', headers: signedIn, body: { summary: 'by the admin' } });
    assert.equal(both.status, 201);
    assert.equal(both.data.issue.created_by, userIdOf(w.sqlite, 'admin'));
    assert.equal(w.count("FROM rate_limits WHERE bucket_key LIKE 'pshare:%'"), 0);
    w.exhaust('pshare:read:203.0.113.4', 600);
    assert.equal((await w.app.request('/api/projects/TASK', { headers: signedIn })).status, 200);
    const out = await w.app.request('/api/auth/logout', { method: 'POST', headers: signedIn });
    assert.deepEqual(out.headers.getSetCookie(), [
      'tasklog_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      'tasklog_pshare=; Path=/api; Max-Age=0',
    ]);
    const alone = await link.call('POST', '/api/auth/logout');
    assert.deepEqual([alone.status, alone.headers.getSetCookie().at(-1)], [200, 'tasklog_pshare=; Path=/api; Max-Age=0']);
  });

  it('creates a link only from a JSON object, and reads its password whatever the content type says', async () => {
    const w = await setup();
    const create = (body: unknown, type = 'application/json') =>
      w.app.request('/api/projects/TASK/shares', { method: 'POST', headers: { ...w.admin, 'Content-Type': type }, body });
    for (const body of [undefined, new URLSearchParams('{"password": "correct horse"'), PASSWORD, [{ password: PASSWORD }], null]) {
      const res = await create(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.data.error.code, 'INVALID_INPUT');
    }
    assert.equal(w.count('FROM project_share_links'), 0);
    assert.equal((await create({ password: PASSWORD }, 'text/plain')).status, 201);
    assert.equal(w.count('FROM project_share_links WHERE password_hash IS NOT NULL'), 1);
    assert.equal((await create({})).status, 201);
  });

  it('lets only project admins create, list and delete links', async () => {
    const w = await setup();
    const people = w.count('FROM users');
    const made = await w.link();
    assert.equal(w.count('FROM users'), people);
    assert.deepEqual({ ...made.link, created_at: '' }, { id: 1, has_password: false, created_by_name: '山田 太郎', created_at: '' });
    assert.match(made.share_path, /^#\/share\/project\/[0-9a-f]{48}$/);
    assert.equal(w.count('FROM project_share_links WHERE token_hash = ?', made.token), 0);
    assert.equal((await w.adminCall('POST', '/api/projects/TASK/shares', { password: '1234567' })).status, 400);

    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = ?").run(userIdOf(w.sqlite, 'suzuki'));
    for (const handle of ['sato', 'suzuki']) {
      for (const [method, url] of [
        ['GET', ''],
        ['POST', ''],
        ['DELETE', '/1'],
      ]) {
        const res = await w.app.request(`/api/projects/TASK/shares${url}`, {
          method,
          headers: w.as(handle),
          body: method === 'POST' ? {} : undefined,
        });
        assert.equal(res.status, 403, `${handle} ${method}`);
      }
    }
    assert.deepEqual(
      (await w.adminCall('GET', '/api/projects/TASK/shares')).data.links.map((l: Record<string, unknown>) => ({ ...l, created_at: '' })),
      [{ id: 1, has_password: false, created_by_name: '山田 太郎', created_at: '' }]
    );
    assert.equal((await w.adminCall('DELETE', '/api/projects/WEB/shares/1')).status, 404);
    assert.equal(w.count('FROM project_share_links'), 1);
    assert.equal((await w.adminCall('DELETE', '/api/projects/TASK/shares/1')).status, 200);
    assert.deepEqual(
      w.sqlite
        .prepare("SELECT action, target FROM audit_logs WHERE action LIKE 'プロジェクト共有リンク%' ORDER BY id")
        .all()
        .map((r) => ({ ...r })),
      [
        { action: 'プロジェクト共有リンクを作成', target: 'TASK / 共有リンク #1' },
        { action: 'プロジェクト共有リンクを削除', target: 'TASK / 共有リンク #1' },
      ]
    );
    await w.link();
    assert.equal((await w.adminCall('DELETE', '/api/projects/TASK')).status, 200);
    assert.equal(w.count('FROM project_share_links'), 0);
  });

  it('limits reads and misses', async () => {
    const w = await setup();
    const view = await w.link({}, '203.0.113.8');
    w.exhaust('pshare:read:203.0.113.8', 600);
    assert.equal((await view.call('GET', '/api/projects/TASK')).status, 429);
    for (let i = 0; i < 30; i++) assert.equal((await view.open(undefined, '203.0.113.8')).status, 200);
    const miss = (ip = '203.0.113.6') =>
      w.app.request('/api/auth/share-link', {
        method: 'POST',
        headers: { Origin: ORIGIN, 'CF-Connecting-IP': ip },
        body: { token: 'f'.repeat(48) },
      });
    for (let i = 0; i < 30; i++) assert.equal((await miss()).status, 404);
    assert.equal((await miss()).status, 429);
    const burst = await Promise.all(Array.from({ length: 40 }, () => miss('203.0.113.4')));
    assert.deepEqual(
      burst.map((res) => res.status).sort((a, b) => a - b),
      [...Array(30).fill(404), ...Array(10).fill(429)]
    );
  });
});
