import { beforeAll, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { objectKey } from '../../server/diagrams/storage.ts';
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
const { renderMarkdown } = await import(client + 'markdown.ts');
const { api, state } = await import(client + 'api.ts');
const { reserveDiagram, readDiagram, prepareDiagramBlobs, uploadDiagramBlob, commitDiagramRevision } = await import(
  client + 'diagrams/client.ts'
);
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
  const { env, sqlite } = await seededEnv({ STORAGE: bucket, DIAGRAMS_MODE: 'single' });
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
  const comment = await write(issue1 + '/comments', { content: ref(id) });
  f.as(f.guest);
  expect((await api(pathOf(id) + '/backlinks')).items).toMatchObject([{ source_id: comment.commentId }]);
  f.as(f.owner);
  // The comment editor changes content only. Simulate an existing visibility
  // change independently, then exercise the actual edit and indexing paths.
  f.sqlite.prepare('UPDATE issue_comments SET is_internal=1 WHERE id=?').run(comment.commentId);
  const content = [secret, ref(id), ref(hidden.id)].join('\n\n');
  await patch(issue1 + '/comments/' + comment.commentId, { content });
  expect((await api(issue1 + '/diagrams')).mentions).toHaveLength(2);
  expect((await api(pathOf(id) + '/backlinks')).items).toHaveLength(1);
  f.as(f.guest);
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

async function inMarkdown(raw: string, enabled: boolean, run: (dom: JSDOM['window']) => Promise<void>) {
  const { window } = new JSDOM('<body></body>', { url: origin });
  const dom = { document: window.document, purify: createDOMPurify(window) };
  const globals = { document: window.document, location: window.location, MutationObserver: window.MutationObserver };
  const old = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const diagramsEnabled = state.diagramsEnabled;
  try {
    Object.assign(globalThis, globals);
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
scenario('A05: a comment pins rev 7 while the present-day anchor reports its last visible revision', async (f) => {
  const id = await f.create();
  const path = pathOf(id);
  const anchor_id = await anchor(id, 'e_1');
  const target = { id, anchor_id };
  for (let base = 1; base < 7; base++) await publish(id, model(), base);
  const { commentId } = await write(issue1 + '/comments', { content: ref(id, anchor_id, 7) });
  const removed = model();
  removed.pages[0].elements.shift();
  await publish(id, removed, 7);
  const resolve = () => write(root + '/resolve', { items: [{ ...target, rev: 7 }, target] });
  const { items } = await resolve();
  expect(items[0]).toMatchObject({ state: 'ok', rev: 7, head: 8, page_id: 'p_1' });
  expect(items[0].preview_url).toContain('/revisions/7/');
  expect((await f.local(items[0].preview_url)).status).toBe(200);
  expect(items[1]).toEqual({ state: 'detached', rev: 8, head: 8, last_seen_rev: 7 });
  expect((await api(issue1 + '/diagrams')).mentions).toMatchObject([{ pinned_rev: 7, source_id: commentId, anchor_id }]);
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
  f.bucket.get = async (...args) => {
    const result = await read(...args);
    if (args[0] === historical) f.sqlite.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(f.project, f.guest);
    return result;
  };
  f.as(f.guest);
  const response = await write(root + '/resolve', { items: [{ id, anchor_id, rev: 2 }] });
  expect(response.items).toEqual([{ state: 'unavailable' }]);
});
