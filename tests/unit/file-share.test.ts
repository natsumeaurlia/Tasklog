import { describe, it, setSystemTime } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import hourlyCron from '../../crons/recurring-issues.ts';
import * as attachmentRoute from '../../routes/api/attachments/[id]/index.ts';
import * as folderRoute from '../../routes/api/projects/[key]/files/folder.ts';
import * as filesRoute from '../../routes/api/projects/[key]/files/index.ts';
import * as shareItemRoute from '../../routes/api/projects/[key]/files/shares/[id].ts';
import * as sharesRoute from '../../routes/api/projects/[key]/files/shares/index.ts';
import * as uploadRoute from '../../routes/api/projects/[key]/files/upload.ts';
import * as publicShareRoute from '../../routes/api/share/files/[token]/index.ts';
import * as publicItemRoute from '../../routes/api/share/files/[token]/items/[id].ts';
import * as publicUnlockRoute from '../../routes/api/share/files/[token]/unlock.ts';
import { createSession, sha256Hex } from '../../server/auth.ts';
import { buildOpenApi } from '../../spec/openapi.ts';
import { IN_FOLDER, inFolderBinds } from '../../server/files.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const BYTES = '0123456789';

async function setupWorkspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const taskId = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
  const insertUser = (handle: string, role: string) =>
    (
      sqlite
        .prepare("INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES (?, ?, ?, '', ?, 'active') RETURNING id")
        .get(handle, `${handle}@example.com`, handle, role) as { id: number }
    ).id;
  const spaceGuestId = insertUser('space_guest', 'guest');
  const projGuestId = insertUser('proj_guest', 'member');
  insertUser('outsider', 'member');
  sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')").run(taskId, spaceGuestId);
  sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'guest')").run(taskId, projGuestId);

  const STORAGE = createMemoryBucket();
  const app = createRouteApp({ DB, STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/attachments/:id': attachmentRoute,
    '/api/projects/:key/files/folder': folderRoute,
    '/api/projects/:key/files/upload': uploadRoute,
    '/api/projects/:key/files/shares': sharesRoute,
    '/api/projects/:key/files/shares/:id': shareItemRoute,
    '/api/share/files/:token': publicShareRoute,
    '/api/share/files/:token/unlock': publicUnlockRoute,
    '/api/share/files/:token/items/:id': publicItemRoute,
  });

  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  const sato = as('sato');

  async function upload(filename: string, folder = '/', extra: Record<string, unknown> = {}, project = 'TASK'): Promise<number> {
    const res = await app.request(`/api/projects/${project}/files/upload`, {
      method: 'POST',
      headers: as('admin'),
      body: { filename, folder, content_type: contentTypeOf(filename), content_base64: Buffer.from(BYTES).toString('base64'), ...extra },
    });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    return res.data.attachment.id;
  }

  async function mkdir(name: string, folder = '/'): Promise<number> {
    const res = await app.request('/api/projects/TASK/files/folder', { method: 'POST', headers: sato, body: { name, folder } });
    assert.equal(res.status, 201);
    return res.data.folder.id;
  }

  const share = (body: Record<string, unknown>, headers = sato) =>
    app.request('/api/projects/TASK/files/shares', { method: 'POST', headers, body });

  const patch = (linkId: number, body: Record<string, unknown>) =>
    app.request(`/api/projects/TASK/files/shares/${linkId}`, { method: 'PATCH', headers: sato, body });

  return { DB, STORAGE, sqlite, app, idOf, as, sato, upload, mkdir, share, patch };
}

type Workspace = Awaited<ReturnType<typeof setupWorkspace>>;

function contentTypeOf(filename: string): string {
  if (filename.endsWith('.png')) return 'image/png';
  if (filename.endsWith('.zip')) return 'application/zip';
  if (filename.endsWith('.mp4')) return 'video/mp4';
  return 'application/pdf';
}

describe('file share links: management', () => {
  it('issues a 48-character token, stores only its hash and prefix, and never returns the hashes', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('見積書.pdf');
    const b = await w.upload('図面.png');

    const res = await w.share({ attachment_ids: [a, b], label: '納品物' });
    assert.equal(res.status, 201);
    assert.match(res.data.token, /^[0-9a-f]{48}$/);
    assert.equal(res.data.share_path, `#/share/files/${res.data.token}`);
    assert.equal(res.data.share_url, `http://localhost:8787/#/share/files/${res.data.token}`);
    assert.deepEqual(
      { ...res.data.link, expires_at: null, created_at: null, updated_at: null },
      {
        id: res.data.link.id,
        label: '納品物',
        token_prefix: res.data.token.slice(0, 6),
        status: 'active',
        enabled: true,
        expires_at: null,
        has_password: false,
        allow_download: true,
        file_count: 2,
        access_count: 0,
        last_accessed_at: null,
        created_by: w.idOf('sato'),
        created_by_name: '佐藤 美咲',
        created_at: null,
        updated_at: null,
      }
    );

    const row = w.sqlite.prepare('SELECT * FROM file_share_links WHERE id = ?').get(res.data.link.id) as Record<string, unknown>;
    assert.equal(row.token_hash, await sha256Hex(res.data.token));
    assert.equal(row.token_prefix, res.data.token.slice(0, 6));
    assert.ok(!Object.values(row).includes(res.data.token), 'the plain token is not stored');

    const list = await w.app.request('/api/projects/TASK/files/shares', { headers: w.sato });
    assert.equal(list.status, 200);
    const detail = await w.app.request(`/api/projects/TASK/files/shares/${res.data.link.id}`, { headers: w.sato });
    for (const text of [JSON.stringify(res.data), JSON.stringify(list.data), JSON.stringify(detail.data)]) {
      assert.ok(!text.includes('token_hash') && !text.includes('password_hash'), text);
    }
    assert.deepEqual(
      list.data.links.map((l: { id: number }) => l.id),
      [res.data.link.id]
    );
    assert.deepEqual(
      detail.data.files.map((f: { filename: string; display_dir: string }) => [f.display_dir, f.filename]),
      [
        ['', '図面.png'],
        ['', '見積書.pdf'],
      ]
    );
  });

  it('expires in about 7 days by default, never with null, and refuses past or malformed dates', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');

    const byDefault = await w.share({ attachment_ids: [a] });
    assert.equal(byDefault.status, 201);
    const days = (Date.parse(`${byDefault.data.link.expires_at.replace(' ', 'T')}Z`) - Date.now()) / 86_400_000;
    assert.ok(days > 6.99 && days <= 7, String(days));
    assert.equal(byDefault.data.link.label, 'a.pdf');

    const never = await w.share({ attachment_ids: [a], expires_at: null });
    assert.equal(never.status, 201);
    assert.equal(never.data.link.expires_at, null);
    const stored = w.sqlite.prepare('SELECT expires_at FROM file_share_links WHERE id = ?').get(never.data.link.id) as { expires_at: null };
    assert.equal(stored.expires_at, null);

    const fixed = await w.share({ attachment_ids: [a], expires_at: '2099-01-31T23:59:59+09:00' });
    assert.equal(fixed.data.link.expires_at, '2099-01-31 14:59:59');

    for (const expires_at of ['2001-01-01T00:00:00Z', '2099-01-31', '2099-02-30T00:00:00Z', 12345]) {
      const res = await w.share({ attachment_ids: [a], expires_at });
      assert.equal(res.status, 400, String(expires_at));
      assert.equal(res.data.error.code, 'INVALID_INPUT');
    }
  });

  it('expands a folder to the files below it as they are now, labelled by their path below the folder', async () => {
    const w = await setupWorkspace();
    await w.mkdir('案件');
    await w.mkdir('納品物', '/案件');
    const folder = (w.sqlite.prepare("SELECT id FROM attachments WHERE filename = '納品物'").get() as { id: number }).id;
    await w.mkdir('画像', '/案件/納品物');
    const top = await w.upload('仕様書.pdf', '/案件/納品物');
    const deep = await w.upload('外観.png', '/案件/納品物/画像');
    const loose = await w.upload('別件.pdf', '/案件');

    const res = await w.share({ attachment_ids: [folder, top] });
    assert.equal(res.status, 201);
    assert.equal(res.data.link.file_count, 2);
    assert.equal(res.data.link.label, '仕様書.pdf ほか 1 件');
    const detail = await w.app.request(`/api/projects/TASK/files/shares/${res.data.link.id}`, { headers: w.sato });
    assert.deepEqual(
      detail.data.files.map((f: { id: number; display_dir: string }) => [f.id, f.display_dir]),
      [
        [top, '納品物'],
        [deep, '納品物/画像'],
      ]
    );
    assert.ok(!detail.data.files.some((f: { id: number }) => f.id === loose));

    await w.upload('後から.pdf', '/案件/納品物');
    const after = await w.app.request(`/api/projects/TASK/files/shares/${res.data.link.id}`, { headers: w.sato });
    assert.equal(after.data.files.length, 2);
  });

  it('refuses files it may not share', async () => {
    const w = await setupWorkspace();
    const ok = await w.upload('a.pdf');
    const other = await w.upload('other.pdf', '/', {}, 'WEB');
    const issueId = (w.sqlite.prepare("SELECT id FROM issues WHERE issue_key = 'TASK-1'").get() as { id: number }).id;
    const attached = await w.upload('attached.pdf', '/', { issue_id: issueId });
    const emptyFolder = await w.mkdir('空');
    const many = Array.from({ length: 51 }, (_, i) => i + 1);

    const cases: [unknown, string][] = [
      [[ok, other], '共有できないファイルが含まれています'],
      [[ok, attached], '共有できないファイルが含まれています'],
      [[ok, 999999], '共有できないファイルが含まれています'],
      [[], '共有するファイルを選択してください'],
      ['1,2', '共有するファイルを選択してください'],
      [many, '一度に選択できるのは50件までです'],
      [[ok, 1.5], 'attachment_ids にはファイルの ID を整数で指定してください'],
      [[emptyFolder], '共有できるファイルがありません'],
    ];
    for (const [ids, message] of cases) {
      const res = await w.share({ attachment_ids: ids });
      assert.equal(res.status, 400, JSON.stringify(ids));
      assert.equal(res.data.error.message, message, JSON.stringify(ids));
    }
    assert.equal((w.sqlite.prepare('SELECT COUNT(*) AS n FROM file_share_links').get() as { n: number }).n, 0);
  });

  it('lets only non-guest members of a project that shares files manage links', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a] });
    const item = `/api/projects/TASK/files/shares/${created.data.link.id}`;
    const calls: [string, string, unknown][] = [
      ['GET', '/api/projects/TASK/files/shares', undefined],
      ['POST', '/api/projects/TASK/files/shares', { attachment_ids: [a] }],
      ['GET', item, undefined],
      ['PATCH', item, { label: 'x' }],
      ['DELETE', item, undefined],
    ];
    const expect = async (headers: Record<string, string>, status: number, code?: string) => {
      for (const [method, path, body] of calls) {
        const res = await w.app.request(path, { method, headers, body });
        assert.equal(res.status, status, `${method} ${path}`);
        if (code) assert.equal(res.data.error.code, code, `${method} ${path}`);
      }
    };
    await expect(w.as('space_guest'), 403, 'FORBIDDEN');
    await expect(w.as('proj_guest'), 403, 'FORBIDDEN');
    await expect(w.as('outsider'), 404);
    await expect({}, 401);
    w.sqlite.prepare("UPDATE projects SET files_enabled = 0 WHERE project_key = 'TASK'").run();
    await expect(w.sato, 403, 'FEATURE_DISABLED');

    w.sqlite.prepare("UPDATE projects SET files_enabled = 1 WHERE project_key = 'TASK'").run();
    const otherProject = await w.app.request(`/api/projects/WEB/files/shares/${created.data.link.id}`, { headers: w.as('admin') });
    assert.equal(otherProject.status, 404);
  });

  it('writes one audit log row for each create, disable, URL reissue and delete', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    w.sqlite.exec('DELETE FROM audit_logs');
    const created = await w.share({ attachment_ids: [a], label: '納品物' });
    const item = `/api/projects/TASK/files/shares/${created.data.link.id}`;
    await w.app.request(item, { method: 'PATCH', headers: w.sato, body: { enabled: false } });
    await w.app.request(item, { method: 'PATCH', headers: w.sato, body: { regenerate: true } });
    await w.app.request(item, { method: 'DELETE', headers: w.sato });
    const rows = w.sqlite.prepare('SELECT action, category, target FROM audit_logs ORDER BY id').all();
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [
        { action: 'ファイル共有リンクを作成', category: 'file', target: 'TASK / 共有リンク 納品物' },
        { action: 'ファイル共有リンクを無効化', category: 'file', target: 'TASK / 共有リンク 納品物' },
        { action: 'ファイル共有リンクのURLを再発行', category: 'file', target: 'TASK / 共有リンク 納品物' },
        { action: 'ファイル共有リンクを削除', category: 'file', target: `TASK / 共有リンク #${created.data.link.id}` },
      ]
    );
  });
});

const PUBLIC_HEADERS = { 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };

function assertPublicHeaders(res: { headers: Headers }, context: string) {
  for (const [name, value] of Object.entries(PUBLIC_HEADERS)) assert.equal(res.headers.get(name), value, `${context}: ${name}`);
}

/** The value of the unlock cookie a response sets, with its attributes. */
function unlockCookie(res: { headers: Headers }): string {
  return res.headers.getSetCookie().find((cookie) => cookie.startsWith('tasklog_fshare=')) ?? '';
}

describe('file share links: public routes', () => {
  async function sharedWorkspace(settings: Record<string, unknown> = {}) {
    const w = await setupWorkspace();
    await w.mkdir('納品物');
    const folder = (w.sqlite.prepare("SELECT id FROM attachments WHERE filename = '納品物'").get() as { id: number }).id;
    const png = await w.upload('図面.png', '/納品物');
    const pdf = await w.upload('見積書.pdf');
    const zip = await w.upload('素材.zip');
    const outside = await w.upload('対象外.pdf');
    const created = await w.share({ attachment_ids: [pdf, folder, zip], label: '納品物', ...settings });
    assert.equal(created.status, 201);
    const token: string = created.data.token;
    const base = `/api/share/files/${token}`;
    return { ...w, png, pdf, zip, outside, token, base, linkId: created.data.link.id as number };
  }

  it('lists the files with the token alone and leaves out who uploaded them and where they live', async () => {
    const w = await sharedWorkspace();
    const res = await w.app.request(w.base);
    assert.equal(res.status, 200);
    assertPublicHeaders(res, 'list');
    assert.deepEqual(
      { ...res.data.share, expires_at: null },
      { label: '納品物', allow_download: true, expires_at: null, file_count: 3, total_bytes: 30 }
    );
    assert.deepEqual(
      res.data.files.map((f: Record<string, unknown>) => ({ ...f, created_at: null })),
      [
        {
          id: w.zip,
          filename: '素材.zip',
          size_bytes: 10,
          content_type: 'application/zip',
          display_dir: '',
          previewable: false,
          created_at: null,
        },
        {
          id: w.pdf,
          filename: '見積書.pdf',
          size_bytes: 10,
          content_type: 'application/pdf',
          display_dir: '',
          previewable: true,
          created_at: null,
        },
        {
          id: w.png,
          filename: '図面.png',
          size_bytes: 10,
          content_type: 'image/png',
          display_dir: '納品物',
          previewable: true,
          created_at: null,
        },
      ]
    );
    for (const hidden of ['uploaded_by', 'uploader_name', 'folder_path', 'r2_key', 'project_id']) {
      assert.ok(!JSON.stringify(res.data).includes(hidden), hidden);
    }
    const counted = w.sqlite.prepare('SELECT access_count, last_accessed_at FROM file_share_links WHERE id = ?').get(w.linkId) as {
      access_count: number;
      last_accessed_at: string | null;
    };
    assert.equal(counted.access_count, 1);
    assert.ok(counted.last_accessed_at);
  });

  it('serves a file with Range, refuses ranges outside it and files outside the link, without the app CSP', async () => {
    const w = await sharedWorkspace();
    const whole = await w.app.request(`${w.base}/items/${w.pdf}`);
    assert.equal(whole.status, 200);
    assert.equal(whole.data, BYTES);
    assert.equal(whole.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(whole.headers.get('Content-Disposition'), `inline; filename*=UTF-8''${encodeURIComponent('見積書.pdf')}`);
    assert.ok(!(whole.headers.get('Content-Security-Policy') ?? '').includes('script-src'));
    assertPublicHeaders(whole, 'item');

    const part = await w.app.request(`${w.base}/items/${w.pdf}`, { headers: { Range: 'bytes=0-3' } });
    assert.equal(part.status, 206);
    assert.equal(part.data, '0123');
    assert.equal(part.headers.get('Content-Range'), 'bytes 0-3/10');
    assertPublicHeaders(part, 'range');

    const beyond = await w.app.request(`${w.base}/items/${w.pdf}`, { headers: { Range: 'bytes=10-' } });
    assert.equal(beyond.status, 416);
    assert.equal(beyond.headers.get('Content-Range'), 'bytes */10');
    assertPublicHeaders(beyond, '416');

    const saved = await w.app.request(`${w.base}/items/${w.pdf}?download=1`);
    assert.equal(saved.headers.get('Content-Disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('見積書.pdf')}`);

    for (const id of [w.outside, 'abc', 999999]) {
      const res = await w.app.request(`${w.base}/items/${id}`);
      assert.equal(res.status, 404, String(id));
      assert.equal(res.data.error.code, 'SHARE_NOT_FOUND', String(id));
      assertPublicHeaders(res, `404 ${id}`);
    }
  });

  it('answers 404 on all three routes while disabled or expired, and again 200 once re-enabled or extended', async () => {
    const w = await sharedWorkspace();
    const routes = () => [
      w.app.request(w.base),
      w.app.request(`${w.base}/items/${w.pdf}`),
      w.app.request(`${w.base}/unlock`, { method: 'POST', body: { password: 'whatever1' } }),
    ];
    const expectAll = async (status: number, context: string) => {
      for (const res of await Promise.all(routes())) {
        assert.equal(res.status, status, context);
        if (status === 404) assert.equal(res.data.error.code, 'SHARE_NOT_FOUND', context);
      }
    };

    assert.equal((await w.patch(w.linkId, { enabled: false })).data.link.status, 'disabled');
    await expectAll(404, 'disabled');
    await w.patch(w.linkId, { enabled: true });
    await expectAll(200, 're-enabled');

    w.sqlite.prepare("UPDATE file_share_links SET expires_at = '2001-01-01 00:00:00' WHERE id = ?").run(w.linkId);
    const listed = await w.app.request('/api/projects/TASK/files/shares', { headers: w.sato });
    assert.equal(listed.data.links[0].status, 'expired');
    await expectAll(404, 'expired');
    await w.patch(w.linkId, { expires_at: '2099-01-01T00:00:00Z' });
    await expectAll(200, 'extended');

    w.sqlite.prepare("UPDATE projects SET files_enabled = 0 WHERE project_key = 'TASK'").run();
    await expectAll(404, 'files turned off');
  });

  it('stops the old URL on reissue and every URL on delete', async () => {
    const w = await sharedWorkspace();
    const reissued = await w.patch(w.linkId, { regenerate: true });
    assert.equal(reissued.status, 200);
    assert.match(reissued.data.token, /^[0-9a-f]{48}$/);
    assert.equal(reissued.data.link.token_prefix, reissued.data.token.slice(0, 6));
    assert.equal((await w.app.request(w.base)).status, 404);
    assert.equal((await w.app.request(`/api/share/files/${reissued.data.token}`)).status, 200);
    assert.equal((await w.patch(w.linkId, { label: '改名' })).data.token, undefined);

    const removed = await w.app.request(`/api/projects/TASK/files/shares/${w.linkId}`, { method: 'DELETE', headers: w.sato });
    assert.deepEqual(removed.data, { ok: true });
    assert.equal((await w.app.request(`/api/share/files/${reissued.data.token}`)).status, 404);
    assert.deepEqual((await w.app.request('/api/projects/TASK/files/shares', { headers: w.sato })).data.links, []);
  });

  it('drops deleted files from the link and keeps the link when none are left', async () => {
    const w = await sharedWorkspace();
    assert.equal((await w.app.request(`/api/attachments/${w.pdf}`, { method: 'DELETE', headers: w.sato })).status, 200);
    const after = await w.app.request(w.base);
    assert.deepEqual(
      after.data.files.map((f: { id: number }) => f.id),
      [w.zip, w.png]
    );
    assert.equal((await w.app.request(`${w.base}/items/${w.pdf}`)).status, 404);

    for (const id of [w.zip, w.png]) await w.app.request(`/api/attachments/${id}`, { method: 'DELETE', headers: w.sato });
    const empty = await w.app.request(w.base);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.files, []);
    assert.equal((await w.app.request('/api/projects/TASK/files/shares', { headers: w.sato })).data.links[0].file_count, 0);
  });

  it('shows nothing of a password link until unlocked, and only to the cookie of that link and password', async () => {
    const w = await sharedWorkspace({ password: 'correct-horse' });
    const locked = await w.app.request(w.base);
    assert.equal(locked.status, 200);
    assert.deepEqual(locked.data, { locked: true });
    assertPublicHeaders(locked, 'locked');
    const blocked = await w.app.request(`${w.base}/items/${w.pdf}`);
    assert.equal(blocked.status, 401);
    assert.equal(blocked.data.error.code, 'PASSWORD_REQUIRED');

    const wrong = await w.app.request(`${w.base}/unlock`, { method: 'POST', body: { password: 'wrong-pass' } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.data.error.code, 'INVALID_PASSWORD');
    assert.equal(unlockCookie(wrong), '');

    const right = await w.app.request(`${w.base}/unlock`, { method: 'POST', body: { password: 'correct-horse' } });
    assert.equal(right.status, 200);
    const cookie = unlockCookie(right);
    const attributes = cookie.split(';').map((part) => part.trim());
    assert.ok(attributes.includes('HttpOnly'), cookie);
    assert.ok(attributes.includes('SameSite=Strict'), cookie);
    assert.ok(attributes.includes(`Path=/api/share/files/${w.token}`), cookie);
    assert.ok(attributes.includes('Max-Age=43200'), cookie);
    const unlocked = { Cookie: attributes[0] };

    const listed = await w.app.request(w.base, { headers: unlocked });
    assert.equal(listed.data.files.length, 3);
    assert.equal((await w.app.request(`${w.base}/items/${w.pdf}`, { headers: unlocked })).status, 200);

    const other = await w.share({ attachment_ids: [w.pdf], password: 'correct-horse' });
    assert.deepEqual((await w.app.request(`/api/share/files/${other.data.token}`, { headers: unlocked })).data, { locked: true });

    await w.patch(w.linkId, { password: 'another-pass' });
    assert.deepEqual((await w.app.request(w.base, { headers: unlocked })).data, { locked: true });
    const cleared = await w.patch(w.linkId, { password: null });
    assert.equal(cleared.data.link.has_password, false);
    assert.equal((await w.app.request(w.base)).data.files.length, 3);
  });

  it('answers 429 with Retry-After after 10 wrong passwords from one address, even to the right one', async () => {
    const w = await sharedWorkspace({ password: 'correct-horse' });
    for (let i = 0; i < 10; i++) {
      const res = await w.app.request(`${w.base}/unlock`, { method: 'POST', body: { password: `wrong-${i}` } });
      assert.equal(res.status, 401, `attempt ${i + 1}`);
    }
    const limited = await w.app.request(`${w.base}/unlock`, { method: 'POST', body: { password: 'correct-horse' } });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('Retry-After')) > 0);
    assertPublicHeaders(limited, '429');
  });

  it('serves only what a browser shows inline when downloads are off', async () => {
    const w = await sharedWorkspace({ allow_download: false });
    const listed = await w.app.request(w.base);
    assert.equal(listed.data.share.allow_download, false);
    assert.deepEqual(
      listed.data.files.map((f: { filename: string; previewable: boolean }) => [f.filename, f.previewable]),
      [
        ['素材.zip', false],
        ['見積書.pdf', true],
        ['図面.png', true],
      ]
    );
    const saved = await w.app.request(`${w.base}/items/${w.png}?download=1`);
    assert.equal(saved.status, 403);
    assert.equal(saved.data.error.code, 'DOWNLOAD_DISABLED');
    const shown = await w.app.request(`${w.base}/items/${w.png}`);
    assert.equal(shown.status, 200);
    assert.equal(shown.headers.get('Content-Disposition'), `inline; filename*=UTF-8''${encodeURIComponent('図面.png')}`);
    const archive = await w.app.request(`${w.base}/items/${w.zip}`);
    assert.equal(archive.status, 403);
    assert.equal(archive.data.error.code, 'PREVIEW_UNAVAILABLE');
    assertPublicHeaders(archive, 'preview unavailable');
  });

  it('answers 429 to the 31st unknown token from one address', async () => {
    const w = await setupWorkspace();
    for (let i = 0; i < 30; i++) {
      const res = await w.app.request(`/api/share/files/${'0'.repeat(47)}${i % 10}`);
      assert.equal(res.status, 404, `miss ${i + 1}`);
    }
    const limited = await w.app.request(`/api/share/files/${'1'.repeat(48)}`);
    assert.equal(limited.status, 429);
  });

  it('serves the public list to a session that still has to set up the MFA the organization requires', async () => {
    const w = await sharedWorkspace();
    w.sqlite.prepare('UPDATE org_settings SET require_mfa = 1 WHERE id = 1').run();
    const session = await createSession(w.DB, w.idOf('sato'), 'password');
    const res = await w.app.request(w.base, { headers: { Cookie: `tasklog_session=${session.token}` } });
    assert.equal(res.status, 200);
    assert.equal(res.data.files.length, 3);
  });

  it('rejects oversized unlock passwords as 401 while still counting attempts', async () => {
    const w = await sharedWorkspace({ password: 'correct-horse' });
    const huge = 'a'.repeat(10_000);
    for (let i = 0; i < 10; i++) {
      const res = await w.app.request(`${w.base}/unlock`, { method: 'POST', body: { password: huge } });
      assert.equal(res.status, 401, `attempt ${i + 1}`);
      assert.equal(res.data.error.code, 'INVALID_PASSWORD');
    }
    const limited = await w.app.request(`${w.base}/unlock`, { method: 'POST', body: { password: 'correct-horse' } });
    assert.equal(limited.status, 429);
  });

  it('does not include sibling folders with shared prefixes and enforces the 200-file expansion cap', async () => {
    const w = await setupWorkspace();
    const targetDir = await w.mkdir('dir');
    await w.mkdir('sub', '/dir');
    for (const sibling of ['dir0', 'dir-2', 'dir.old', 'dirあ']) {
      await w.mkdir(sibling);
      await w.upload(`${sibling}.pdf`, `/${sibling}`);
    }
    const inside = await w.upload('inside.pdf', '/dir');
    const nested = await w.upload('nested.pdf', '/dir/sub');

    const res = await w.share({ attachment_ids: [targetDir] });
    assert.equal(res.status, 201);
    const detail = await w.app.request(`/api/projects/TASK/files/shares/${res.data.link.id}`, { headers: w.sato });
    assert.deepEqual(
      detail.data.files.map((f: { id: number }) => f.id),
      [inside, nested]
    );

    // 200 distinct files (with a duplicate selection) succeed; 201 fails with 400.
    const bigDir = await w.mkdir('big');
    const taskId = (w.sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
    const satoId = w.idOf('sato');
    const insertFile = w.sqlite.prepare(
      "INSERT INTO attachments (project_id, folder_path, is_shared_file, is_folder, filename, content_type, size_bytes, r2_key, uploaded_by) VALUES (?, '/big', 1, 0, ?, 'application/pdf', 10, ?, ?)"
    );
    let firstFileId = 0;
    for (let i = 1; i <= 200; i++) {
      const info = insertFile.run(taskId, `f${String(i).padStart(3, '0')}.pdf`, `big/${i}`, satoId);
      if (i === 1) firstFileId = Number(info.lastInsertRowid);
    }
    const atCap = await w.share({ attachment_ids: [bigDir, firstFileId] });
    assert.equal(atCap.status, 201);
    assert.equal(atCap.data.link.file_count, 200);

    insertFile.run(taskId, 'f201.pdf', 'big/201', satoId);
    const overCap = await w.share({ attachment_ids: [bigDir] });
    assert.equal(overCap.status, 400);
    assert.equal(overCap.data.error.message, '共有できるファイルは200件までです');
  });

  it('uses indexes for IN_FOLDER and list ordering, stays within D1/R2 budgets, and handles R2 size drift', async () => {
    const { DB: rawDB, sqlite } = createMemoryDb();
    await seedDemoDataIfEmpty({ DB: rawDB });
    const taskId = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
    const satoId = (sqlite.prepare("SELECT id FROM users WHERE user_id = 'sato'").get() as { id: number }).id;
    const sato = { 'X-API-Key': issueApiKey(sqlite, satoId) };

    // Verify query plans against realistic row counts so the planner exercises indexes.
    const insAtt = sqlite.prepare(
      'INSERT INTO attachments (project_id, folder_path, is_shared_file, is_folder, filename, size_bytes, r2_key, uploaded_by) VALUES (?, ?, 1, 0, ?, 10, ?, ?)'
    );
    for (let d = 0; d < 20; d++) {
      for (let i = 0; i < 10; i++) insAtt.run(taskId, `/d${d}`, `f${i}.pdf`, `k/${d}/${i}`, satoId);
    }
    const insLink = sqlite.prepare(
      'INSERT INTO file_share_links (project_id, token_hash, token_prefix, label, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    for (let l = 1; l <= 40; l++) {
      insLink.run(taskId, `h${l}`, `p${l}`, `L${l}`, satoId, `2026-12-01 00:${String(l).padStart(2, '0')}:00`, '2026-12-01 00:00:00');
    }
    sqlite.exec('ANALYZE;');

    const folderPlan = (
      sqlite
        .prepare(`EXPLAIN QUERY PLAN SELECT id, filename, folder_path FROM attachments WHERE ${IN_FOLDER} AND is_folder = 0`)
        .all(...inFolderBinds(taskId, '/d5')) as { detail: string }[]
    ).map((r) => r.detail);
    assert.ok(
      folderPlan.some((d) => /idx_attachments_project.*folder_path=/.test(d)) &&
        folderPlan.some((d) => /idx_attachments_project.*folder_path>\? AND folder_path<\?/.test(d)),
      `IN_FOLDER did not use folder_path index range: ${folderPlan.join(' | ')}`
    );

    const listPlan = (
      sqlite
        .prepare(
          `EXPLAIN QUERY PLAN SELECT l.*, u.name AS created_by_name,
             (SELECT COUNT(*) FROM file_share_link_items it WHERE it.link_id = l.id) AS file_count
           FROM file_share_links l LEFT JOIN users u ON u.id = l.created_by
           WHERE l.project_id = ? ORDER BY l.created_at DESC, l.id DESC`
        )
        .all(taskId) as { detail: string }[]
    ).map((r) => r.detail);
    assert.ok(
      listPlan.some((d) => /idx_file_share_links_project/.test(d)),
      `list query missed index: ${listPlan.join(' | ')}`
    );
    assert.ok(!listPlan.some((d) => /USE TEMP B-TREE FOR ORDER BY/.test(d)), `list query used temp B-tree: ${listPlan.join(' | ')}`);

    // Instrument D1 round-trips and R2 head/get calls.
    let d1RT = 0;
    let r2Head = 0;
    let r2Get = 0;
    const reset = () => {
      d1RT = 0;
      r2Head = 0;
      r2Get = 0;
    };
    const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(stmt, {
        get(target, prop, receiver) {
          if (prop === 'bind') return (...args: unknown[]) => wrapStmt(target.bind(...args));
          if (prop === 'first' || prop === 'all' || prop === 'run') {
            return (...args: unknown[]) => {
              d1RT += 1;
              return (Reflect.get(target, prop, target) as (...a: unknown[]) => unknown)(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    const DB = {
      prepare: (sql: string) => wrapStmt(rawDB.prepare(sql)),
      batch: (stmts: D1PreparedStatement[]) => {
        d1RT += 1;
        return rawDB.batch(stmts);
      },
    } as unknown as D1Database;

    const rawBucket = createMemoryBucket();
    let throw10039 = false;
    const STORAGE = {
      ...rawBucket,
      head: (key: string) => {
        r2Head += 1;
        return rawBucket.head(key);
      },
      get: (key: string, opts?: Parameters<typeof rawBucket.get>[1]) => {
        r2Get += 1;
        if (
          throw10039 &&
          opts?.range &&
          'offset' in opts.range &&
          (opts.range.offset ?? 0) >= (rawBucket.objects.get(key)?.byteLength ?? 0)
        ) {
          return Promise.reject(new Error('get: The requested range is not satisfiable (10039)'));
        }
        return rawBucket.get(key, opts);
      },
    };

    const app = createRouteApp({ DB, STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/projects/:key/files/upload': uploadRoute,
      '/api/projects/:key/files/shares': sharesRoute,
      '/api/projects/:key/files/shares/:id': shareItemRoute,
      '/api/share/files/:token': publicShareRoute,
      '/api/share/files/:token/unlock': publicUnlockRoute,
      '/api/share/files/:token/items/:id': publicItemRoute,
    });

    const up = await app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: sato,
      body: { filename: 'clip.mp4', folder: '/', content_type: 'video/mp4', content_base64: Buffer.from(BYTES).toString('base64') },
    });
    const fileId: number = up.data.attachment.id;
    const created = await app.request('/api/projects/TASK/files/shares', {
      method: 'POST',
      headers: sato,
      body: { attachment_ids: [fileId] },
    });
    const token: string = created.data.token;

    // Hot path: Range item fetch uses 1 handler D1 batch (+1 middleware = 2) and 1 R2 get (0 head).
    reset();
    const part = await app.request(`/api/share/files/${token}/items/${fileId}`, { headers: { Range: 'bytes=2-5' } });
    assert.equal(part.status, 206);
    assert.equal(part.data, '2345');
    assert.equal(d1RT, 2);
    assert.equal(r2Head, 0);
    assert.equal(r2Get, 1);

    // Unlock reserves an attempt before checking the password: a right one also settles it (+1 middleware = 4), a wrong one keeps it (= 3).
    const pwRes = await app.request('/api/projects/TASK/files/shares', {
      method: 'POST',
      headers: sato,
      body: { attachment_ids: [fileId], password: 'correct-horse' },
    });
    const pwToken: string = pwRes.data.token;
    reset();
    assert.equal(
      (await app.request(`/api/share/files/${pwToken}/unlock`, { method: 'POST', body: { password: 'correct-horse' } })).status,
      200
    );
    assert.equal(d1RT, 4);
    reset();
    assert.equal(
      (await app.request(`/api/share/files/${pwToken}/unlock`, { method: 'POST', body: { password: 'wrong-pass' } })).status,
      401
    );
    assert.equal(d1RT, 3);

    // R2 size drift: recorded size_bytes differs from R2 object size (both too small and 10039 too large).
    sqlite.prepare('UPDATE attachments SET size_bytes = 5 WHERE id = ?').run(fileId);
    const smallDrift = await app.request(`/api/share/files/${token}/items/${fileId}`, { headers: { Range: 'bytes=0-9' } });
    assert.equal(smallDrift.status, 206);
    assert.equal(smallDrift.data, BYTES);
    assert.equal(smallDrift.headers.get('Content-Range'), 'bytes 0-9/10');

    sqlite.prepare('UPDATE attachments SET size_bytes = 50 WHERE id = ?').run(fileId);
    throw10039 = true;
    const largeDrift = await app.request(`/api/share/files/${token}/items/${fileId}`, { headers: { Range: 'bytes=20-25' } });
    assert.equal(largeDrift.status, 416);
    assert.equal(largeDrift.headers.get('Content-Range'), 'bytes */10');

    // A miss-blocked IP receives 429 without incrementing fshare:item.
    sqlite.prepare('DELETE FROM rate_limits').run();
    sqlite
      .prepare("INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES ('fshare:miss:203.0.113.9', 30, '2099-01-01 00:00:00')")
      .run();
    const blocked = await app.request(`/api/share/files/${token}/items/${fileId}`, {
      headers: { 'CF-Connecting-IP': '203.0.113.9' },
    });
    assert.equal(blocked.status, 429);
    const itemBucket = sqlite.prepare("SELECT count FROM rate_limits WHERE bucket_key = 'fshare:item:203.0.113.9'").get();
    assert.equal(itemBucket, undefined);
  });
});

/**
 * `raw`, with `around` wrapped around every call that reaches the database. `around` gets the SQL of the statements
 * the call runs and the values bound to each, so a test can hold one request at a chosen point while another one runs.
 */
function aroundDb(
  raw: D1Database,
  around: (sqls: string[], run: () => Promise<unknown>, binds: unknown[][]) => Promise<unknown>
): D1Database {
  const original = new WeakMap<object, { stmt: D1PreparedStatement; sql: string; values: unknown[] }>();
  const wrap = (stmt: D1PreparedStatement, sql: string, values: unknown[]): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        if (prop === 'bind') return (...args: unknown[]) => wrap(target.bind(...args), sql, args);
        if (prop === 'first' || prop === 'all' || prop === 'run') {
          const call: (...a: unknown[]) => Promise<unknown> = target[prop];
          return (...args: unknown[]) => around([sql], () => call.apply(target, args), [values]);
        }
        return Reflect.get(target, prop, target);
      },
    });
    original.set(proxy, { stmt, sql, values });
    return proxy;
  };
  return {
    prepare: (sql: string) => wrap(raw.prepare(sql), sql, []),
    batch: (stmts: D1PreparedStatement[]) => {
      const inner = stmts.map((stmt) => original.get(stmt) ?? { stmt, sql: '', values: [] });
      return around(
        inner.map(({ sql }) => sql),
        () => raw.batch(inner.map(({ stmt }) => stmt)),
        inner.map(({ values }) => values)
      );
    },
  } as unknown as D1Database;
}

/** Adds `count` shared files, or folders when `isFolder` is 1, straight into `folder` of TASK. */
function putRows(w: Workspace, folder: string, isFolder: 0 | 1, count: number): void {
  const taskId = (w.sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
  const insert = w.sqlite.prepare(
    'INSERT INTO attachments (project_id, folder_path, is_shared_file, is_folder, filename, size_bytes, r2_key) VALUES (?, ?, 1, ?, ?, 10, ?)'
  );
  for (let i = 0; i < count; i++)
    insert.run(taskId, folder, isFolder, isFolder ? `sub${i}` : `f${i}.pdf`, isFolder ? '' : `k${folder}/${i}`);
}

/** Issues a link to `ids` and returns, for each read of attachments it made, the SQLite plan. */
async function expansionPlans(w: Workspace, ids: number[]) {
  w.sqlite.exec('ANALYZE;');
  const reads: { sql: string; values: unknown[] }[] = [];
  const DB = aroundDb(w.DB, (sqls, run, binds) => {
    sqls.forEach((sql, i) => {
      if (/^\s*(WITH|SELECT)\b/.test(sql) && sql.includes('attachments')) reads.push({ sql, values: binds[i] });
    });
    return run();
  });
  const app = createRouteApp({ DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/projects/:key/files/shares': sharesRoute,
  });
  const created = await app.request('/api/projects/TASK/files/shares', { method: 'POST', headers: w.sato, body: { attachment_ids: ids } });
  assert.ok(reads.length > 0);
  const plans = reads.map(({ sql, values }) => ({
    sql,
    plan: w.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(values as never[])) as { parent: number; detail: string }[],
  }));
  return { created, plans };
}

type RouteApp = ReturnType<typeof createRouteApp>;

/** Unlock attempts on the link of `token`, each from the address given. */
function passwordTries(app: RouteApp, token: string) {
  const send = (ip: string, password: string) =>
    app.request(`/api/share/files/${token}/unlock`, { method: 'POST', headers: { 'CF-Connecting-IP': ip }, body: { password } });
  const wrong = (ip: string) => send(ip, 'wrong-pass-0');
  return {
    send,
    wrong,
    /** Sends `times` wrong passwords one after another, each answered 401. */
    async fail(ip: string, times: number) {
      for (let i = 0; i < times; i++) assert.equal((await wrong(ip)).status, 401, `${ip} attempt ${i + 1}`);
    },
    /** How many wrong passwords from `ip` are still answered 401 before the first 429. */
    async allowed(ip: string): Promise<number> {
      let count = 0;
      while (count < 12 && (await wrong(ip)).status === 401) count += 1;
      return count;
    },
  };
}

/** Resolves for everyone once `parties` callers wait, or after `timeoutMs` when fewer ever arrive. */
function barrier(parties: number, timeoutMs = 1000): () => Promise<void> {
  let waiting = 0;
  let release = () => {};
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  const timer = setTimeout(() => release(), timeoutMs);
  return async () => {
    waiting += 1;
    if (waiting >= parties) {
      clearTimeout(timer);
      release();
    }
    await open;
  };
}

describe('file share links: concurrent and unusual requests', () => {
  it('keeps every concurrent change: a reissue, a disable and a new label all survive each other', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a], label: '元のラベル' });
    const item = `/api/projects/TASK/files/shares/${created.data.link.id}`;
    const arrive = barrier(3);
    const DB = aroundDb(w.DB, async (sqls, run) => {
      if (sqls.some((sql) => /^\s*UPDATE file_share_links\b/.test(sql))) await arrive();
      return run();
    });
    const app = createRouteApp({ DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/projects/:key/files/shares/:id': shareItemRoute,
    });

    const [reissued, disabled, relabelled] = await Promise.all([
      app.request(item, { method: 'PATCH', headers: w.sato, body: { regenerate: true } }),
      app.request(item, { method: 'PATCH', headers: w.sato, body: { enabled: false } }),
      app.request(item, { method: 'PATCH', headers: w.sato, body: { label: '新しいラベル' } }),
    ]);
    assert.deepEqual([reissued.status, disabled.status, relabelled.status], [200, 200, 200]);
    const detail = await w.app.request(item, { headers: w.sato });
    assert.deepEqual(
      {
        label: detail.data.link.label,
        status: detail.data.link.status,
        token_prefix: detail.data.link.token_prefix,
      },
      { label: '新しいラベル', status: 'disabled', token_prefix: reissued.data.token.slice(0, 6) }
    );
  });

  it('expands a folder as it is when its files are read, never with the files of a folder that took its place', async () => {
    const w = await setupWorkspace();
    const folderA = await w.mkdir('A');
    const folderB = await w.mkdir('B');
    await w.upload('a.pdf', '/A');
    await w.upload('b.pdf', '/B');
    let moved = false;
    const DB = aroundDb(w.DB, async (sqls, run) => {
      const result = await run();
      if (!moved && sqls.some((sql) => sql.includes('FROM attachments') && sql.includes('json_each'))) {
        moved = true;
        for (const [id, filename] of [
          [folderA, 'A-old'],
          [folderB, 'A'],
        ] as const) {
          const res = await w.app.request(`/api/attachments/${id}`, {
            method: 'PATCH',
            headers: w.sato,
            body: { filename },
          });
          assert.equal(res.status, 200);
        }
      }
      return result;
    });
    const app = createRouteApp({ DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/projects/:key/files/shares': sharesRoute,
    });

    const created = await app.request('/api/projects/TASK/files/shares', {
      method: 'POST',
      headers: w.sato,
      body: { attachment_ids: [folderA] },
    });
    assert.equal(moved, true, 'the folders moved while the link was being issued');
    assert.equal(created.status, 201);
    const detail = await w.app.request(`/api/projects/TASK/files/shares/${created.data.link.id}`, {
      headers: w.sato,
    });
    assert.deepEqual(
      detail.data.files.map((file: { filename: string; display_dir: string }) => [file.filename, file.display_dir]),
      [['a.pdf', 'A-old']]
    );
  });

  it('shares every file of a folder renamed while the link is issued', async () => {
    const w = await setupWorkspace();
    const folder = await w.mkdir('A');
    const inside = await w.upload('a.pdf', '/A');
    const single = await w.upload('single.pdf');
    let held = 0;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const DB = aroundDb(w.DB, async (sqls, run) => {
      if (sqls.some((sql) => sql.startsWith('UPDATE attachments SET filename'))) {
        held += 1;
        await released;
      }
      return run();
    });
    const app = createRouteApp({ DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/attachments/:id': attachmentRoute,
    });

    const renaming = app.request(`/api/attachments/${folder}`, { method: 'PATCH', headers: w.sato, body: { filename: 'B' } });
    for (let wait = 0; held === 0 && wait < 100; wait++) await Bun.sleep(10);
    assert.equal(held, 1, 'the rename is between its reads and its writes');
    const created = await w.share({ attachment_ids: [folder, single] });
    release();
    assert.equal((await renaming).status, 200);

    assert.equal(created.status, 201, JSON.stringify(created.data));
    const detail = await w.app.request(`/api/projects/TASK/files/shares/${created.data.link.id}`, { headers: w.sato });
    assert.deepEqual(
      detail.data.files.map((file: { filename: string; display_dir: string }) => [file.filename, file.display_dir]),
      [
        ['single.pdf', ''],
        ['a.pdf', 'A'],
      ]
    );
    assert.deepEqual(
      w.sqlite
        .prepare('SELECT filename, folder_path FROM attachments WHERE id IN (?, ?) ORDER BY id')
        .all(folder, inside)
        .map((row) => ({ ...row })),
      [
        { filename: 'B', folder_path: '/' },
        { filename: 'a.pdf', folder_path: '/B' },
      ]
    );
  });

  it('issues the link when only a selected file, not a folder, changes while the folders are read', async () => {
    const w = await setupWorkspace();
    const folder = await w.mkdir('A');
    await w.upload('a.pdf', '/A');
    const single = await w.upload('s.pdf');
    let renames = 0;
    const DB = aroundDb(w.DB, async (sqls, run) => {
      const result = await run();
      if (sqls.some((sql) => sql.includes('FROM attachments') && sql.includes('json_each'))) {
        renames++;
        const res = await w.app.request(`/api/attachments/${single}`, {
          method: 'PATCH',
          headers: w.sato,
          body: { filename: `s${renames}.pdf` },
        });
        assert.equal(res.status, 200);
      }
      return result;
    });
    const app = createRouteApp({ DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/projects/:key/files/shares': sharesRoute,
    });

    const created = await app.request('/api/projects/TASK/files/shares', {
      method: 'POST',
      headers: w.sato,
      body: { attachment_ids: [single, folder] },
    });
    assert.deepEqual([created.status, created.data.link?.label, renames], [201, 's1.pdf ほか 1 件', 2], JSON.stringify(created.data));
    const detail = await w.app.request(`/api/projects/TASK/files/shares/${created.data.link.id}`, { headers: w.sato });
    assert.deepEqual(
      detail.data.files.map((file: { filename: string; display_dir: string }) => [file.filename, file.display_dir]),
      [
        ['s2.pdf', ''],
        ['a.pdf', 'A'],
      ]
    );
  });

  it('refuses with 409 when a selected folder keeps moving while its files are read', async () => {
    const w = await setupWorkspace();
    const folder = await w.mkdir('A');
    await w.upload('a.pdf', '/A');
    let renames = 0;
    const DB = aroundDb(w.DB, async (sqls, run) => {
      const result = await run();
      if (sqls.some((sql) => sql.includes('FROM attachments') && sql.includes('json_each'))) {
        renames++;
        const res = await w.app.request(`/api/attachments/${folder}`, {
          method: 'PATCH',
          headers: w.sato,
          body: { filename: `A${renames}` },
        });
        assert.equal(res.status, 200);
      }
      return result;
    });
    const app = createRouteApp({ DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/projects/:key/files/shares': sharesRoute,
    });

    const created = await app.request('/api/projects/TASK/files/shares', {
      method: 'POST',
      headers: w.sato,
      body: { attachment_ids: [folder] },
    });
    assert.deepEqual([created.status, created.data.error.code, renames], [409, 'CONFLICT', 4]);
    assert.equal((w.sqlite.prepare('SELECT COUNT(*) AS n FROM file_share_links').get() as { n: number }).n, 0);
  });

  it('lets only the attempts left through when wrong passwords arrive at once, per address and per link', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a], password: 'correct-horse' });
    const tries = passwordTries(w.app, created.data.token);
    const statuses = (answers: { status: number }[]) => answers.map((res) => res.status).sort((x, y) => x - y);

    await tries.fail('203.0.113.7', 9);
    const fromOne = await Promise.all(Array.from({ length: 5 }, () => tries.wrong('203.0.113.7')));
    assert.deepEqual(statuses(fromOne), [401, 429, 429, 429, 429]);
    const refused = await Promise.all(Array.from({ length: 20 }, () => tries.wrong('203.0.113.7')));
    assert.deepEqual([...new Set(statuses(refused))], [429]);

    // The link has 10 failures, none from the refused attempts. 89 more from other addresses leave one place.
    for (let n = 1; n <= 8; n++) await tries.fail(`198.51.100.${n}`, 10);
    await tries.fail('198.51.100.9', 9);
    const fromMany = await Promise.all([11, 12, 13, 14, 15].map((n) => tries.wrong(`198.51.100.${n}`)));
    assert.deepEqual(statuses(fromMany), [401, 429, 429, 429, 429]);
    // The addresses the full link refused were not counted: on another link they have every attempt left.
    const other = await w.share({ attachment_ids: [a], password: 'correct-horse' });
    const otherTries = passwordTries(w.app, other.data.token);
    const left = [];
    for (const n of [11, 12, 13, 14, 15]) left.push(await otherTries.allowed(`198.51.100.${n}`));
    assert.deepEqual(
      left.sort((x, y) => x - y),
      [9, 10, 10, 10, 10]
    );

    // A right password forgives the failures of its address before it, and none of the link's.
    const third = await w.share({ attachment_ids: [a], password: 'battery-staple' });
    const thirdTries = passwordTries(w.app, third.data.token);
    for (let n = 1; n <= 9; n++) await thirdTries.fail(`198.51.101.${n}`, 10);
    await thirdTries.fail('198.51.101.10', 4);
    await thirdTries.fail('192.0.2.10', 3);
    assert.equal((await thirdTries.send('192.0.2.10', 'battery-staple')).status, 200);
    assert.equal(await otherTries.allowed('192.0.2.10'), 10);
    assert.deepEqual(
      await Promise.all([1, 2, 3, 4].map((n) => thirdTries.wrong(`198.51.102.${n}`).then((res) => res.status))),
      [401, 401, 401, 429]
    );
  });

  it('answers 404 for a link that is not there, before looking at what the change asks', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a] });
    const missing = created.data.link.id + 1000;
    const send = (id: number, body: unknown) =>
      w.app.request(`/api/projects/TASK/files/shares/${id}`, { method: 'PATCH', headers: w.sato, body: body as Record<string, unknown> });
    for (const body of [{ label: 'x'.repeat(101) }, { expires_at: 'tomorrow' }, { password: 'short' }, []]) {
      const res = await send(missing, body);
      assert.deepEqual([res.status, res.data.error.code], [404, 'NOT_FOUND'], JSON.stringify(body));
      const there = await send(created.data.link.id, body);
      assert.deepEqual([there.status, there.data.error.code], [400, 'INVALID_INPUT'], JSON.stringify(body));
    }
  });

  it('shares the files of a folder whose parent path was saved with a trailing slash, or with no path at all', async () => {
    const w = await setupWorkspace();
    const below = await w.mkdir('下位', '/親//');
    assert.equal(
      (w.sqlite.prepare('SELECT folder_path FROM attachments WHERE id = ?').get(below) as { folder_path: string }).folder_path,
      '/親/'
    );
    await w.upload('below.pdf', '/親/下位');
    const taskId = (w.sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
    const rootless = (
      w.sqlite
        .prepare(
          "INSERT INTO attachments (project_id, folder_path, is_shared_file, is_folder, filename) VALUES (?, NULL, 1, 1, 'パスなし') RETURNING id"
        )
        .get(taskId) as { id: number }
    ).id;
    await w.upload('rootless.pdf', '/パスなし');

    for (const [folder, expected] of [
      [below, [['below.pdf', '下位']]],
      [rootless, [['rootless.pdf', 'パスなし']]],
    ] as const) {
      const created = await w.share({ attachment_ids: [folder] });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const detail = await w.app.request(`/api/projects/TASK/files/shares/${created.data.link.id}`, { headers: w.sato });
      assert.deepEqual(
        detail.data.files.map((file: { filename: string; display_dir: string }) => [file.filename, file.display_dir]),
        expected
      );
    }
  });

  it('reads a large folder only up to the limit, without sorting or numbering every file in it', async () => {
    const w = await setupWorkspace();
    const folders: number[] = [];
    let parent = '/';
    for (let depth = 1; depth <= 20; depth++) {
      folders.push(await w.mkdir(`l${depth}`, parent));
      parent = parent === '/' ? `/l${depth}` : `${parent}/l${depth}`;
    }
    putRows(w, parent, 0, 2000);

    const { created, plans } = await expansionPlans(w, folders);
    assert.deepEqual([created.status, created.data.error.code], [400, 'INVALID_INPUT']);
    for (const { sql, plan } of plans) {
      assert.ok(!plan.some((row) => /SCAN (attachments|c)\b/.test(row.detail)), `${sql}\n${plan.map((row) => row.detail).join('\n')}`);
      assert.ok(
        !plan.some((row) => /TEMP B-TREE/.test(row.detail) && row.parent !== 0),
        `${sql}\n${plan.map((row) => row.detail).join('\n')}`
      );
    }
  });

  it('names a link after the file its list shows first, in the byte order of the database', async () => {
    const w = await setupWorkspace();
    const folder = await w.mkdir('J');
    await w.upload('𠮷.txt', '/J');
    await w.upload('﨑.txt', '/J');

    const created = await w.share({ attachment_ids: [folder] });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const detail = await w.app.request(`/api/projects/TASK/files/shares/${created.data.link.id}`, { headers: w.sato });
    assert.deepEqual(
      [created.data.link.label, detail.data.files.map((file: { filename: string }) => file.filename)],
      ['﨑.txt ほか 1 件', ['﨑.txt', '𠮷.txt']]
    );
  });

  it('skips the folders below a selected folder when looking for its files', async () => {
    const w = await setupWorkspace();
    const flat = await w.mkdir('flat');
    const deep = await w.mkdir('deep');
    putRows(w, '/flat', 1, 300);
    for (let i = 0; i < 300; i++) putRows(w, `/deep/d${i}`, 1, 1);

    const { created, plans } = await expansionPlans(w, [flat, deep]);
    assert.deepEqual([created.status, created.data.error.message], [400, '共有できるファイルがありません']);
    const searches = plans.flatMap(({ plan }) => plan.map((row) => row.detail)).filter((detail) => detail.includes('folder_path'));
    assert.ok(searches.length >= 2, searches.join('\n'));
    // Read off the index that holds the shared files only, so no folder row is passed.
    for (const detail of searches) assert.match(detail, /INDEX idx_attachments_shared_files \(project_id=\? AND folder_path/);
  });

  it('keeps the recent files of the files page on their own index when the statistics predate the share index', async () => {
    const w = await setupWorkspace();
    for (let i = 0; i < 30; i++) {
      putRows(w, `/f${i}`, 0, 90);
      putRows(w, `/f${i}`, 1, 10);
    }
    const issueFile = w.sqlite.prepare(
      "INSERT INTO attachments (project_id, is_shared_file, is_folder, filename) SELECT id, 0, 0, ? FROM projects WHERE project_key = 'TASK'"
    );
    for (let i = 0; i < 2000; i++) issueFile.run(`issue${i}.pdf`);
    const migration = readFileSync(path.join(import.meta.dirname, '../../db/migrations/0012_file_share_links.sql'), 'utf8');
    const shareIndex = migration.match(/CREATE INDEX IF NOT EXISTS idx_attachments_shared_files [^;]*;/)![0];
    w.sqlite.exec('DROP INDEX idx_attachments_shared_files; ANALYZE;');

    const reads: { sql: string; values: unknown[] }[] = [];
    const DB = aroundDb(w.DB, (sqls, run, binds) => {
      sqls.forEach((sql, i) => {
        if (sql.includes('ORDER BY a.created_at DESC LIMIT 8')) reads.push({ sql, values: binds[i] });
      });
      return run();
    });
    const app = createRouteApp({ DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/projects/:key/files': filesRoute,
    });
    const page = await app.request('/api/projects/TASK/files', { headers: w.sato });
    assert.deepEqual([page.status, page.data.recentFiles.length, reads.length], [200, 8, 1]);
    const plan = () =>
      (w.sqlite.prepare(`EXPLAIN QUERY PLAN ${reads[0].sql}`).all(...(reads[0].values as never[])) as { detail: string }[]).map(
        (row) => row.detail
      );
    const before = plan();
    w.sqlite.exec(shareIndex);
    assert.deepEqual(plan(), before);
  });

  it('answers 404 to a password for a link deleted or disabled while the attempt was being recorded', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    for (const [change, init] of [
      ['delete', { method: 'DELETE' }],
      ['disable', { method: 'PATCH', body: { enabled: false } }],
    ] as const) {
      const created = await w.share({ attachment_ids: [a], password: 'correct-horse' });
      let held = 0;
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const DB = aroundDb(w.DB, async (sqls, run) => {
        if (sqls.some((sql) => sql.includes('INSERT INTO file_share_unlock_attempts'))) {
          held += 1;
          await released;
        }
        return run();
      });
      const app = createRouteApp({ DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
        '/api/share/files/:token/unlock': publicUnlockRoute,
      });

      const unlocking = passwordTries(app, created.data.token).send('203.0.113.30', 'correct-horse');
      for (let wait = 0; held === 0 && wait < 100; wait++) await Bun.sleep(10);
      assert.equal(held, 1, `${change}: the attempt is about to be recorded`);
      const res = await w.app.request(`/api/projects/TASK/files/shares/${created.data.link.id}`, { ...init, headers: w.sato });
      assert.equal(res.status, 200, change);
      release();
      const answer = await unlocking;
      assert.deepEqual([answer.status, answer.data.error?.code], [404, 'SHARE_NOT_FOUND'], change);
      assert.equal(answer.headers.get('Set-Cookie'), null, change);
    }
    assert.equal((w.sqlite.prepare('SELECT COUNT(*) AS n FROM file_share_unlock_attempts').get() as { n: number }).n, 0);
  });

  it('keeps counting the failures of an address on a link that was deleted', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const first = await w.share({ attachment_ids: [a], password: 'correct-horse' });
    const second = await w.share({ attachment_ids: [a], password: 'correct-horse' });
    await passwordTries(w.app, first.data.token).fail('203.0.113.40', 1);
    await passwordTries(w.app, second.data.token).fail('203.0.113.40', 1);

    const deleted = await w.app.request(`/api/projects/TASK/files/shares/${first.data.link.id}`, { method: 'DELETE', headers: w.sato });
    assert.equal(deleted.status, 200);
    assert.equal(await passwordTries(w.app, second.data.token).allowed('203.0.113.40'), 8);
  });

  it('keeps counting a wrong password sent after right ones, however the right ones overlap', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a], password: 'correct-horse' });
    let holding = true;
    let held = 0;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Holds the writes a right password from 203.0.113.20 makes once it is checked, until two of them wait.
    const DB = aroundDb(w.DB, async (sqls, run, binds) => {
      const settles = sqls.some(
        (sql, i) => /^\s*(UPDATE|DELETE)\b/.test(sql) && binds[i].some((value) => String(value).includes('203.0.113.20'))
      );
      if (holding && settles) {
        held += 1;
        await released;
      }
      return run();
    });
    const app = createRouteApp({ DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/share/files/:token/unlock': publicUnlockRoute,
    });
    const tries = passwordTries(app, created.data.token);

    const rights = [tries.send('203.0.113.20', 'correct-horse'), tries.send('203.0.113.20', 'correct-horse')];
    for (let wait = 0; held < 2 && wait < 100; wait++) await Bun.sleep(10);
    assert.equal(held, 2);
    assert.equal((await tries.wrong('203.0.113.20')).status, 401);
    assert.equal((await tries.wrong('203.0.113.21')).status, 401);
    holding = false;
    release();
    assert.deepEqual(
      (await Promise.all(rights)).map((res) => res.status),
      [200, 200]
    );
    assert.equal(await tries.allowed('203.0.113.20'), 9);
    assert.equal(await tries.allowed('203.0.113.21'), 9);

    // What was counted before a right password is forgiven, whether it failed before or after the check.
    await tries.fail('203.0.113.22', 2);
    assert.equal((await tries.send('203.0.113.22', 'correct-horse')).status, 200);
    assert.equal(await tries.allowed('203.0.113.22'), 10);
  });

  it('counts a failure for a whole window from when it happens, not from an earlier right password', async () => {
    try {
      setSystemTime(new Date('2027-01-01T00:00:00Z'));
      const w = await setupWorkspace();
      const a = await w.upload('a.pdf');
      const created = await w.share({ attachment_ids: [a], password: 'correct-horse' });
      const tries = passwordTries(w.app, created.data.token);
      assert.equal((await tries.send('203.0.113.30', 'correct-horse')).status, 200);
      setSystemTime(new Date('2027-01-01T00:14:59Z'));
      assert.equal((await tries.wrong('203.0.113.30')).status, 401);
      setSystemTime(new Date('2027-01-01T00:15:00Z'));
      assert.equal((await tries.wrong('203.0.113.30')).status, 401);
      assert.equal(await tries.allowed('203.0.113.30'), 8);
    } finally {
      setSystemTime();
    }
  });

  it('counts each failure for 900 whole seconds, to the millisecond, and says to wait until it ends', async () => {
    try {
      setSystemTime(new Date('2027-01-01T00:00:00.999Z'));
      const w = await setupWorkspace();
      const a = await w.upload('a.pdf');
      const created = await w.share({ attachment_ids: [a], password: 'correct-horse', expires_at: null });
      const tries = passwordTries(w.app, created.data.token);
      await tries.fail('203.0.113.50', 1);
      await tries.fail('203.0.113.51', 10);

      setSystemTime(new Date('2027-01-01T00:00:01.000Z'));
      const refused = await tries.wrong('203.0.113.51');
      assert.deepEqual([refused.status, refused.headers.get('Retry-After')], [429, '900']);

      setSystemTime(new Date('2027-01-01T00:15:00.998Z'));
      assert.equal(await tries.allowed('203.0.113.50'), 9);
      setSystemTime(new Date('2027-01-01T00:15:00.999Z'));
      assert.equal(await tries.allowed('203.0.113.50'), 1);
    } finally {
      setSystemTime();
    }
  });

  it('clears the expired password attempts every hour, apart from recurring issues, and runs without the table', async () => {
    const runCron = async (w: Workspace, at: number) => {
      await hourlyCron(
        { cron: '0 * * * *', scheduledTime: at, noRetry() {} },
        { DB: w.DB, STORAGE: w.STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env,
        { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext
      );
    };
    const attempts = (w: Workspace) => (w.sqlite.prepare('SELECT COUNT(*) AS n FROM file_share_unlock_attempts').get() as { n: number }).n;
    const dayLater = Date.now() + 24 * 60 * 60 * 1000;

    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a], password: 'correct-horse' });
    await passwordTries(w.app, created.data.token).fail('203.0.113.60', 2);
    await runCron(w, Date.now());
    assert.equal(attempts(w), 2, 'attempts still counting stay');
    w.sqlite.exec('DROP TABLE recurring_issues');
    await runCron(w, dayLater).catch(() => {});
    assert.equal(attempts(w), 0, 'cleared even when recurring issues fail');

    const before = await setupWorkspace();
    before.sqlite.exec('DROP TABLE file_share_unlock_attempts');
    before.sqlite.prepare("INSERT INTO rate_limits (bucket_key, count, reset_at) VALUES ('login:x', 1, '2000-01-01 00:00:00')").run();
    await runCron(before, dayLater);
    assert.equal((before.sqlite.prepare('SELECT COUNT(*) AS n FROM rate_limits').get() as { n: number }).n, 0);
  });

  it('answers a range from the stored size when the recorded size is wrong and storage refuses the guessed range', async () => {
    const w = await setupWorkspace();
    const fileId = await w.upload('clip.mp4');
    const created = await w.share({ attachment_ids: [fileId] });
    const key = (
      w.sqlite.prepare('SELECT r2_key FROM attachments WHERE id = ?').get(fileId) as {
        r2_key: string;
      }
    ).r2_key;
    let broken = false;
    // Like the local R2 of Miniflare: a range that starts at or past the end fails with an unspecified error.
    const STORAGE = {
      ...w.STORAGE,
      get: async (k: string, options?: { range?: { offset?: number; length?: number } }) => {
        const size = w.STORAGE.objects.get(k)?.byteLength ?? 0;
        if (broken || (options?.range && (options.range.offset ?? 0) >= size)) throw new Error('get: Unspecified error (0)');
        return w.STORAGE.get(k, options);
      },
    };
    const app = createRouteApp({ DB: w.DB, STORAGE, APP_URL: 'http://localhost:8787' } as unknown as Env, {
      '/api/share/files/:token/items/:id': publicItemRoute,
    });
    const fetchRange = (range: string) =>
      app.request(`/api/share/files/${created.data.token}/items/${fileId}`, {
        headers: { Range: range },
      });
    const recorded = (size: number) => w.sqlite.prepare('UPDATE attachments SET size_bytes = ? WHERE id = ?').run(size, fileId);

    recorded(14);
    const tail = await fetchRange('bytes=-4');
    assert.deepEqual([tail.status, tail.data, tail.headers.get('Content-Range')], [206, '6789', 'bytes 6-9/10']);
    const past = await fetchRange('bytes=10-');
    assert.deepEqual([past.status, past.headers.get('Content-Range')], [416, 'bytes */10']);

    recorded(4);
    w.STORAGE.objects.set(key, new Uint8Array(0));
    const empty = await fetchRange('bytes=-4');
    assert.deepEqual([empty.status, empty.headers.get('Content-Range')], [416, 'bytes */0']);

    w.STORAGE.objects.set(key, new TextEncoder().encode(BYTES));
    recorded(10);
    broken = true;
    assert.equal((await fetchRange('bytes=0-3')).status, 500, 'a storage failure the sizes do not explain stays an error');
  });

  it('writes a name or path holding NUL where it says, and moves the contents of such a folder whole', async () => {
    const w = await setupWorkspace();
    const made = await w.app.request('/api/projects/TASK/files/folder', {
      method: 'POST',
      headers: w.sato,
      body: { name: '日\u0000本', folder: '/' },
    });
    assert.equal(made.status, 201);
    assert.equal(made.data.folder.filename, '日\u0000本');
    await w.mkdir('日本');
    const uploaded = await w.upload('in.pdf', '/日\u0000本');
    const pathOf = (id: number) =>
      (w.sqlite.prepare('SELECT folder_path FROM attachments WHERE id = ?').get(id) as { folder_path: string }).folder_path;
    assert.equal(pathOf(uploaded), '/日\u0000本');
    assert.deepEqual(
      w.sqlite
        .prepare("SELECT filename FROM attachments WHERE folder_path = '/日本'")
        .all()
        .map((row) => ({ ...row })),
      []
    );
    const moved = await w.upload('moved.pdf');
    const move = await w.app.request(`/api/attachments/${moved}`, {
      method: 'PATCH',
      headers: w.sato,
      body: { folder_path: '/日\u0000本' },
    });
    assert.equal(move.status, 200);
    assert.equal(pathOf(moved), '/日\u0000本');

    const insert = w.sqlite.prepare(
      "INSERT INTO attachments (project_id, folder_path, is_shared_file, is_folder, filename, created_at) VALUES (?, ?, 1, ?, ?, '2026-01-01 00:00:00') RETURNING id"
    );
    const taskId = (w.sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
    const legacy = (insert.get(taskId, '/', 1, 'x\u0000y') as { id: number }).id;
    insert.run(taskId, '/x\u0000y', 1, 'c');
    insert.run(taskId, '/x\u0000y/c', 0, 'f.pdf');
    const renamed = await w.app.request(`/api/attachments/${legacy}`, {
      method: 'PATCH',
      headers: w.sato,
      body: { filename: 'new' },
    });
    assert.equal(renamed.status, 200);
    const rows = w.sqlite
      .prepare("SELECT filename, folder_path FROM attachments WHERE filename IN ('new', 'c', 'f.pdf') ORDER BY id")
      .all()
      .map((row) => ({ ...row }));
    assert.deepEqual(rows, [
      { filename: 'new', folder_path: '/' },
      { filename: 'c', folder_path: '/new' },
      { filename: 'f.pdf', folder_path: '/new/c' },
    ]);
  });

  it('sends the public headers on what the middleware answers before the handler runs', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a] });
    const base = `/api/share/files/${created.data.token}`;

    w.sqlite.prepare('UPDATE org_settings SET ip_restriction_enabled = 1, allowed_ips_json = ? WHERE id = 1').run('["203.0.113.0/24"]');
    const denied = await w.app.request(base, { headers: { 'CF-Connecting-IP': '198.51.100.7' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.data.error.code, 'IP_NOT_ALLOWED');
    assertPublicHeaders(denied, 'IP restriction');

    w.sqlite.prepare('UPDATE org_settings SET ip_restriction_enabled = 0 WHERE id = 1').run();
    const tooLarge = await w.app.request(`${base}/unlock`, {
      method: 'POST',
      body: { password: 'x'.repeat(3 * 1024 * 1024) },
    });
    assert.equal(tooLarge.status, 413);
    assertPublicHeaders(tooLarge, 'body too large');
  });

  it('answers a JSON body of null as invalid input, and as a wrong password when unlocking', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a], password: 'correct-horse' });

    const create = await w.app.request('/api/projects/TASK/files/shares', {
      method: 'POST',
      headers: w.sato,
      body: null,
    });
    assert.deepEqual([create.status, create.data.error.code], [400, 'INVALID_INPUT']);
    const update = await w.patch(created.data.link.id, null as unknown as Record<string, unknown>);
    assert.deepEqual([update.status, update.data.error.code], [400, 'INVALID_INPUT']);
    const unlock = await w.app.request(`/api/share/files/${created.data.token}/unlock`, {
      method: 'POST',
      body: null,
    });
    assert.deepEqual([unlock.status, unlock.data.error.code], [401, 'INVALID_PASSWORD']);
  });

  it('refuses an expiry that falls within the current second, which would store an already past second', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a] });
    setSystemTime(new Date('2027-01-01T00:00:00.100Z'));
    try {
      const sameSecond = await w.share({
        attachment_ids: [a],
        expires_at: '2027-01-01T00:00:00.900Z',
      });
      assert.deepEqual([sameSecond.status, sameSecond.data.error?.code], [400, 'INVALID_INPUT']);
      const patched = await w.patch(created.data.link.id, {
        expires_at: '2027-01-01T00:00:00.900Z',
      });
      assert.deepEqual([patched.status, patched.data.error?.code], [400, 'INVALID_INPUT']);
      const nextSecond = await w.share({ attachment_ids: [a], expires_at: '2027-01-01T00:00:01Z' });
      assert.deepEqual([nextSecond.status, nextSecond.data.link.status], [201, 'active']);
    } finally {
      setSystemTime();
    }
  });

  it('documents a null expiry and password, and the 206 answer of a ranged file, in OpenAPI', () => {
    const paths = (
      buildOpenApi({ version: 'test', serverUrl: 'http://localhost' }) as {
        paths: Record<string, Record<string, any>>;
      }
    ).paths;
    const bodyOf = (path: string, method: string) => paths[path][method].requestBody.content['application/json'].schema.properties;
    const create = bodyOf('/api/projects/{project}/files/shares', 'post');
    const update = bodyOf('/api/projects/{project}/files/shares/{share}', 'patch');
    assert.deepEqual(
      [create.expires_at.type, update.expires_at.type, update.password.type],
      [
        ['string', 'null'],
        ['string', 'null'],
        ['string', 'null'],
      ]
    );
    const responses = paths['/api/share/files/{token}/items/{attachment}'].get.responses;
    assert.deepEqual(Object.keys(responses).sort(), ['200', '206', 'default']);
    assert.deepEqual(responses['206'].content, {
      'application/octet-stream': { schema: { type: 'string' } },
    });
  });

  it('names a disable and a reissue in the audit log however the flag is spelled', async () => {
    const w = await setupWorkspace();
    const a = await w.upload('a.pdf');
    const created = await w.share({ attachment_ids: [a], label: '納品物' });
    w.sqlite.exec('DELETE FROM audit_logs');
    for (const body of [{ enabled: 'false' }, { enabled: 0 }, { regenerate: 'true' }, { regenerate: 1 }]) {
      assert.equal((await w.patch(created.data.link.id, body)).status, 200);
    }
    const actions = w.sqlite
      .prepare('SELECT action FROM audit_logs ORDER BY id')
      .all()
      .map((row) => (row as { action: string }).action);
    assert.deepEqual(actions, [
      'ファイル共有リンクを無効化',
      'ファイル共有リンクを無効化',
      'ファイル共有リンクのURLを再発行',
      'ファイル共有リンクのURLを再発行',
    ]);
  });
});
