import { describe, it, setSystemTime } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as downloadRoute from '../../routes/api/attachments/[id]/download.ts';
import * as attachmentRoute from '../../routes/api/attachments/[id]/index.ts';
import * as healthRoute from '../../routes/api/health.ts';
import * as folderRoute from '../../routes/api/projects/[key]/files/folder.ts';
import * as shareRoute from '../../routes/api/projects/[key]/files/shares/[id].ts';
import * as sharesRoute from '../../routes/api/projects/[key]/files/shares/index.ts';
import * as uploadRoute from '../../routes/api/projects/[key]/files/upload.ts';
import * as issueShareApproveRoute from '../../routes/api/share/[token]/approve.ts';
import * as issueShareCommentsRoute from '../../routes/api/share/[token]/comments.ts';
import * as publicRoute from '../../routes/api/share/files/[token]/index.ts';
import * as publicItemRoute from '../../routes/api/share/files/[token]/items/[id].ts';
import * as unlockRoute from '../../routes/api/share/files/[token]/unlock.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, seededApiKey } from '../helpers/memory-db.ts';
import { sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const BYTES = '0123456789';
const PASSWORD = 'correct horse';
const NEVER_ISSUED = `/api/share/files/${'0'.repeat(48)}`;

async function setup() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, STORAGE: createMemoryBucket(), APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/health': healthRoute,
    '/api/attachments/:id': attachmentRoute,
    '/api/attachments/:id/download': downloadRoute,
    '/api/projects/:key/files/folder': folderRoute,
    '/api/projects/:key/files/upload': uploadRoute,
    '/api/projects/:key/files/shares': sharesRoute,
    '/api/projects/:key/files/shares/:id': shareRoute,
    '/api/share/:token/comments': issueShareCommentsRoute,
    '/api/share/:token/approve': issueShareApproveRoute,
    '/api/share/files/:token': publicRoute,
    '/api/share/files/:token/unlock': unlockRoute,
    '/api/share/files/:token/items/:id': publicItemRoute,
  });
  const admin = { 'X-API-Key': seededApiKey(sqlite, 'admin') };
  const sato = { 'X-API-Key': seededApiKey(sqlite, 'sato') };

  async function upload(filename: string, project = 'TASK', contentType = 'application/pdf'): Promise<number> {
    const res = await app.request(`/api/projects/${project}/files/upload`, {
      method: 'POST',
      headers: admin,
      body: { filename, content_type: contentType, content_base64: Buffer.from(BYTES).toString('base64') },
    });
    assert.equal(res.status, 201);
    return res.data.attachment.id;
  }

  const shares = (method = 'GET', suffix = '', body?: unknown, headers: Record<string, string> = sato, project = 'TASK') =>
    app.request(`/api/projects/${project}/files/shares${suffix}`, { method, headers, body });

  async function shared(body: Record<string, unknown>) {
    const res = await shares('POST', '', body);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const base = `/api/share/files/${res.data.token}`;
    const get = (path = '', headers: Record<string, string> = {}) => app.request(`${base}${path}`, { headers });
    const unlock = (password: string, ip = '203.0.113.1') =>
      app.request(`${base}/unlock`, { method: 'POST', headers: { 'CF-Connecting-IP': ip }, body: { password } });
    return { ...res.data, base, get, unlock };
  }

  const bucket = (key: string) =>
    (sqlite.prepare('SELECT count FROM rate_limits WHERE bucket_key = ?').get(key) as { count: number } | undefined)?.count ?? 0;
  const linkCount = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM file_share_links').get() as { n: number }).n;

  return { DB, sqlite, app, admin, sato, upload, shares, shared, bucket, linkCount };
}

const countBy = (statuses: number[]) => Object.fromEntries([...new Set(statuses)].map((s) => [s, statuses.filter((x) => x === s).length]));

describe('file share links', () => {
  it('opens an open link to its files, serves each with ranges, and lists it for members', async () => {
    const w = await setup();
    const a = await w.upload('見積書.pdf');
    const b = await w.upload('図面.png', 'TASK', 'image/png');
    const link = await w.shared({ attachment_ids: [b, a, a] });
    assert.match(link.token, /^[0-9a-f]{48}$/);
    const tables = (w.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    assert.deepEqual(
      [
        { ...w.sqlite.prepare('SELECT token_hash FROM file_share_links WHERE id = ?').get(link.link.id) },
        tables.filter((name) => JSON.stringify(w.sqlite.prepare(`SELECT * FROM "${name}"`).all()).includes(link.token)),
      ],
      [{ token_hash: createHash('sha256').update(link.token).digest('hex') }, []],
      'only the SHA-256 of the token is stored'
    );
    assert.equal(link.share_path, `#/share/files/${link.token}`);
    assert.equal(link.share_url, `http://localhost:8787/#/share/files/${link.token}`);
    assert.deepEqual(
      { ...link.link, filenames: link.link.filenames.sort(), created_at: null },
      {
        id: link.link.id,
        has_password: false,
        file_count: 2,
        filenames: ['図面.png', '見積書.pdf'],
        created_by_name: '佐藤 美咲',
        created_at: null,
      }
    );

    const list = await link.get();
    assert.equal(list.status, 200);
    assert.deepEqual(list.data, {
      files: [
        { id: b, filename: '図面.png', size_bytes: 10, content_type: 'image/png', previewable: true },
        { id: a, filename: '見積書.pdf', size_bytes: 10, content_type: 'application/pdf', previewable: true },
      ],
    });

    const whole = await link.get(`/items/${a}?download=1`);
    assert.equal(whole.status, 200);
    assert.equal(whole.data, BYTES);
    assert.equal(whole.headers.get('Content-Disposition'), "attachment; filename*=UTF-8''%E8%A6%8B%E7%A9%8D%E6%9B%B8.pdf");
    const part = await link.get(`/items/${a}`, { Range: 'bytes=2-5' });
    assert.equal(part.status, 206);
    assert.equal(part.data, '2345');
    assert.equal(part.headers.get('Content-Range'), 'bytes 2-5/10');
    assert.equal(part.headers.get('Content-Disposition'), "inline; filename*=UTF-8''%E8%A6%8B%E7%A9%8D%E6%9B%B8.pdf");
    assert.equal(part.headers.get('Content-Security-Policy'), null, 'a file answer gets no app CSP');

    const members = await w.shares();
    assert.deepEqual(
      members.data.links.map((l: { id: number; file_count: number }) => [l.id, l.file_count]),
      [[link.link.id, 2]]
    );
    assert.ok(!JSON.stringify(members.data).includes(link.token));
    const otherProject = await w.shares('GET', '', undefined, w.sato, 'WEB');
    assert.deepEqual([otherProject.status, otherProject.data], [200, { links: [] }], 'a member of WEB sees no link of TASK');
  });

  it('serves only safe inline types on public share links and sanitizes Content-Type parameters', async () => {
    const w = await setup();
    const cases: [string, string, string, 'inline' | 'attachment'][] = [
      ['report.html', 'text/html', 'application/octet-stream', 'attachment'],
      ['logo.svg', 'image/svg+xml', 'image/svg+xml', 'attachment'],
      ['clip.xml', 'video/x+xml', 'application/octet-stream', 'attachment'],
      ['list.txt', 'text/plain,text/html', 'application/octet-stream', 'attachment'],
      ['mixed.txt', 'text/plain; charset=utf-8,text/html', 'text/plain', 'inline'],
      ['quoted.txt', 'text/plain; charset="UTF-8"', 'text/plain; charset=utf-8', 'inline'],
    ];
    const uploaded = await Promise.all(
      cases.map(async ([name, declared, expectedType, disposition]) => ({
        id: await w.upload(name, 'TASK', declared),
        name,
        declared,
        expectedType,
        disposition,
      }))
    );
    const link = await w.shared({ attachment_ids: uploaded.map((u) => u.id) });

    const listed = (await link.get()).data.files as { id: number; content_type: string; previewable: boolean }[];
    for (const u of uploaded) {
      const entry = listed.find((f) => f.id === u.id)!;
      assert.deepEqual([entry.content_type, entry.previewable], [u.expectedType, u.disposition === 'inline'], u.declared);
      const res = await link.get(`/items/${u.id}`);
      assert.equal(res.status, 200);
      const policy = u.disposition === 'inline' ? null : "sandbox; default-src 'none'";
      assert.deepEqual(
        ['Content-Type', 'Content-Disposition', 'Content-Security-Policy', 'X-Content-Type-Options'].map((h) => res.headers.get(h)),
        [u.expectedType, `${u.disposition}; filename*=UTF-8''${u.name}`, policy, 'nosniff'],
        u.declared
      );
    }
  });

  it('refuses folders, issue attachments, files of another project, missing ids, bad input, guests, outsiders and projects without files', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf');
    const folder = (await w.app.request('/api/projects/TASK/files/folder', { method: 'POST', headers: w.sato, body: { name: '納品' } }))
      .data.folder.id;
    const other = await w.upload('other.pdf', 'WEB');
    const issueFile = await w.upload('issue.pdf');
    w.sqlite.prepare('UPDATE attachments SET is_shared_file = 0 WHERE id = ?').run(issueFile);

    for (const ids of [[a, folder], [a, other], [issueFile], [a, 999999], [], ['1'], Array.from({ length: 51 }, (_, i) => i + 1)]) {
      assert.equal((await w.shares('POST', '', { attachment_ids: ids })).status, 400, JSON.stringify(ids));
    }
    for (const password of ['short', 'x'.repeat(129), 12345678, null]) {
      assert.equal((await w.shares('POST', '', { attachment_ids: [a], password })).status, 400, String(password));
    }
    const broken = await w.shares('POST', '', undefined, { ...w.sato, 'Content-Type': 'application/json' });
    assert.equal(broken.status, 400, 'a body that is not JSON creates nothing');
    assert.equal((await w.shares('POST', '', null)).status, 400, 'a JSON null body creates nothing');

    const link = await w.shares('POST', '', { attachment_ids: [a] }, w.admin);
    const keyOf = (login: string) => ({ 'X-API-Key': seededApiKey(w.sqlite, login) });
    w.sqlite.prepare("UPDATE users SET role = 'guest' WHERE user_id = 'tanaka'").run();
    assert.equal((await w.shares('POST', '', { attachment_ids: [a] }, keyOf('tanaka'))).status, 403, 'a space guest');
    assert.equal((await w.shares('POST', '', { attachment_ids: [a] }, {})).status, 401, 'no one signed in');
    assert.equal(
      (await w.shares('POST', '', { attachment_ids: [other] }, keyOf('suzuki'), 'WEB')).status,
      404,
      'a member of another project'
    );
    w.sqlite.prepare("UPDATE project_members SET role = 'guest' WHERE user_id = (SELECT id FROM users WHERE user_id = 'sato')").run();
    assert.equal((await w.shares('POST', '', { attachment_ids: [a] })).status, 403);
    assert.equal((await w.shares()).status, 403);
    assert.equal((await w.shares('DELETE', `/${link.data.link.id}`)).status, 403);

    w.sqlite.prepare("UPDATE projects SET files_enabled = 0 WHERE project_key = 'TASK'").run();
    const off = await w.shares('POST', '', { attachment_ids: [a] }, w.admin);
    assert.deepEqual([off.status, off.data.error.code], [403, 'FEATURE_DISABLED']);
    const closed = await w.app.request(`/api/share/files/${link.data.token}`);
    assert.deepEqual([closed.status, closed.data.error.code], [404, 'SHARE_NOT_FOUND']);
    assert.equal(w.linkCount(), 1);
  });

  it('answers 409 and keeps no link when any chosen file is deleted while it is made', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf');
    const b = await w.upload('b.pdf');
    const prepare = w.DB.prepare.bind(w.DB);
    w.DB.prepare = (sql: string) => {
      if (/^insert into "?file_share_links"? /i.test(sql)) w.sqlite.prepare('DELETE FROM attachments WHERE id = ?').run(b);
      return prepare(sql);
    };
    const res = await w.shares('POST', '', { attachment_ids: [a, b] });
    assert.deepEqual([res.status, res.data.error.code], [409, 'CONFLICT']);
    assert.equal(w.linkCount(), 0);
  });

  it('shows nothing of a password link until the right password sets its cookie, which opens no other link', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf');
    const b = await w.upload('b.pdf');
    const link = await w.shared({ attachment_ids: [a], password: PASSWORD });
    const other = await w.shared({ attachment_ids: [b], password: PASSWORD });
    assert.equal(link.link.has_password, true);

    assert.deepEqual((await link.get()).data, { locked: true });
    assert.equal((await link.get(`/items/${a}`)).status, 401);
    const wrong = await link.unlock('wrong password');
    assert.deepEqual([wrong.status, wrong.data.error.code, wrong.headers.get('Set-Cookie')], [401, 'INVALID_PASSWORD', null]);
    assert.equal(
      (await w.app.request(`${link.base}/unlock`, { method: 'POST', body: null })).status,
      401,
      'a JSON null body is no password'
    );

    const right = await link.unlock(PASSWORD);
    assert.equal(right.status, 200);
    const cookie = right.headers.get('Set-Cookie')!;
    assert.match(cookie, new RegExp(`^tasklog_fshare=\\d+\\.[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=${link.base}; Max-Age=43200$`));
    const sent = { Cookie: cookie.split(';')[0] };
    assert.deepEqual((await other.get('', sent)).data, { locked: true }, 'the cookie of one link opens no other');
    const otherSent = { Cookie: (await other.unlock(PASSWORD)).headers.get('Set-Cookie')!.split(';')[0] };
    for (const [opened, headers, own, foreign] of [
      [link, sent, a, b],
      [other, otherSent, b, a],
    ] as const) {
      assert.deepEqual(
        [
          (await opened.get('', headers)).data.files.map((f: { id: number }) => f.id),
          (await opened.get(`/items/${own}`, headers)).data,
          (await opened.get(`/items/${foreign}`, headers)).status,
        ],
        [[own], BYTES, 404]
      );
    }
    const issued = sent.Cookie.split('=')[1].split('.')[0];
    const withoutPassword = createHash('sha256').update(`${link.token}:${issued}`).digest('hex');
    assert.deepEqual((await link.get('', { Cookie: `tasklog_fshare=${issued}.${withoutPassword}` })).data, { locked: true });

    for (const offsetMs of [12 * 60 * 60 * 1000 + 1000, -120 * 1000]) {
      setSystemTime(new Date(Date.now() + offsetMs));
      try {
        assert.deepEqual((await link.get('', sent)).data, { locked: true }, `a cookie ${offsetMs}ms away from its issue time`);
      } finally {
        setSystemTime();
      }
    }
  });

  it('answers 429 from the eleventh wrong guess of one address, however the guesses arrive, and from the 31st unknown token', async () => {
    const w = await setup();
    const link = await w.shared({ attachment_ids: [await w.upload('a.pdf')], password: PASSWORD });
    let refusedAt = 0;
    for (let attempt = 1; attempt <= 15 && !refusedAt; attempt++) {
      const res = await link.unlock('wrong password');
      if (res.status !== 401) {
        assert.deepEqual([res.status, res.data.error.code], [429, 'RATE_LIMITED']);
        refusedAt = attempt;
      }
    }
    assert.equal(refusedAt, 11);

    const parallel = await Promise.all(Array.from({ length: 14 }, () => link.unlock('wrong password', '198.51.100.7')));
    assert.deepEqual(countBy(parallel.map((res) => res.status)), { 401: 10, 429: 4 });
    assert.equal(w.bucket(`fshare:pw:${link.link.id}`), 20, 'only attempts the address limit let through reach the link budget');

    const misses: number[] = [];
    for (let i = 0; i < 31; i++) misses.push((await w.app.request(NEVER_ISSUED, { headers: { 'CF-Connecting-IP': '192.0.2.31' } })).status);
    assert.deepEqual(misses, [...Array(30).fill(404), 429]);
  });

  it('gives back the slot a right password took, never charges rejected attempts, and keeps every wrong one', async () => {
    const w = await setup();
    const link = await w.shared({ attachment_ids: [await w.upload('a.pdf')], password: PASSWORD });
    const burstRight = await Promise.all(Array.from({ length: 20 }, () => link.unlock(PASSWORD, '192.0.2.8')));
    assert.deepEqual(countBy(burstRight.map((res) => res.status)), { 200: 10, 429: 10 });
    assert.equal(w.bucket(`fshare:pw:${link.link.id}:192.0.2.8`), 0);
    assert.equal(w.bucket(`fshare:pw:${link.link.id}`), 0);
    assert.equal((await link.unlock(PASSWORD, '192.0.2.8')).status, 200);

    for (let i = 0; i < 3; i++) assert.equal((await link.unlock('wrong password')).status, 401);
    assert.equal(w.bucket(`fshare:pw:${link.link.id}`), 3);

    assert.equal((await link.unlock(PASSWORD)).status, 200);
    assert.equal((await link.unlock(PASSWORD, '192.0.2.9')).status, 200);
    assert.equal(w.bucket(`fshare:pw:${link.link.id}`), 3);
    assert.equal(w.bucket(`fshare:pw:${link.link.id}:203.0.113.1`), 3);
    assert.equal(w.bucket(`fshare:pw:${link.link.id}:192.0.2.9`), 0);

    // When the link budget is full, a fresh address gets 429 and keeps its own slot clean.
    w.sqlite.prepare('UPDATE rate_limits SET count = 100 WHERE bucket_key = ?').run(`fshare:pw:${link.link.id}`);
    assert.equal((await link.unlock(PASSWORD, '192.0.2.10')).status, 429);
    assert.equal(w.bucket(`fshare:pw:${link.link.id}:192.0.2.10`), 0);
    assert.equal(w.bucket(`fshare:pw:${link.link.id}`), 100);
  });

  it('serves only the files a link still holds, and nothing once it is deleted', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf');
    const b = await w.upload('b.pdf');
    const outside = await w.upload('outside.pdf');
    const link = await w.shared({ attachment_ids: [a, b] });

    assert.equal((await link.get(`/items/${outside}`)).status, 404);
    assert.equal((await link.get('/items/not-an-id')).status, 404);
    assert.equal((await w.app.request(`/api/attachments/${b}`, { method: 'DELETE', headers: w.admin })).status, 200);
    assert.deepEqual(
      (await link.get()).data.files.map((f: { id: number }) => f.id),
      [a]
    );
    assert.equal((await link.get(`/items/${b}`)).status, 404);

    assert.equal((await w.shares('DELETE', '/not-an-id')).status, 404);
    assert.equal((await w.shares('DELETE', `/${link.link.id}`, undefined, w.admin, 'WEB')).status, 404);
    assert.equal((await w.shares('DELETE', `/${link.link.id}`)).status, 200);
    assert.equal((await w.shares('DELETE', `/${link.link.id}`)).status, 404);
    for (const path of ['', `/items/${a}`]) {
      const gone = await link.get(path);
      assert.deepEqual([gone.status, gone.data.error.code], [404, 'SHARE_NOT_FOUND'], path);
    }
    assert.equal((await w.app.request('/api/share/files/not-a-token')).status, 404);

    assert.deepEqual(
      w.sqlite
        .prepare("SELECT action, target FROM audit_logs WHERE category = 'file' AND action LIKE '%共有リンク%' ORDER BY id")
        .all()
        .map((row) => ({ ...row })),
      [
        { action: 'ファイル共有リンクを作成', target: `TASK / 共有リンク #${link.link.id} (a.pdf, b.pdf)` },
        { action: 'ファイル共有リンクを削除', target: `TASK / 共有リンク #${link.link.id}` },
      ]
    );
  });

  it('keeps public answers out of caches and the Referer, 404s unknown tokens and other spellings of a share path, and answers other encoded paths as their plain spelling', async () => {
    const w = await setup();
    const a = await w.upload('a.pdf');
    const link = await w.shared({ attachment_ids: [a] });
    const missed = [await w.app.request(NEVER_ISSUED), await w.app.request(`${NEVER_ISSUED}/items/${a}`)];
    for (const res of missed) assert.deepEqual([res.status, res.data.error?.code], [404, 'SHARE_NOT_FOUND']);
    for (const res of [await link.get(), await link.get(`/items/${a}`), ...missed]) {
      assert.deepEqual(
        ['Cache-Control', 'Referrer-Policy', 'X-Robots-Tag'].map((name) => res.headers.get(name)),
        ['private, no-store', 'no-referrer', 'noindex, nofollow']
      );
    }
    const locked = await w.shared({ attachment_ids: [a], password: PASSWORD });
    for (const [path, init] of [
      [`${link.base}/it%65ms/${a}`],
      [`/api/share/%66iles/${link.token}/items/${a}`],
      [`/%61pi/share/files/${link.token}`],
      [`${locked.base}/unl%6fck`, { method: 'POST', body: { password: PASSWORD } }],
    ] as const) {
      const res = await w.app.request(path, init);
      assert.deepEqual(
        [
          res.status,
          res.data.error?.code,
          ...['Set-Cookie', 'Cache-Control', 'Referrer-Policy', 'X-Robots-Tag'].map((name) => res.headers.get(name)),
        ],
        [404, 'NOT_FOUND', null, 'private, no-store', 'no-referrer', 'noindex, nofollow'],
        path
      );
    }
    const ip = { 'CF-Connecting-IP': '192.0.2.20' };
    for (const spelling of ['comments', 'comm%65nts', 'approve', '%61pprove']) {
      const res = await w.app.request(`/api/share/files/${spelling}`, { method: 'POST', headers: ip, body: {} });
      assert.deepEqual(
        [res.status, res.data.error?.code, res.headers.get('Cache-Control'), res.headers.get('X-Robots-Tag')],
        [404, 'SHARE_NOT_FOUND', 'no-store', null],
        spelling
      );
    }
    assert.equal(w.bucket('share:write:192.0.2.20'), 4, 'the issue share routes take a write slot first, as on main');

    const download = async (path: string) => {
      const res = await w.app.request(`/api/attachments/${a}/${path}`, { headers: w.sato });
      return { status: res.status, headers: Object.fromEntries(res.headers) };
    };
    for (const query of ['', '?download=1']) {
      const plain = await download(`download${query}`);
      assert.equal(plain.status, 200);
      assert.deepEqual(await download(`%64ownload${query}`), plain, query);
    }
    assert.equal((await download('%64ownload?download=1')).headers['content-security-policy'], "sandbox; default-src 'none'");
    const big = { filename: 'big.bin', content_base64: 'A'.repeat(2 * 1024 * 1024) };
    const upload = (spelling: string) =>
      w.app.request(`/api/projects/TASK/files/${spelling}`, { method: 'POST', headers: w.sato, body: big });
    const stored = () => (w.sqlite.prepare('SELECT COUNT(*) AS n FROM attachments').get() as { n: number }).n;
    const before = stored();
    const plainUpload = await upload('upload');
    assert.equal(plainUpload.status, 201);
    assert.deepEqual([(await upload('%75pload')).status, stored()], [plainUpload.status, before + 2]);
    const head = async (path: string) => (await w.app.request(path, { method: 'HEAD', headers: w.sato })).status;
    const plainHead = await head('/api/health');
    assert.equal(plainHead, 200);
    assert.equal(await head('/api/he%61lth'), plainHead);
    const crossSite = {
      method: 'POST',
      headers: { Cookie: sessionCookieFor(w.sqlite, userIdOf(w.sqlite, 'sato')), Origin: 'https://other.example' },
      body: { attachment_ids: [a] },
    };
    const shares = async (path: string) =>
      [await w.app.request(path, { headers: w.sato }), await w.app.request(path), await w.app.request(path, crossSite)].map((res) => [
        res.status,
        res.data,
      ]);
    assert.deepEqual(await shares('/%61pi/projects/TASK/files/shares'), await shares('/api/projects/TASK/files/shares'));
    assert.equal(w.linkCount(), 2);
  });

  it('ignores stale share responses and keeps concurrent one-time URLs until closed', async () => {
    const publicViewPath = '../../src/views/public-file-share.ts';
    const filesViewPath = '../../src/views/files.ts';
    const apiViewPath = '../../src/api.ts';
    const appPath = '../../src/app.ts';
    const { window } = new JSDOM('<div id="app"></div><main></main><div id="modal-root"></div><div id="toast-root"></div>');
    const globals = {
      window,
      document: window.document,
      location: new URL('http://localhost:8787/'),
      HTMLDialogElement: window.HTMLDialogElement,
      fetch: globalThis.fetch,
    };
    const saved = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    Object.assign(globalThis, globals);
    const dlgProto = window.HTMLDialogElement.prototype;
    dlgProto.showModal = function () {
      this.setAttribute('open', '');
    };
    dlgProto.close = function () {
      this.removeAttribute('open');
      this.dispatchEvent(new window.Event('close'));
    };
    const { state } = await import(apiViewPath);
    const savedState = { ...state };

    try {
      const { renderPublicFileShare } = await import(publicViewPath);
      let resolveFirst!: (res: Response) => void;
      globalThis.fetch = (() => new Promise<Response>((resolve) => (resolveFirst = resolve))) as unknown as typeof fetch;
      const container = window.document.querySelector('main')!;
      let stale = false;
      const pending = renderPublicFileShare(container, 'a'.repeat(48), () => stale);
      stale = true;
      resolveFirst(Response.json({ files: [{ id: 1, filename: 'old.pdf', size_bytes: 10, previewable: true }] }));
      await pending;
      assert.ok(!container.innerHTML.includes('old.pdf'));

      const { renderFiles } = await import(filesViewPath);
      state.user = { id: 1, role: 'admin' };
      state.projectMeta = { project: { my_role: 'admin' }, members: [] };
      const files = [
        { id: 1, filename: 'first.pdf', size_bytes: 10, created_at: '2026-01-01', is_folder: 0 },
        { id: 2, filename: 'second.pdf', size_bytes: 10, created_at: '2026-01-01', is_folder: 0 },
      ];
      const pendingCreates: ((res: Response) => void)[] = [];
      const logouts: ((res: Response) => void)[] = [];
      const listings: ((res: Response) => void)[] = [];
      globalThis.fetch = ((url: string, init?: RequestInit) => {
        if (url === '/api/bootstrap') return Promise.resolve(Response.json({ user: state.user, mfaSetupRequired: true }));
        if (url === '/api/users/me/mfa/setup') return Promise.resolve(new Response(null, { status: 404 }));
        if (init?.method === 'POST')
          return new Promise<Response>((resolve) => (url === '/api/auth/logout' ? logouts : pendingCreates).push(resolve));
        if (url.endsWith('/files/shares')) return new Promise<Response>((resolve) => listings.push(resolve));
        return Promise.resolve(Response.json({ items: files, recentFiles: [] }));
      }) as unknown as typeof fetch;

      const tick = () => new Promise((r) => setTimeout(r, 10));
      const click = (el: unknown) => (el as { click(): void }).click();
      await renderFiles(container, 'TASK');
      const submitOne = async (idx: number, closeBeforeResolve: boolean) => {
        click(container.querySelectorAll('.file-chk')[idx]);
        await tick();
        click(container.querySelector('.file-act-share'));
        window.document.querySelector('#fshare-create-form')!.dispatchEvent(new window.Event('submit', { cancelable: true }));
        if (closeBeforeResolve) click(window.document.querySelector('#fshare-cancel'));
      };

      await submitOne(0, true);
      click(container.querySelectorAll('.file-chk')[0]);
      await tick();
      await submitOne(1, false);

      pendingCreates[1](Response.json({ share_path: '#/share/files/' + 'b'.repeat(48) }, { status: 201 }));
      await tick();
      pendingCreates[0](Response.json({ share_path: '#/share/files/' + 'a'.repeat(48) }, { status: 201 }));
      await tick();

      const urls = () =>
        [...window.document.querySelectorAll('#fshare-result-list input')].map((el) => (el as unknown as { value: string }).value);
      const shown = [`http://localhost:8787/#/share/files/${'b'.repeat(48)}`, `http://localhost:8787/#/share/files/${'a'.repeat(48)}`];
      assert.deepEqual(urls(), shown);

      // Importing the entry module starts the app; the forced two-step verification screen is the shortest way to its sign-out.
      await import(appPath);
      while (!window.document.querySelector('#forced-mfa-enrolment')?.childElementCount) await tick();
      const { onclick: signOut } = window.document.querySelector('#forced-mfa-logout') as unknown as { onclick: () => Promise<void> };
      const assertSignedOut = (label: string) => {
        // The files view stands in for #app here, which the login screen replaces in the app.
        const shown = [...window.document.body.children]
          .filter((el) => el !== container)
          .map((el) => el.textContent)
          .join('');
        const inputs = [...window.document.querySelectorAll('input')].map((el) => (el as unknown as { value: string }).value);
        assert.deepEqual(
          [
            window.document.querySelectorAll('dialog[open]').length,
            files.map((f) => f.filename).filter((name) => shown.includes(name)),
            inputs.filter((value) => value.includes('/share/files/')),
          ],
          [0, [], []],
          label
        );
      };
      for (const createFirst of [true, false]) {
        state.user = { id: 1, role: 'admin' };
        await submitOne(0, true);
        const signedOut = signOut();
        click(container.querySelector('#file-share-links'));
        const answers = [
          () => pendingCreates.at(-1)!(Response.json({ share_path: '#/share/files/' + 'c'.repeat(48) }, { status: 201 })),
          () =>
            listings.at(-1)!(
              Response.json({ links: [{ id: 1, filenames: files.map((f) => f.filename), has_password: true, created_at: '2026-01-01' }] })
            ),
          () => logouts.at(-1)!(Response.json({ ok: true })),
        ];
        for (const answer of createFirst ? answers : answers.reverse()) {
          answer();
          await tick();
        }
        await signedOut;
        assertSignedOut(createFirst ? 'the create and list answers came first' : 'the sign-out answer came first');
      }
      state.user = { id: 1, role: 'admin' };
      window.document.querySelector('#toast-root')!.textContent = `${files[0].filename} をアップロードしました`;
      const signedOut = signOut();
      click(container.querySelector('.file-act-share'));
      logouts.at(-1)!(Response.json({ ok: true }));
      await signedOut;
      assertSignedOut('the create form and a toast were open');
    } finally {
      Object.assign(state, savedState);
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
});
