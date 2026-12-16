import { beforeAll, expect, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { orphanCandidates } from '../../server/diagrams/maintenance.ts';
import { blobUrl, objectKey, parseManifest } from '../../server/diagrams/storage.ts';
import { Hono, type Handler, type MiddlewareHandler } from 'hono';
import apiMiddleware from '../../middleware/01.api.ts';
import { measurePage } from '../../spec/diagrams/geometry.ts';
import type { Scene } from '../../spec/diagrams/scene.ts';
import { createBackgroundContext, createMemoryBucket } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { loadApiRoutes, METHODS } from '../helpers/route-app.ts';

// Exercise the same JSON and binary client requests as the page, with only local
// sessions, migrated SQLite and R2 in memory. The client has its own DOM tsconfig.
const client = '../../src/';
const { diagramGitFile } = await import(client + 'diagrams/git-export.ts');
const { importDiagram } = await import(client + 'diagrams/formats/index.ts');
const { drawDiagram, renderMarkdown, renderMarkdownToolbarHtml, bindMarkdownToolbar } = await import(client + 'markdown.ts');
const { api, state } = await import(client + 'api.ts');
const {
  loadOriginal,
  publishDiagramRevision,
  reserveDiagram,
  readDiagram,
  prepareDiagramBlobs,
  uploadDiagramBlob,
  commitDiagramRevision,
  revisionUpload,
  revisionBody,
} = await import(client + 'diagrams/client.ts');
const app = new Hono();
const root = '/api/diagrams';
const issue1 = '/api/issues/TASK-1';
const issue2 = '/api/issues/TASK-2';
const origin = 'http://localhost:8787';
const png = Uint8Array.from(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
);

beforeAll(async () => {
  app.use(apiMiddleware as unknown as MiddlewareHandler);
  for (const [path, module] of Object.entries(await loadApiRoutes())) {
    for (const method of METHODS) if (module[method]) app.on(method, path, module[method] as Handler);
  }
});

function model(): Scene {
  return {
    schema: 1,
    pages: [
      {
        id: 'p_1',
        name: '申込み',
        elements: [
          { id: 'e_1', kind: 'rect', box: [0, 0, 80, 40], text: '受付' },
          { id: 'e_2', kind: 'rect', box: [120, 0, 80, 40], text: '確認' },
          { id: 'e_3', kind: 'rect', box: [240, 0, 80, 40], text: '送信' },
        ],
      },
    ],
  };
}

const ref = (id: string, anchor = 'whole', rev?: number) =>
  '[図](/diagrams/' + id + '?view=embed&anchor=' + anchor + (rev ? '&rev=' + rev : '') + ')';
const pathOf = (id: string) => root + '/' + id;
const write = (path: string, body: object, method = 'POST', key: string = crypto.randomUUID()) =>
  api(path, { method, body, headers: { 'Idempotency-Key': key } });
const patch = (path: string, body: object) => write(path, body, 'PATCH');
const anchor = async (id: string, elementId: string, rev = 1): Promise<string> =>
  (await write(pathOf(id) + '/anchors', { rev, target: { kind: 'element', pageId: 'p_1', elementId } })).anchor_id;
const link = (id: string, anchor_id: string, issue_id: number) => write(pathOf(id) + '/links', { anchor_id, issue_id, role: 'work' });

async function stage(id: string, scene: Scene) {
  const preview_blob: string = await uploadDiagramBlob(id, 'preview', new Blob([png], { type: 'image/png' }));
  const pages = scene.pages.map((page) => {
    const { worldBounds, elements } = measurePage(page);
    return {
      page_id: page.id,
      name: page.name,
      world_bounds: worldBounds,
      elements: Object.fromEntries(elements.map((e) => [e.id, e.bounds])),
      pixel_width: 1,
      pixel_height: 1,
      preview_blob,
    };
  });
  return prepareDiagramBlobs(id, scene, pages);
}

async function publish(id: string, scene = model(), base = 0, epoch = 1) {
  const blobs = await stage(id, scene);
  expect(await commitDiagramRevision(id, base, epoch, '受付図', crypto.randomUUID(), 'manual', blobs)).toBe(base + 1);
  return blobs;
}

async function setup() {
  const bucket = createMemoryBucket();
  const { env, sqlite } = await seededEnv({ STORAGE: bucket });
  const project = Number(sqlite.prepare("SELECT id FROM projects WHERE project_key='TASK'").get()?.id);
  const owner = userIdOf(sqlite, 'admin');
  const member = userIdOf(sqlite, 'sato');
  const guest = userIdOf(sqlite, 'suzuki');
  sqlite.prepare("UPDATE project_members SET role='guest' WHERE project_id=? AND user_id=?").run(project, guest);
  const cookies = new Map([owner, member, guest].map((id) => [id, sessionCookieFor(sqlite, id)]));
  let actor = owner;
  const background = createBackgroundContext();
  const ctx = { waitUntil: (p: Promise<unknown>) => background.waitUntil(p), passThroughOnException() {}, props: {} };
  const requests: string[] = [];
  async function local(path: string, init: RequestInit = {}) {
    assert.ok(path.startsWith('/api/'));
    requests.push(path);
    const headers = new Headers(init.headers);
    headers.set('Cookie', cookies.get(actor)!);
    const response = await app.request(origin + path, { ...init, headers }, env, ctx);
    await background.flush();
    return response;
  }
  async function create() {
    const { id }: { id: string } = await reserveDiagram('受付図', 'scene', project);
    await publish(id);
    return id;
  }
  return {
    env,
    sqlite,
    bucket,
    project,
    owner,
    guest,
    member,
    requests,
    local,
    create,
    as: (user: number) => {
      actor = user;
    },
  };
}

function scenario(name: string, run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  test(name, async () => {
    const f = await setup();
    const previous = globalThis.fetch;
    Object.assign(globalThis, { fetch: f.local });
    try {
      await run(f);
      expect(f.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      globalThis.fetch = previous;
      f.sqlite.close();
    }
  });
}

async function inMarkdown(raw: string, enabled: boolean, run: (dom: JSDOM['window']) => Promise<void>) {
  const { window } = new JSDOM('<body></body>', { url: origin });
  const dom = { document: window.document, purify: createDOMPurify(window) };
  const { document, location, MutationObserver, CSSStyleSheet, XMLSerializer, Image, DOMParser, SVGElement } = window;
  const globals = {
    window,
    document,
    location,
    MutationObserver,
    CSSStyleSheet,
    XMLSerializer,
    Image,
    DOMParser,
    SVGElement,
    HTMLDialogElement: window.HTMLDialogElement,
    Event: window.Event,
    FormData: window.FormData,
  };
  const purifyKeys = Object.keys(dom.purify).map((key) => [key, Object.getOwnPropertyDescriptor(createDOMPurify, key)] as const);
  const old = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const diagramsEnabled = state.diagramsEnabled;
  try {
    Object.assign(globalThis, globals);
    Object.assign(createDOMPurify, dom.purify);
    state.diagramsEnabled = enabled;
    dom.document.body.innerHTML = renderMarkdown(raw, { dom, diagrams: true });
    const { observeDiagramEmbeds } = await import(client + 'diagrams/embeds.ts');
    observeDiagramEmbeds(dom.document);
    await run(window);
  } finally {
    state.diagramsEnabled = diagramsEnabled;
    for (const [key, descriptor] of old) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    for (const [key, descriptor] of purifyKeys) {
      if (descriptor) Object.defineProperty(createDOMPurify, key, descriptor);
      else Reflect.deleteProperty(createDOMPurify, key);
    }
    window.close();
  }
}

function displayed(window: JSDOM['window'], selector: string): Promise<void> {
  const { document, MutationObserver } = window;
  if (document.querySelector(selector)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector(selector)) return;
      clearTimeout(deadline);
      observer.disconnect();
      resolve();
    });
    const deadline = setTimeout(() => {
      observer.disconnect();
      reject(new Error('Missing diagram element: ' + selector));
    }, 2000);
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

scenario('a large save switches from buffered parts to staged uploads without losing the first preview', async (f) => {
  const { id } = await reserveDiagram('大きな図', 'scene', f.project);
  const upload = revisionUpload(id);
  const preview = await upload.add('preview', new Blob([png]));
  expect(f.requests.filter((path) => path.includes('/blobs?'))).toHaveLength(0);
  const source = new Blob([JSON.stringify(model()), ' '.repeat(4 * 1024 * 1024)]);
  const sourceId = await upload.add('source', source);
  const files = await upload.finish();
  expect(files).toBeUndefined();
  const metadata = { source_blob: sourceId };
  expect(revisionBody(metadata, files)).toBe(metadata);
  expect(f.requests.filter((path) => path.includes('/blobs?'))).toHaveLength(2);
  expect(f.bucket.objects.has(objectKey(id, sourceId))).toBe(true);
  expect(f.bucket.objects.has(objectKey(id, preview))).toBe(true);
});

scenario('A01: a blank personal diagram gains two pages and a copied asset survives archive and reload', async (f) => {
  const { id } = await reserveDiagram('白紙', 'scene');
  const scene: Scene = { schema: 1, pages: [{ id: 'p_a', name: '白紙', elements: [] }] };
  await publish(id, scene);
  const assetId: string = await uploadDiagramBlob(id, 'asset', new Blob([png]));
  scene.pages.push(...model().pages, {
    id: 'p_z',
    name: '補足',
    elements: [{ id: 'e_4', kind: 'image', box: [5, 7, 32, 32], assetId, alt: '資料' }],
  });
  await publish(id, scene, 1);
  const path = pathOf(id);
  const copy = (await write(path + '/copy', { rev: 2, destination_space_id: 'personal', title: '複製' })).diagram;
  expect(copy.id).not.toBe(id);
  const before = await readDiagram(id);
  await patch(path, { archived: true });
  expect((await f.local(before.revision.source_url)).status).toBe(404);
  expect((await f.local(before.pages[2].preview_url)).status).toBe(404);
  const archived = await readDiagram(id, undefined, true);
  expect(archived.capabilities.can_edit).toBe(false);
  expect(archived.revision.source_url).toBeUndefined();
  const after = await readDiagram(copy.id);
  expect(after.pages.map((p: { name: string }) => p.name)).toEqual(['白紙', '申込み', '補足']);
  expect(await (await loadOriginal(copy.id, after.revision)).json()).toEqual(scene);
  expect(new Uint8Array(await (await f.local(blobUrl(copy.id, 1, assetId))).arrayBuffer())).toEqual(png);
  await patch(path, { archived: false });
  const restored = await readDiagram(id, 2);
  const git = await diagramGitFile(id, 'scene', await (await loadOriginal(id, restored.revision)).blob());
  expect(git.filename).toBe(id + '.json');
  expect(JSON.parse(await git.file.text())).toEqual(scene);
  const first = await readDiagram(id, 1);
  const old = await diagramGitFile(id, 'scene', await (await loadOriginal(id, first.revision)).blob());
  expect(old.filename).toBe(git.filename);
  expect(JSON.parse(await old.file.text()).pages).toHaveLength(1);
  expect((await readDiagram(id)).diagram.head).toBe(2);
});

scenario('A04: removing one issue embed preserves the other backlink and both explicit links', async (f) => {
  const id = await f.create();
  const [left, right] = [await anchor(id, 'e_1'), await anchor(id, 'e_2')];
  const first = (await patch(issue1, { description: ref(id, left) })).issue;
  const second = (await patch(issue2, { description: ref(id, right) })).issue;
  const a = (await link(id, left, first.id)).link;
  const b = (await link(id, right, second.id)).link;
  const path = pathOf(id);
  expect((await api(path + '/backlinks')).items).toHaveLength(2);
  await assert.rejects(patch(issue2, { description: '', expected_updated_at: 'stale' }), { status: 409 });
  await patch(issue1, { description: '', expected_updated_at: first.updated_at });
  expect((await api(path + '/backlinks')).items).toMatchObject([{ label: 'TASK-2', anchor_id: right, embedded: 1 }]);
  expect((await api(path + '/backlinks?anchor_id=' + left)).items).toEqual([]);
  expect(await api(issue1 + '/diagrams')).toMatchObject({ mentions: [], explicit: [{ id: a.id, anchor_id: left }] });
  expect(await api(issue2 + '/diagrams')).toMatchObject({ mentions: [{ anchor_id: right }], explicit: [{ id: b.id }] });
  expect((await api(path + '/issues')).counts.total).toBe(2);
  await write(path + '/links/' + a.id, {}, 'DELETE');
  expect((await api(path + '/issues')).items).toMatchObject([{ id: b.id }]);
});

scenario('A04/A07: archived source projects and unshared projects contribute no backlinks, issue titles or counts', async (f) => {
  const id = await f.create();
  const issue = (await patch(issue1, { description: ref(id) })).issue;
  const path = pathOf(id);
  const project = '/api/projects/TASK';
  const web = '/api/projects/WEB';
  await link(id, 'whole', issue.id);
  await write(issue1 + '/comments', { content: ref(id) });
  await write(web + '/documents', { title: '別プロジェクト専用資料', content: ref(id) });
  const sources = async () => (await api(path + '/backlinks')).items;
  expect(await sources()).toHaveLength(3);
  f.as(f.guest);
  expect(await sources()).toMatchObject([{ source_type: 'issue' }, { source_type: 'comment' }]);
  expect((await api(path + '/issues')).counts.total).toBe(1);
  f.as(f.owner);
  await patch(project, { archived: true });
  expect(await sources()).toMatchObject([{ source_type: 'document', label: '別プロジェクト専用資料' }]);
  f.as(f.guest);
  expect(await sources()).toEqual([]);
  expect(await api(path + '/issues')).toMatchObject({ items: [], counts: { total: 0, open: 0, closed: 0, unknown: 0 } });
  f.as(f.owner);
  await patch(project, { archived: false });
  expect((await api(path + '/issues')).items).toMatchObject([{ issue_id: issue.id }]);
  expect(await sources()).toHaveLength(3);
  f.sqlite.prepare('UPDATE projects SET importing=1 WHERE id=?').run(f.project);
  expect((await f.local(path + '/backlinks')).status).toBe(404);
  expect((await f.local(path + '/issues')).status).toBe(404);
});

scenario('A05: a comment pins rev 7 while the present-day anchor reports its last visible revision', async (f) => {
  const id = await f.create();
  const path = pathOf(id);
  const anchor_id = await anchor(id, 'e_1');
  const target = { id, anchor_id };
  for (let base = 1; base < 7; base++) await publish(id, model(), base);
  const { commentId } = await write(issue1 + '/comments', { content: ref(id, anchor_id, 7) });
  const explicit = (await link(id, anchor_id, (await api(issue1)).issue.id)).link;
  const removed = model();
  removed.pages[0].elements.shift();
  await publish(id, removed, 7);
  const resolve = () => write(root + '/resolve', { items: [{ ...target, rev: 7 }, target] });
  const { items } = await resolve();
  expect(items[0]).toMatchObject({ state: 'ok', rev: 7, head: 8, page_id: 'p_1' });
  expect(items[0].preview_url).toContain('/revisions/7/');
  expect((await f.local(items[0].preview_url)).status).toBe(200);
  expect(items[1]).toEqual({ state: 'detached', rev: 8, head: 8, last_seen_rev: 7 });
  const newPosition = await anchor(id, 'e_2', 8);
  const reassignment = { from_anchor_id: anchor_id, anchor_id: newPosition, rev: 8, epoch: 1 };
  await patch(path + '/links/' + explicit.id, reassignment);
  expect(await api(issue1 + '/diagrams')).toMatchObject({
    mentions: [{ pinned_rev: 7, source_id: commentId, anchor_id }],
    explicit: [{ id: explicit.id, anchor_id: newPosition }],
  });
  expect((await api(path + '/backlinks')).items).toMatchObject([{ source_type: 'comment', pinned_rev: 7 }]);
  await inMarkdown(ref(id, anchor_id, 7) + '\n\n' + ref(id, anchor_id), true, async (window) => {
    await displayed(window, 'small a');
    const { document } = window;
    expect(document.querySelector('img')?.getAttribute('src')).toBe(items[0].preview_url);
    expect(document.body.textContent).toContain('版7・最新版あり');
    expect(document.querySelector('small a')?.getAttribute('href')).toBe('/diagrams/' + id + '?anchor=' + anchor_id + '&rev=7');
  });
  await publish(id, removed, 8);
  expect((await resolve()).items[1].last_seen_rev).toBe(7);
  await publish(id, model(), 9);
  await publish(id, removed, 10);
  const versions = await write(root + '/resolve', { items: [{ ...target, rev: 8 }, target] });
  expect(versions.items).toMatchObject([{ last_seen_rev: 7 }, { last_seen_rev: 10 }]);
  f.as(f.guest);
  expect((await resolve()).items[1]).toEqual({ state: 'detached', rev: 11, head: 11, last_seen_rev: 10 });
  f.sqlite.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(f.project, f.guest);
  expect((await resolve()).items).toEqual([{ state: 'unavailable' }, { state: 'unavailable' }]);
  expect((await f.local(items[0].preview_url)).status).toBe(404);
});

scenario('A05: older appearances are paged; loss of access during a history read removes the hint', async (f) => {
  const id = await f.create();
  const anchor_id = await anchor(id, 'e_1');
  const removed = model();
  removed.pages[0].elements.shift();
  for (let base = 1; base < 11; base++) {
    removed.pages[0].name = '別のページ名' + base;
    await publish(id, removed, base);
  }
  await inMarkdown(ref(id, anchor_id), true, async (window) => {
    await displayed(window, 'small button');
    expect(window.document.querySelector('small a')).toBeNull();
    window.document.querySelector('button')!.click();
    await displayed(window, 'small a');
    expect(window.document.querySelector('small a')?.getAttribute('href')).toBe('/diagrams/' + id + '?anchor=' + anchor_id + '&rev=1');
  });
  const original = (await readDiagram(id, 1)).revision;
  const historical = objectKey(id, original.manifest_blob);
  const read = f.bucket.get.bind(f.bucket);
  let revoked = false;
  f.bucket.get = async (...args) => {
    const result = await read(...args);
    if (args[0] === historical) {
      const removed = f.sqlite.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(f.project, f.guest);
      revoked = removed.changes === 1;
    }
    return result;
  };
  f.as(f.guest);
  const response = await write(root + '/resolve', { items: [{ id, anchor_id, rev: 2 }] });
  expect(revoked).toBe(true);
  expect(response.items).toEqual([{ state: 'unavailable' }]);
});

scenario('A06: three anchors count once and a custom closed status changes progress without saving', async (f) => {
  const id = await f.create();
  const issue = (await api(issue1)).issue;
  const status = f.sqlite.prepare('INSERT INTO statuses (project_id,name,is_closed) VALUES (?,?,?) RETURNING id');
  const open = status.get(f.project, '受入待ち', 0)?.id;
  const closed = status.get(f.project, '検収済み', 1)?.id;
  await patch(issue1, { status_id: open });
  for (const element of ['e_1', 'e_2', 'e_3']) await link(id, await anchor(id, element), issue.id);
  const path = pathOf(id) + '/issues';
  expect((await api(path)).counts).toEqual({ total: 1, open: 1, closed: 0, unknown: 0 });
  await patch(issue1, { status_id: closed });
  const result = await api(path);
  expect(result.items).toHaveLength(3);
  for (const row of result.items) expect(row).toMatchObject({ status_name: '検収済み', is_closed: 1 });
  expect(result.counts).toEqual({ total: 1, open: 0, closed: 1, unknown: 0 });
  expect((await api(path + '?status_id=' + String(open))).counts.total).toBe(0);
  expect((await readDiagram(id)).diagram.head).toBe(1);
});

scenario('A07: guest references, search and previews respect both comment visibility and diagram membership', async (f) => {
  const id = await f.create();
  const secret = 'privateReviewMarker';
  const hidden = (await write(root, { personal: true, title: secret })).diagram;
  await publish(hidden.id);
  await patch(pathOf(hidden.id), { title: secret });
  const privateDetail = await readDiagram(hidden.id);
  const projectSource = (await readDiagram(id)).revision.source_url;
  const content = [secret, ref(id), ref(hidden.id)].join('\n\n');
  const comment = await write(issue1 + '/comments', { content, notify_user_ids: [f.guest, f.member] });
  const path = issue1 + '/comments/' + comment.commentId;
  const share = (await write(issue1 + '/share', { allow_comments: true })).token;
  const shared = async () => JSON.stringify(await api('/api/share/' + share));
  expect(await shared()).toContain(secret);
  const activities = async () =>
    JSON.stringify([(await api('/api/dashboard')).activities, (await api('/api/projects/TASK/home')).activities]);
  const listCount = async () =>
    (await api('/api/projects/TASK/issues')).issues.find((row: { issue_key: string }) => row.issue_key === 'TASK-1').comment_count;
  const notice = async () =>
    (await api('/api/notifications')).notifications.find((row: { comment_id: number }) => row.comment_id === comment.commentId);
  f.as(f.guest);
  expect((await api(pathOf(id) + '/backlinks')).items).toMatchObject([{ source_id: comment.commentId }]);
  const publicCount = await listCount();
  const unread = (await api('/api/auth/me')).unreadNotifications;
  const guestNotice = await notice();
  expect(guestNotice).toBeDefined();
  expect(await activities()).toContain(secret);
  expect((await api('/api/search/issues?keyword=' + secret)).issues).toHaveLength(1);
  f.as(f.member);
  await assert.rejects(patch(path, { is_internal: true }), { status: 403 });
  f.as(f.owner);
  expect(await patch(path, { is_internal: true })).toEqual({ ok: true });
  expect((await api(issue1)).comments).toContainEqual(expect.objectContaining({ id: comment.commentId, is_internal: 1, content }));
  await assert.rejects(patch(path, { is_internal: false, content: '公開不可' }), { status: 422 });
  expect((await api(issue1 + '/diagrams')).mentions).toHaveLength(2);
  expect((await api(pathOf(id) + '/backlinks')).items).toHaveLength(1);
  f.as(f.member);
  expect(await notice()).toBeDefined();
  f.as(f.guest);
  expect(await listCount()).toBe(publicCount - 1);
  expect(await shared()).not.toContain(secret);
  expect(await notice()).toBeUndefined();
  expect((await api('/api/auth/me')).unreadNotifications).toBe(unread - 1);
  expect((await api('/api/notifications')).unreadCount).toBe(unread - 1);
  for (const action of ['read', 'unread']) {
    await assert.rejects(write('/api/notifications/' + guestNotice.id + '/' + action, {}), { status: 404 });
  }
  await assert.rejects(write('/api/notifications/' + guestNotice.id + '/snooze', { preset: '1h' }), { status: 404 });
  expect(await activities()).not.toContain(secret);
  expect((await api('/api/search/issues?keyword=' + secret)).issues).toEqual([]);
  expect(JSON.stringify(await api('/api/projects/TASK/export/json'))).not.toContain(secret);
  await assert.rejects(patch(path, { is_internal: true }), { status: 404 });
  expect(await api(issue1 + '/diagrams')).toEqual({ mentions: [], explicit: [] });
  expect((await api(pathOf(id) + '/backlinks')).items).toEqual([]);
  expect((await api(root + '?q=' + secret)).items).toEqual([]);
  expect((await api('/api/search/quick?q=' + secret)).issues).toEqual([]);
  expect(JSON.stringify(await api(issue1))).not.toContain(secret);
  const resolved = await write(root + '/resolve', { items: [{ id }, { id: hidden.id }] });
  expect(resolved.items[0].state).toBe('ok');
  expect(resolved.items[1]).toEqual({ state: 'unavailable' });
  expect((await f.local(privateDetail.pages[0].preview_url)).status).toBe(404);
  expect((await f.local(privateDetail.revision.source_url)).status).toBe(404);
  expect((await readDiagram(id)).revision.source_url).toBeUndefined();
  expect((await f.local(projectSource)).status).toBe(403);
  f.as(f.owner);
  await write(issue1 + '/comments/' + comment.commentId, {}, 'DELETE');
  expect((await api(pathOf(id) + '/backlinks')).items).toEqual([]);
  f.as(f.guest);
  expect(await activities()).not.toContain(secret);
});

scenario('A07: members can restrict their own comment, admins can restrict another, and neither guest role can do so', async (f) => {
  const id = await f.create();
  const open = async (title: string) =>
    issue1 + '/comments/' + (await write(issue1 + '/comments', { content: title + '\n\n' + ref(id) })).commentId;
  f.as(f.member);
  const own = await open('本人投稿');
  expect(await patch(own, { is_internal: true })).toEqual({ ok: true });
  expect(await patch(own, { is_internal: true })).toEqual({ ok: true });
  await patch(own, { content: '本文を編集' });
  expect((await api(issue1)).comments).toContainEqual(expect.objectContaining({ is_internal: 1, content: '本文を編集' }));
  const another = await open('管理者による変更');
  f.as(f.owner);
  await patch(another, { is_internal: true });
  f.as(f.guest);
  const guestComment = await open('ゲスト投稿');
  await assert.rejects(patch(guestComment, { is_internal: true }), { status: 403 });
  f.sqlite.prepare("UPDATE users SET role='guest' WHERE id=?").run(f.guest);
  f.sqlite.prepare("UPDATE project_members SET role='admin' WHERE user_id=? AND project_id=?").run(f.guest, f.project);
  await assert.rejects(patch(guestComment, { is_internal: true }), { status: 403 });
  await assert.rejects(patch(another, { content: '別内容' }), { status: 404 });
  expect((await api(pathOf(id) + '/backlinks')).items).toMatchObject([{ source_id: Number(guestComment.split('/').at(-1)) }]);
  const detail = JSON.stringify(await api(issue1));
  expect(detail).toContain('ゲスト投稿');
  expect(detail).not.toContain('管理者による変更');
  expect(detail).not.toContain('本文を編集');
});

scenario('A07: the visibility change and the activity copy commit together; snoozed alerts follow current access', async (f) => {
  const message = 'activityVisibilityMarker';
  const { commentId } = await write(issue1 + '/comments', { content: message, notify_user_ids: [f.guest] });
  const path = issue1 + '/comments/' + commentId;
  f.as(f.guest);
  const notification = (await api('/api/notifications')).notifications.find((n: { comment_id: number }) => n.comment_id === commentId);
  await write('/api/notifications/' + notification.id + '/snooze', { preset: '1h' });
  const alerts = () => api('/api/notifications?tab=snoozed');
  const count = (await alerts()).snoozedCount;
  expect(count).toBeGreaterThan(0);
  f.as(f.owner);
  f.sqlite.exec(
    "CREATE TRIGGER abort_snapshot BEFORE UPDATE OF content_json ON activities BEGIN SELECT RAISE(ABORT,'synthetic activity failure'); END"
  );
  const logged = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await assert.rejects(patch(path, { is_internal: true }), { status: 500 });
    expect(logged.mock.calls.flat().some((e) => e instanceof Error && e.message.includes('synthetic activity failure'))).toBe(true);
  } finally {
    logged.mockRestore();
  }
  f.as(f.guest);
  expect(JSON.stringify(await api(issue1))).toContain(message);
  expect((await alerts()).snoozedCount).toBe(count);
  f.as(f.owner);
  f.sqlite.exec('DROP TRIGGER abort_snapshot');
  await patch(path, { is_internal: true });
  f.as(f.guest);
  expect((await alerts()).snoozedCount).toBe(count - 1);
  expect((await alerts()).notifications).not.toContainEqual(expect.objectContaining({ comment_id: commentId }));
  expect(JSON.stringify(await api(issue1))).not.toContain(message);
  expect(JSON.stringify(await api('/api/dashboard'))).not.toContain(message);
});

scenario('Wiki and document edits replace only their own mentions; stale writes and deletes preserve unrelated links', async (f) => {
  const id = await f.create();
  const left = await anchor(id, 'e_1');
  const right = await anchor(id, 'e_2');
  const project = '/api/projects/TASK';
  const wiki = (await write(project + '/wikis', { name: '受付手順', content: ref(id, left) })).wiki;
  const doc = (await write(project + '/documents', { title: '顧客向け', content: ref(id, right) })).document;
  const wikiPath = project + '/wikis/' + wiki.id;
  const docPath = project + '/documents/' + doc.id;
  const sources = async () => (await api(pathOf(id) + '/backlinks')).items;
  expect(await sources()).toMatchObject([
    { source_type: 'wiki', anchor_id: left },
    { source_type: 'document', anchor_id: right },
  ]);
  await patch(wikiPath, { content: ref(id, right), expected_version: wiki.version, is_internal: true });
  await assert.rejects(patch(wikiPath, { content: '', expected_version: wiki.version }), { status: 409 });
  await patch(docPath, { content: ref(id, left), expected_updated_at: doc.updated_at });
  await assert.rejects(patch(docPath, { content: '', expected_updated_at: doc.updated_at }), { status: 409 });
  f.as(f.guest);
  expect(await sources()).toMatchObject([{ source_type: 'document', anchor_id: left }]);
  f.as(f.owner);
  await write(docPath, {}, 'DELETE');
  expect(await sources()).toMatchObject([{ source_type: 'wiki', anchor_id: right }]);
  await write(wikiPath, {}, 'DELETE');
  expect(await sources()).toEqual([]);
});

scenario('A08: dropping the HTTP response after creation preserves assignee, category and link on retry', async (f) => {
  const id = await f.create();
  const anchor_id = await anchor(id, 'e_2');
  const path = pathOf(id) + '/issues';
  const key = crypto.randomUUID();
  const category = Number(
    f.sqlite.prepare('INSERT INTO categories(project_id,name) VALUES (?,?) RETURNING id').get(f.project, '検収分類')?.id
  );
  const issue = { summary: '確認工程を検収', assignee_ids: [f.member], category_ids: [category] };
  const submit = () => write(path, { anchor_id, role: 'review', issue }, 'POST', key);
  let first: unknown;
  Object.assign(globalThis, {
    fetch: async (path: string, init: RequestInit) => {
      const response = await f.local(path, init);
      expect(response.status).toBe(201);
      first = await response.json();
      throw new TypeError('lost response');
    },
  });
  await assert.rejects(submit(), /lost response/);
  Object.assign(globalThis, { fetch: f.local });
  const result = await submit();
  expect(result).toEqual(first);
  expect(result.issue).toMatchObject({ assignee_ids: [f.member], category_ids: [category] });
  expect(await api(path)).toMatchObject({
    counts: { total: 1 },
    items: [{ id: result.link.id, issue_id: result.issue.id, anchor_id, role: 'review' }],
  });
  await assert.rejects(write(path, { anchor_id, role: 'review', issue: { ...issue, summary: '別の依頼' } }, 'POST', key), { status: 409 });
  expect((await api(path)).counts.total).toBe(1);
});

scenario('A10: R2 writes and an aborted D1 batch leave the previous head readable and only the new upload collectible', async (f) => {
  const id = await f.create();
  const before = await readDiagram(id);
  const changed = model();
  changed.pages[0].name = '未確定';
  const blobs = await stage(id, changed);
  const key = crypto.randomUUID();
  const save = () => commitDiagramRevision(id, 1, 1, '再試行', key, 'manual', blobs);
  f.sqlite.exec(
    "CREATE TRIGGER reject_second BEFORE INSERT ON diagram_revision_blobs WHEN NEW.rev=2 BEGIN SELECT RAISE(ABORT,'synthetic D1 failure'); END"
  );
  const logged = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await assert.rejects(save(), { status: 500 });
    expect(logged.mock.calls.flat().some((value) => value instanceof Error && value.message.includes('synthetic D1 failure'))).toBe(true);
  } finally {
    logged.mockRestore();
  }
  const verify = async () => {
    expect((await readDiagram(id)).diagram.head).toBe(1);
    expect((await api(pathOf(id) + '/revisions')).items).toMatchObject([{ rev: 1 }]);
    expect(await (await loadOriginal(id, before.revision)).json()).toEqual(model());
    expect((await f.local(before.pages[0].preview_url)).status).toBe(200);
    expect((await f.local(blobUrl(id, 2, blobs.source_blob))).status).toBe(404);
  };
  await verify();
  const put = f.bucket.put.bind(f.bucket);
  let interrupted = false;
  f.bucket.put = async () => {
    interrupted = true;
    throw new Error('synthetic R2 failure');
  };
  changed.pages[0].name = '書き込み中断';
  await assert.rejects(stage(id, changed), /図のデータを保存できません/);
  expect(interrupted).toBe(true);
  f.bucket.put = put;
  await verify();
  const stale = objectKey(id, blobs.source_blob);
  const durable = objectKey(id, before.revision.source_blob);
  const inventory = [stale, durable].map((key) => ({ key, uploaded: new Date() }));
  const later = new Date(Date.now() + 2 * 86400000);
  expect(await orphanCandidates(f.env.DB, inventory)).toEqual([]);
  // Time alone does not invalidate an upload grant. This staged source remains usable.
  expect(await orphanCandidates(f.env.DB, inventory, later)).toEqual([]);
  f.sqlite.exec('DROP TRIGGER reject_second');
  expect(await save()).toBe(2);
  expect(await save()).toBe(2);
  expect(await orphanCandidates(f.env.DB, inventory, later)).toEqual([]);
  expect((await readDiagram(id)).diagram.head).toBe(2);
});

scenario(
  'A14: three compressed draw.io pages retain the original, warnings and ordering independently of the converted scene',
  async (f) => {
    const original = await reserveDiagram('受付', 'drawio');
    const names = ['受付', '審査', '振込'];
    const pages = names.map((name, i) => {
      const style = i === 1 ? 'shape=mxgraph.custom.example;shadow=1' : 'rounded=1';
      const xml =
        '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
        '<mxCell id="a" parent="1" vertex="1" style="' +
        style +
        '"><mxGeometry width="48" height="24"/></mxCell></root></mxGraphModel>';
      return '<diagram id="pg' + i + '" name="' + name + '">' + deflateRawSync(encodeURIComponent(xml)).toString('base64') + '</diagram>';
    });
    const bytes = new TextEncoder().encode('\uFEFF<?xml version="1.0" encoding="utf-8"?>\r\n<mxfile>' + pages.join('\r\n') + '</mxfile>');
    const imported = await importDiagram(new File([bytes], '受付.drawio'));
    const source = new Blob([imported.source], { type: 'application/xml' });
    await publishDiagramRevision(
      original.id,
      imported.scene,
      0,
      original.epoch,
      '受付',
      crypto.randomUUID(),
      [],
      'import',
      source,
      imported.manifest
    );
    const converted = await reserveDiagram('受付（変換）', 'scene');
    expect(converted.id).not.toBe(original.id);
    await publish(converted.id, imported.scene);
    const edited = await readDiagram(converted.id);
    expect(edited.pages.map((p: { name: string }) => p.name)).toEqual(names);
    expect(await (await loadOriginal(converted.id, edited.revision)).json()).toEqual(imported.scene);
    const detail = await readDiagram(original.id);
    expect(detail.diagram).toMatchObject({ format: 'drawio', head: 1 });
    const manifest = parseManifest(await (await f.local(detail.revision.manifest_url)).json());
    assert.ok(manifest.import);
    expect(manifest.import.pages.map((p) => p.name)).toEqual(names);
    expect(manifest.import.warnings).toEqual(imported.warnings);
    expect(manifest.import.warnings).toContainEqual(
      expect.objectContaining({ pageId: 'pg1', cellId: 'a', reason: expect.stringContaining('未対応の図形') })
    );
    const saved = await (await loadOriginal(original.id, detail.revision)).blob();
    const git = await diagramGitFile(original.id, 'drawio', saved);
    expect(git.filename).toBe(original.id + '.drawio');
    expect(new Uint8Array(await git.file.arrayBuffer())).toEqual(bytes);
  }
);

scenario('the picker immediately previews a diagram, preserving its Markdown when editing resumes', async (f) => {
  const id = await f.create();
  const { observeDiagramEmbeds } = await import(client + 'diagrams/embeds.ts');
  await inMarkdown('', true, async (window) => {
    const { document } = window;
    Object.assign(window.HTMLDialogElement.prototype, {
      showModal(this: { open: boolean }) {
        this.open = true;
      },
      close(this: { open: boolean }) {
        this.open = false;
      },
    });
    document.body.innerHTML =
      '<div id="modal-root"></div><textarea></textarea><div id="preview"></div>' + renderMarkdownToolbarHtml('issue');
    const ta = document.querySelector('textarea')!;
    const preview = document.getElementById('preview')!;
    const toggle = document.getElementById('issue-toggle-preview')!;
    ta.value = '本文';
    const top = document.createElement('button');
    bindMarkdownToolbar(document.body, ta, preview, 'issue', [], { projectKey: 'TASK', previewButtons: [top] });
    document.querySelector('[data-md-act="diagram"]')!.click();
    await displayed(window, '.diagram-picker-result');
    document.querySelector('.diagram-picker-result')!.click();
    await displayed(window, '[data-insert]');
    document.querySelector('[data-insert]')!.click();
    await displayed(window, '#preview [data-tasklog-diagram-src]');
    const markdown = '本文\n\n[受付図](/diagrams/' + id + '?view=embed)\n\n';
    expect(ta.value).toBe(markdown);
    expect(ta.style.display).toBe('none');
    expect(toggle.textContent).toBe('編集に戻る');
    expect(top.textContent).toBe('編集に戻る');
    observeDiagramEmbeds(preview);
    await displayed(window, '#preview img');
    expect(preview.querySelector('img')?.getAttribute('src')).toContain(pathOf(id) + '/revisions/1/blobs/');
    top.click();
    expect(toggle.textContent).toBe('プレビュー');
    expect(ta.style.display).toBe('block');
    expect(ta.value).toBe(markdown);
    expect(preview.innerHTML).toBe('');
    toggle.click();
    expect(preview.querySelector('[data-tasklog-diagram-src]')).toBeTruthy();
  });
});

scenario('document previews embed saved references but keep inline links and code as text', async (f) => {
  const id = await f.create();
  const { renderDocumentPreviewHtml } = await import(client + 'views/documents.ts');
  await inMarkdown('', true, async ({ document }) => {
    const link = '[構成図](/diagrams/' + id + '?view=embed)';
    const content = [link, '参照 ' + link, '~~~md\n' + link + '\n~~~'].join('\n\n');
    document.body.innerHTML = renderDocumentPreviewHtml({ icon: 'file', title: '本文', content });
    expect(document.querySelectorAll('[data-tasklog-diagram-src]')).toHaveLength(1);
    expect(document.querySelectorAll('.doc-preview-body a')).toHaveLength(2);
    expect(document.querySelector('code')?.textContent).toContain(link);
  });
});

scenario('only standalone paragraphs embed when the same URL occurs in a loose list', async (f) => {
  const id = await f.create();
  const link = ref(id);
  await inMarkdown('- 一覧\n\n  ' + link + '\n\n' + link, true, async (window) => {
    const { document } = window;
    expect(document.querySelector('li p a')).toBeTruthy();
    expect(document.querySelector('li [data-tasklog-diagram-src]')).toBeNull();
    await displayed(window, '[data-tasklog-diagram-src] img');
    expect(document.querySelectorAll('[data-tasklog-diagram-src]')).toHaveLength(1);
  });
});

scenario('A15: valid and invalid Mermaid coexist with one folded live embed and an inert code sample', async (f) => {
  const id = await f.create();
  const valid = 'flowchart LR\n  A[受付] --> B[審査]';
  const invalid = 'flowchart LR\n  A -->\n  ??? broken (((';
  const fence = '~~~';
  const block = (kind: string, content: string) => fence + kind + '\n' + content + '\n' + fence;
  const raw = [
    block('mermaid', valid),
    block('mermaid', invalid),
    block('md', ref(id, 'whole', 1)),
    ':::details 参照\n' + ref(id) + '\n:::',
  ].join('\n\n');
  await patch(issue1, { description: raw });
  expect((await api(pathOf(id) + '/backlinks')).items).toMatchObject([{ source_type: 'issue', pinned_rev: null, embedded: 1 }]);
  f.requests.length = 0;
  await inMarkdown(raw, true, async (window) => {
    const { document } = window;
    await displayed(window, 'details img');
    expect(document.querySelectorAll('[data-tasklog-diagram-src]')).toHaveLength(1);
    expect(document.querySelector('code.language-md')?.textContent).toContain(ref(id, 'whole', 1));
    const blocks = document.querySelectorAll('code.language-mermaid');
    expect(blocks).toHaveLength(2);
    Object.assign(window.SVGElement.prototype, { getBBox: () => ({ x: 0, y: 0, width: 40, height: 20 }), getComputedTextLength: () => 40 });
    for (const code of blocks) {
      code.classList.remove('language-mermaid');
      await drawDiagram(code);
    }
    expect(document.querySelector('img.mermaid-diagram')?.getAttribute('alt')?.trimEnd()).toBe(valid);
    expect(document.body.textContent).toContain(invalid);
    expect(document.body.textContent).toContain('Mermaid の図を表示できません');
    expect(document.querySelector('details img')?.getAttribute('src')).toContain(pathOf(id) + '/revisions/1/');
  });
  expect(f.requests).toEqual([root + '/resolve']);
});

scenario(
  'A17: single editing works by default, off overrides legacy enablement and re-enabling preserves revisions without Rooms',
  async (f) => {
    expect(await api('/api/bootstrap')).toMatchObject({ diagramsEnabled: true, diagramsRealtime: false });
    const id = await f.create();
    const before = await readDiagram(id);
    expect(before.diagram.write_mode).toBe('single');
    Object.assign(f.env, { DIAGRAMS_MODE: 'off', DIAGRAMS_ENABLED: '1' });
    expect((await api('/api/auth/me')).diagramsEnabled).toBe(false);
    await assert.rejects(readDiagram(id), { status: 404 });
    expect((await f.local(before.revision.source_url)).status).toBe(404);
    expect((await patch(issue1, { description: '既存の課題' })).issue.description).toBe('既存の課題');
    f.requests.length = 0;
    await inMarkdown(ref(id), false, async (window) => {
      expect(window.document.querySelector('[data-tasklog-diagram-src]')).toBeNull();
      expect(window.document.querySelector('a')?.textContent).toBe('図');
    });
    expect(f.requests).toEqual([]);
    Object.assign(f.env, { DIAGRAMS_MODE: 'single' });
    expect((await api('/api/auth/me')).diagramsEnabled).toBe(true);
    expect((await api(root)).rooms_enabled).toBe(false);
    await assert.rejects(reserveDiagram('Room', 'scene', undefined, true), { status: 422 });
    expect((await readDiagram(id)).revision.source_blob).toBe(before.revision.source_blob);
    expect(await (await loadOriginal(id, before.revision)).json()).toEqual(model());
    await publish(id, model(), 1);
    expect((await readDiagram(id)).diagram.head).toBe(2);
    const description = (await api(issue1)).issue.description;
    f.requests.length = 0;
    await inMarkdown(description, true, async (window) => {
      expect(window.document.body.textContent).toContain('既存の課題');
    });
    expect(f.requests).toEqual([]);
  }
);

scenario(
  'A19: copying to a different team transfers one snapshot without grants, previous references or internal review messages',
  async (f) => {
    const spaces = '/api/diagram-spaces';
    const source = (await write(spaces, { name: '開発' })).space;
    const target = (await write(spaces, { name: '共有先' })).space;
    await write(spaces + '/' + source.id + '/members/' + f.member, { role: 'editor' }, 'PUT');
    await write(spaces + '/' + target.id + '/members/' + f.guest, { role: 'viewer' }, 'PUT');
    const { id } = (await write(root, { space_id: source.id, title: '設計' })).diagram;
    await publish(id);
    const anchor_id = await anchor(id, 'e_1');
    const path = pathOf(id);
    const secret = '内部指摘';
    await write(path + '/threads', { rev: 1, anchor_id, body: secret });
    const issue = (await patch(issue1, { description: ref(id, anchor_id) })).issue;
    expect((await api(path + '/backlinks')).items).toHaveLength(1);
    expect((await api(path + '/threads')).messages).toMatchObject([{ body: secret }]);
    await publish(id, model(), 1);
    const copy = (await write(path + '/copy', { title: '共有用', rev: 2, destination_space_id: target.id })).diagram;
    expect(copy).toMatchObject({ head: 1, space_id: target.id });
    const destination = pathOf(copy.id);
    expect(f.sqlite.prepare('SELECT id FROM diagram_anchors WHERE diagram_id=?').all(copy.id)).toEqual([{ id: 'whole' }]);
    f.as(f.member);
    expect((await readDiagram(id)).capabilities.can_edit).toBe(true);
    await assert.rejects(readDiagram(copy.id), { status: 404 });
    f.as(f.guest);
    await assert.rejects(readDiagram(id), { status: 404 });
    await assert.rejects(api(path + '/threads'), { status: 404 });
    const view = await readDiagram(copy.id);
    expect(view.capabilities).toMatchObject({ can_edit: false, can_comment: false, can_read_source: false });
    expect((await f.local(view.pages[0].preview_url)).status).toBe(200);
    expect((await api(destination + '/backlinks')).items).toEqual([]);
    expect(await api(destination + '/threads')).toEqual({ items: [], messages: [] });
    expect((await api(issue1 + '/diagrams')).mentions).toEqual([]);
    // Only project diagrams support explicit issue links. Check them against
    // a second project-scoped copy where the viewer can read both sets of links.
    f.as(f.owner);
    const projectDiagramId = await f.create();
    await link(projectDiagramId, 'whole', issue.id);
    const projectCopy = (
      await write(pathOf(projectDiagramId) + '/copy', { title: '同じ公開範囲', rev: 1, destination_project_id: f.project })
    ).diagram;
    expect((await api(pathOf(projectCopy.id) + '/issues')).items).toEqual([]);
    expect((await api(pathOf(projectDiagramId) + '/issues')).items).toHaveLength(1);
  }
);
