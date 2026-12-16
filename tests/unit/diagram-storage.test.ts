import { beforeAll, describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import { sqliteAsD1 } from '../../scripts/lib/sqlite-d1.ts';
import { refreshDiagramMentions } from '../../server/diagrams/mentions.ts';
import { collectAbandonedCopies } from '../../server/diagrams/copy-jobs.ts';
import { orphanCandidates, revisionCandidates } from '../../server/diagrams/maintenance.ts';
import { Hono, type Handler, type MiddlewareHandler } from 'hono';
import apiMiddleware from '../../middleware/01.api.ts';
import { measurePage } from '../../spec/diagrams/geometry.ts';
import type { Scene } from '../../spec/diagrams/scene.ts';
import { diagramTemplates, templateFields } from '../../spec/diagrams/templates.ts';
import { diagramAccess, roomAccess, ownsDiagramSpace } from '../../server/diagrams/access.ts';
import {
  checkPreviews,
  checkRoomManifestSize,
  commitRoomCheckpoint,
  editableDiagram,
  getRevision,
  restoreRevision,
  revisionScene,
  saveRevision,
  saveTarget,
} from '../../server/diagrams/revisions.ts';
import { blobUrl, objectKey, readManifest, sha256, type DiagramManifest } from '../../server/diagrams/storage.ts';
import { createBackgroundContext, createMemoryBucket } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { loadApiRoutes, METHODS } from '../helpers/route-app.ts';

const app = new Hono();
const root = '/api/diagrams';
const png = Uint8Array.from(
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
);
const scene: Scene = {
  schema: 1,
  pages: [
    { id: 'p_1', name: '受付', elements: [{ id: 'e_1', kind: 'rect', box: [0, 0, 160, 80], text: '申込' }] },
    { id: 'p_2', name: '確認', elements: [] },
  ],
};
const encode = (data: unknown) => new TextEncoder().encode(typeof data === 'string' ? data : JSON.stringify(data));
const headers = (requestId: string) => ({ 'Idempotency-Key': requestId });

function previewPng(width: number, height: number, level = 6, encoded?: Buffer) {
  function chunk(name: string, payload: Buffer) {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(name), payload, Buffer.alloc(4)]);
    bytes.writeUInt32BE(payload.length, 0);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const pixels = encoded ?? deflateSync(Buffer.alloc((width * 3 + 1) * height), { level });
  return Uint8Array.from(Buffer.concat([png.subarray(0, 8), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]));
}

beforeAll(async () => {
  app.use(apiMiddleware as unknown as MiddlewareHandler);
  for (const [path, module] of Object.entries(await loadApiRoutes())) {
    if (
      !['/api/issues/:key/diagrams', '/api/org/users/:id', '/api/projects/:key', '/api/projects/:key/members/:id'].includes(path) &&
      !/^(\/api\/(diagram-spaces|diagrams)(\/|$)|\/api\/projects\/:key\/diagrams$)/.test(path)
    )
      continue;
    for (const method of METHODS) if (module[method]) app.on(method, path, module[method] as Handler);
  }
});

type CreateResult = { diagram: { id: string; space_id: string; head: number; epoch: number; title: string; updated_at: string } };
type Details = CreateResult & {
  capabilities: { can_edit: boolean; can_manage: boolean; can_comment: boolean };
  revision: { source_url: string; manifest_url: string; preview_pending: boolean };
  pages: { preview_url: string }[];
};
type Staged = { source_blob: string; manifest_blob: string; purpose: 'manual'; base_rev: number; epoch: number };
function manifestFor(model: Scene, previewId: string): DiagramManifest {
  return {
    schema: 1,
    pages: model.pages.map((page) => {
      const { worldBounds, elements } = measurePage(page);
      return { pageId: page.id, name: page.name, worldBounds, elements, pixelWidth: 1, pixelHeight: 1, previewId };
    }),
  };
}

// Use the browser's actual hash keys and multipart writer against the route.
const client = '../../src/diagrams/client.ts';
const { revisionUpload, revisionBody } = await import(client);

async function bundled(id: string, model = scene, title = '受付フロー') {
  const upload = revisionUpload(id);
  const preview = await upload.add('preview', new Blob([png]));
  const source_blob = await upload.add('source', new Blob([encode(model)]));
  const manifest_blob = await upload.add('manifest', new Blob([encode(manifestFor(model, preview))]));
  const files = await upload.finish();
  const form: FormData = revisionBody({ source_blob, manifest_blob, base_rev: 0, epoch: 1, purpose: 'auto', title }, files);
  return { form, preview, source_blob };
}

async function fixture(flags: Record<string, unknown> = {}) {
  const bucket = createMemoryBucket();
  const { env, sqlite } = await seededEnv({ STORAGE: bucket, ...flags });
  const actor = userIdOf(sqlite, 'sato'),
    other = userIdOf(sqlite, 'suzuki'),
    admin = userIdOf(sqlite, 'admin');
  const project = Number(sqlite.prepare("SELECT id FROM projects WHERE project_key='TASK'").get()?.id);
  const users = new Map([actor, other, admin].map((id) => [id, sessionCookieFor(sqlite, id)]));
  const background = createBackgroundContext();
  const ctx = { waitUntil: (p: Promise<unknown>) => background.waitUntil(p), passThroughOnException() {}, props: {} };
  async function call(method: string, path: string, body?: unknown, user = actor, key: string = crypto.randomUUID()) {
    const form = body instanceof Uint8Array;
    const data = body === undefined ? undefined : form || body instanceof FormData ? body : JSON.stringify(body);
    const request = new Request('http://localhost:8787' + path, {
      method,
      body: data,
      headers: {
        ...(users.has(user) ? { Cookie: users.get(user)! } : {}),
        ...(key ? headers(key) : {}),
        ...(body instanceof FormData ? {} : { 'Content-Type': form ? 'application/octet-stream' : 'application/json' }),
      },
    });
    const res = await app.request(request, undefined, env, ctx);
    await background.flush();
    return res;
  }
  const post = (path: string, body: unknown, user = actor, key?: string) => call('POST', path, body, user, key);
  const get = (path: string, user = actor) => call('GET', path, undefined, user);
  async function create(body: object = { personal: true, title: '下書き', format: 'scene' }, user = actor, key?: string) {
    const response = await post(root, body, user, key);
    expect(response.status).toBe(201);
    return (await response.json<CreateResult>()).diagram;
  }
  async function upload(id: string, purpose: string, data: Uint8Array, user = actor) {
    const path = `${root}/${id}/blobs?purpose=${purpose}&sha256=${await sha256(data)}`;
    const response = await post(path, data, user);
    expect(response.status).toBe(201);
    return (await response.json<{ blob_id: string }>()).blob_id;
  }
  async function stage(id: string, model = scene, user = actor) {
    const source_blob = await upload(id, 'source', encode(model), user);
    const previewId = await upload(id, 'preview', png, user);
    const manifest = manifestFor(model, previewId);
    const manifest_blob = await upload(id, 'manifest', encode(manifest), user);
    const payload: Staged = { source_blob, manifest_blob, base_rev: 0, epoch: 1, purpose: 'manual' };
    return { payload, manifest, previewId };
  }
  const queries = () => (env.DB as unknown as { _queries(): number })._queries();
  return {
    env,
    queries,
    db: env.DB,
    storage: env.STORAGE,
    sqlite,
    actor,
    other,
    admin,
    project,
    bucket,
    call,
    post,
    get,
    create,
    upload,
    stage,
  };
}

describe('diagram routes with the API middleware and migrated SQLite', () => {
  test('an explicit legacy opt-out or invalid mode still blocks reads and writes', async () => {
    for (const flags of [{ DIAGRAMS_ENABLED: '0' }, { DIAGRAMS_MODE: null }, { DIAGRAMS_MODE: 'unknown', DIAGRAMS_ENABLED: '1' }]) {
      const disabled = await fixture(flags);
      expect((await disabled.get(root)).status).toBe(404);
      expect((await disabled.post(root, { personal: true, title: 'test' })).status).toBe(404);
    }
  });

  test('default single editing requires sign-in and a UUID for mutations', async () => {
    const f = await fixture();
    expect(await (await f.get(root)).json()).toMatchObject({ items: [], rooms_enabled: false });
    expect((await f.get(root, 0)).status).toBe(401);
    expect((await f.post(root, { personal: true, title: 'test' }, f.actor, '')).status).toBe(422);
    expect((await f.post(root, { personal: true, title: 'test', write_mode: 'room' })).status).toBe(422);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagrams').get()?.n).toBe(0);
  });

  test('template search and field keys work without creating diagrams, including across pages', async () => {
    const f = await fixture();
    const list = async (query: string) =>
      (await f.get(root + '/templates?' + query)).json<{
        items: { id: string; premium: boolean }[];
        total: number;
        next_offset: number | null;
      }>();
    const first = await list('limit=100');
    const next = await list('limit=100&offset=' + first.next_offset);
    expect(first.total).toBe(187);
    expect(next.next_offset).toBeNull();
    expect(new Set([...first.items, ...next.items].map((t) => t.id)).size).toBe(first.total);
    const found = await list('premium=true&q=ＯＫＲ');
    expect(found.items.map((t) => t.id)).toEqual(['okr']);
    const info = await (await f.get(root + '/templates/okr')).json<{ fields: { key: string; text: string }[] }>();
    expect(await (await f.get(root + '/templates/okr')).json()).toEqual(info);
    expect(info.fields[0].key).toBe('t1');
    expect((await f.get(root + '/templates/not-a-template')).status).toBe(404);
    expect((await f.get(root + '/templates?offset=-1')).status).toBe(422);
    expect((await f.get(root + '/templates', 0)).status).toBe(401);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagrams').get()?.n).toBe(0);
  });

  test('every advertised template can be customized and read back as an editable scene', async () => {
    const f = await fixture();
    for (const [template_id, title] of diagramTemplates) {
      const meta = await (await f.get(root + '/templates/' + template_id)).json<{ fields: { key: string; text: string }[] }>();
      const key = meta.fields[0].key;
      const response = await f.post(root + '/compose', { title, personal: true, template_id, values: { [key]: '変更済み' } });
      assert.equal(response.status, 201, template_id);
      const { diagram } = await response.json<CreateResult>();
      const stored = await revisionScene(f.db, f.storage, diagram.id, 1);
      assert.equal(stored.pages[0].name, title);
      const fields = templateFields(stored.pages[0]);
      assert.equal(fields[0].element.text, '変更済み', template_id);
      assert.deepEqual(
        fields.map((field) => field.key),
        meta.fields.map((field) => field.key)
      );
      const manifest = await readManifest(f.storage, (await getRevision(f.db, diagram.id, 1))!);
      assert.deepEqual(manifest.pages[0].elements, measurePage(stored.pages[0]).elements);
    }
  });

  test('composes a private native diagram atomically, rejects invalid changes and publishes only its matching preview', async () => {
    const f = await fixture();
    const create = root + '/compose';
    const settings = { title: '申し込み', personal: true };
    const page = { name: '受付', elements: scene.pages[0].elements };
    const body = { ...settings, page };
    for (const bad of [
      {},
      { page, template_id: 'flow' },
      { template_id: 'missing' },
      { template_id: 'flow', values: { unknown: '無効' } },
      { template_id: 'okr', values: { t1: false } },
      { page, values: { t1: '無効' } },
      { page: { name: '画像', elements: [{ id: 'e_img', kind: 'image', box: [0, 0, 1, 1], alt: '', assetId: 'b_a_example' }] } },
      { page: { name: '重複', elements: [...page.elements, ...page.elements] } },
    ])
      expect((await f.post(create, { ...settings, ...bad })).status).toBe(422);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagrams').get()?.n).toBe(0);
    const key = crypto.randomUUID();
    const made = await f.post(create, body, f.actor, key);
    expect(made.status).toBe(201);
    const { diagram } = await made.json<CreateResult>();
    const { id } = diagram;
    const path = root + '/' + id;
    expect((await (await f.post(create, body, f.actor, key)).json<CreateResult>()).diagram.id).toBe(id);
    expect(diagram.head).toBe(1);
    expect((await f.get(path + '/content', f.other)).status).toBe(404);
    expect((await f.get(path + '/content', f.admin)).status).toBe(404);
    expect((await f.get(path + '/content?page_id=p_missing')).status).toBe(404);
    expect(f.sqlite.prepare("SELECT created_rev FROM diagram_anchors WHERE diagram_id=? AND id='whole'").get(id)?.created_rev).toBe(1);
    const scene1 = await revisionScene(f.db, f.storage, id, 1);
    expect(scene1.pages[0].elements).toEqual(page.elements);
    const r = await getRevision(f.db, id, 1);
    expect(r?.preview_pending).toBe(1);
    expect(r?.room_seq).toBeNull();
    const { manifest } = await f.stage(id, scene1);
    const preview = {
      rev: 1,
      through_seq: null,
      manifest_blob: await f.upload(id, 'manifest', encode(manifest)),
      source_sha256: r!.sha256,
    };
    expect((await f.post(path + '/preview', { ...preview, through_seq: 0 })).status).toBe(409);
    expect((await f.post(path + '/preview', { ...preview, source_sha256: undefined })).status).toBe(422);
    expect((await f.post(path + '/preview', preview)).status).toBe(200);
    expect((await getRevision(f.db, id, 1))?.preview_pending).toBe(0);
    const update = { base_rev: 1, epoch: diagram.epoch, expected_updated_at: diagram.updated_at };
    for (const bad of [
      {},
      { changes: {} },
      { changes: { e_1: 1 } },
      { changes: { unknown: '名称' } },
      { page },
      { values: { t1: 'テスト' } },
      { replace: true },
    ])
      expect((await f.post(path + '/content', { ...update, ...bad })).status).toBe(422);
    expect((await f.post(path + '/content', { ...update, title: '誤った更新', expected_updated_at: '古い日時' })).status).toBe(409);
    const edit = { ...update, changes: { e_1: '受付完了' }, append_template: 'okr', values: { t1: '目標' } };
    expect((await f.post(path + '/content', edit)).status).toBe(201);
    expect((await f.post(path + '/content', edit)).status).toBe(409);
    const scene2 = await revisionScene(f.db, f.storage, id, 2);
    expect(scene2.pages[0].elements[0]).toMatchObject({ id: 'e_1', text: '受付完了' });
    expect(scene2.pages[1].elements[0]).toMatchObject({ text: '目標' });
    expect(await revisionScene(f.db, f.storage, id, 1)).toEqual(scene1);
  });

  test('a bundled autosave commits two pages once and a lost response can be replayed', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const path = root + '/' + id + '/revisions';
    const key = crypto.randomUUID();
    const { form, preview } = await bundled(id);
    expect((await f.post(path, form, f.other)).status).toBe(404);
    const before = f.queries();
    const saved = await f.post(path, form, f.actor, key);
    expect(saved.status).toBe(201);
    expect(f.queries() - before).toBeLessThanOrEqual(4);
    const result = await saved.json();
    expect(result).toMatchObject({ rev: 1 });
    expect(await (await f.post(path, form, f.actor, key)).json()).toEqual(result);
    expect((await f.post(path, (await bundled(id, scene, '別タイトル')).form, f.actor, key)).status).toBe(409);
    expect((await f.post(path, form)).status).toBe(409);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_blob_uploads').get()?.n).toBe(0);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_revisions').get()?.n).toBe(1);
    expect(await revisionScene(f.db, f.storage, id, 1)).toEqual(scene);
    expect(new Uint8Array(await (await f.get(blobUrl(id, 1, preview))).arrayBuffer())).toEqual(png);
  });

  test('a multipart autosave above 2 MiB reaches storage without separate blob uploads', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const model = structuredClone(scene);
    const shape = model.pages[0].elements[0];
    assert.ok('text' in shape);
    shape.text = '作図'.repeat(400_000);
    const { form, source_blob } = await bundled(id, model);
    const path = root + '/' + id;
    const key = crypto.randomUUID();
    const saved = await f.post(path + '/revisions', form, f.actor, key);
    expect(saved.status).toBe(201);
    expect(await (await f.post(path + '/revisions', form, f.actor, key)).json()).toEqual(await saved.json());
    const source = await f.get(blobUrl(id, 1, source_blob));
    expect(source.status).toBe(200);
    expect(await sha256(await source.text())).toBe(await sha256(encode(model)));
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_blob_uploads').get()?.n).toBe(0);
    expect((await f.post(path + '/revisions', model)).status).toBe(413);
    expect((await f.post(path + '/threads', form)).status).toBe(413);
  });

  test('a streamed bundle is size-checked after access and before parsing', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const form = new FormData();
    form.set('metadata', ' '.repeat(5 * 1024 * 1024));
    for (const action of ['revisions', 'preview']) {
      const path = root + '/' + id + '/' + action;
      expect((await f.post(path, form, 0)).status).toBe(401);
      expect((await f.post(path, form)).status).toBe(413);
    }
    expect(f.bucket.objects.size).toBe(0);
  });

  test('a pending preview accepts a PNG above 2 MiB and publishes it on the original revision', async () => {
    const f = await fixture();
    const page = { name: '受付', elements: scene.pages[0].elements };
    const created = await f.post(root + '/compose', { title: '受付', personal: true, page });
    expect(created.status).toBe(201);
    const {
      diagram: { id },
    } = await created.json<CreateResult>();
    const revision = await getRevision(f.db, id, 1);
    assert.ok(revision?.preview_pending);
    const upload = revisionUpload(id);
    const bytes = previewPng(1024, 768, 0);
    expect(bytes.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    const preview = await upload.add('preview', new Blob([bytes]));
    const manifest = manifestFor(await revisionScene(f.db, f.storage, id, 1), preview);
    Object.assign(manifest.pages[0], { pixelWidth: 1024, pixelHeight: 768 });
    const manifest_blob = await upload.add('manifest', new Blob([encode(manifest)]));
    const form = revisionBody({ rev: 1, through_seq: null, source_sha256: revision.sha256, manifest_blob }, await upload.finish());
    expect((await f.post(root + '/' + id + '/preview', form)).status).toBe(200);
    expect((await getRevision(f.db, id, 1))?.preview_pending).toBe(0);
    const stored = await f.get(blobUrl(id, 1, preview));
    expect(stored.status).toBe(200);
    expect(await sha256(new Uint8Array(await stored.arrayBuffer()))).toBe(await sha256(bytes));
  });

  test('incomplete, corrupt, repeated, extra and over-budget parts cannot publish a snapshot', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const path = root + '/' + id + '/revisions';
    const { form, preview } = await bundled(id);
    form.delete(preview);
    expect((await f.post(path, form)).status).toBe(422);
    form.set(preview, new Blob(['wrong digest']), preview);
    expect((await f.post(path, form)).status).toBe(422);
    form.set(preview, new Blob([png]), preview);
    form.append(preview, new Blob([png]), preview);
    expect((await f.post(path, form)).status).toBe(422);
    form.set(preview, new Blob([png]), preview);
    const extra = 'b_p_' + (await sha256('extra'));
    form.set(extra, new Blob(['extra']), extra);
    expect((await f.post(path, form)).status).toBe(422);
    form.set(extra, new Blob([new Uint8Array(4 * 1024 * 1024 + 1)]), extra);
    expect((await f.post(path, form)).status).toBe(413);
    expect(f.bucket.objects.size).toBe(0);
    form.delete(extra);
    f.bucket.put = async () => {
      throw new Error('synthetic bundle failure');
    };
    expect((await f.post(path, form)).status).toBe(503);
    expect(f.sqlite.prepare('SELECT head FROM diagrams WHERE id=?').get(id)?.head).toBe(0);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_revisions').get()?.n).toBe(0);
  });

  test('bundling preserves the source format and byte limits for imported drawings', async () => {
    const f = await fixture();
    for (const [format, source, status] of [
      ['drawio', '<not-a-drawing />', 422],
      ['mermaid', 'x'.repeat(200_001), 413],
    ] as const) {
      const { id } = await f.create({ personal: true, title: '取り込み', format });
      const form = new FormData();
      const manifest = encode({ schema: 1, pages: [] });
      const source_blob = 'b_s_' + (await sha256(source));
      const manifest_blob = 'b_m_' + (await sha256(manifest));
      form.set(source_blob, new Blob([source]), source_blob);
      form.set(manifest_blob, new Blob([manifest]), manifest_blob);
      form.set('metadata', JSON.stringify({ source_blob, manifest_blob, purpose: 'import', epoch: 1, base_rev: 0 }));
      expect((await f.post(root + '/' + id + '/revisions', form)).status).toBe(status);
    }
    expect(f.bucket.objects.size).toBe(0);
  });

  test('a bundle still needs an image grant for this diagram', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const assetId = await f.upload((await f.create()).id, 'asset', png);
    const model = structuredClone(scene);
    model.pages[1].elements.push({ id: 'e_2', kind: 'image', box: [1, 2, 3, 4], assetId, alt: '確認' });
    const { form } = await bundled(id, model);
    const path = root + '/' + id + '/revisions';
    expect((await f.post(path, form)).status).toBe(422);
    expect(await f.upload(id, 'asset', png)).toBe(assetId);
    expect((await f.post(path, form)).status).toBe(201);
  });

  test('a missing manifest affects only its own entries and interleaved anchors share a single read', async () => {
    const f = await fixture();
    const good = await f.create();
    const missing = await f.create();
    for (const { id } of [good, missing]) {
      expect((await f.post(root + '/' + id + '/revisions', (await bundled(id)).form)).status).toBe(201);
    }
    const absent = await getRevision(f.db, missing.id, 1);
    const read = f.bucket.get.bind(f.bucket);
    const reads: string[] = [];
    f.bucket.get = (...args) => {
      reads.push(args[0]);
      if (args[0] === absent?.manifest_key) throw new Error('R2 unavailable');
      return read(...args);
    };
    const reply = await f.post(root + '/resolve', {
      items: [{ id: good.id }, { id: missing.id }, { id: good.id, anchor_id: 'whole' }, { id: missing.id, rev: 1 }],
    });
    assert.equal(reply.status, 200);
    const { items } = await reply.json<{ items: { state: string }[] }>();
    assert.deepEqual(
      items.map((m) => m.state),
      ['ok', 'unavailable', 'ok', 'unavailable']
    );
    assert.equal(reads.length, 2);
  });

  test('a later edit preserves only verified references and immediately hides obsolete backlinks', async () => {
    const f = await fixture();
    const own = await f.create();
    const other = await f.create({ personal: true, title: '別の図' }, f.other);
    for (const [diagram, actor] of [
      [own, f.actor],
      [other, f.other],
    ] as const) {
      expect((await f.post(root + '/' + diagram.id + '/revisions', (await bundled(diagram.id)).form, actor)).status).toBe(201);
    }
    const issue = Number(f.sqlite.prepare("SELECT id FROM issues WHERE issue_key='TASK-1'").get()?.id);
    const update = f.sqlite.prepare('UPDATE issues SET description=? WHERE id=?');
    const refresh = (actor: number, body: string) => refreshDiagramMentions(f.env, 'issue', issue, actor, 'http://localhost:8787', body);
    const mentions = async (actor: number) =>
      (await (await f.get('/api/issues/TASK-1/diagrams', actor)).json<{ mentions: { diagram_id: string; occurrence: number }[] }>())
        .mentions;
    const a = '[A](/diagrams/' + own.id + ')';
    const b = '[B](/diagrams/' + other.id + ')';
    update.run(a, issue);
    await refresh(f.actor, a);
    assert.equal((await mentions(f.actor)).length, 1);
    const latest = b + ' ' + a + ' ' + a;
    update.run(latest, issue);
    await refresh(f.actor, a);
    assert.deepEqual(await mentions(f.actor), []);
    await refresh(f.other, latest);
    assert.deepEqual(
      (await mentions(f.actor)).map((r) => r.occurrence),
      [1]
    );
    assert.deepEqual(
      (await mentions(f.other)).map((r) => r.occurrence),
      [0]
    );
    await refresh(f.actor, a);
    assert.deepEqual(
      (await mentions(f.other)).map((r) => r.diagram_id),
      [other.id]
    );
    update.run(b, issue);
    // Even if no index job ran after this edit, neither list can expose old rows.
    assert.deepEqual(await mentions(f.actor), []);
    const backlinks = await (await f.get(root + '/' + own.id + '/backlinks')).json<{ items: unknown[] }>();
    assert.deepEqual(backlinks.items, []);
    const before = f.queries();
    await refresh(f.other, '図を含まない本文');
    assert.equal(f.queries(), before);
  });

  test('fifty diagram references use bounded D1 calls and keep visibility and occurrence order', async () => {
    const f = await fixture();
    const { id } = await f.create();
    expect((await f.post(root + '/' + id + '/revisions', (await bundled(id)).form)).status).toBe(201);
    const hidden = await f.create({ personal: true, title: '非公開' }, f.other);
    const requests = Array.from({ length: 50 }, (_, i) => ({ id: i === 0 || i === 49 ? id : i === 1 ? hidden.id : 'd_missing_' + i }));
    const before = f.queries();
    const response = await f.post(root + '/resolve', { items: requests });
    expect(f.queries() - before).toBeLessThanOrEqual(2);
    const { items } = await response.json<{ items: Array<{ state: string }> }>();
    expect(items).toHaveLength(50);
    expect(items[0]).toEqual(items[49]);
    expect(items[0].state).not.toBe('unavailable');
    expect(items.slice(1, 49).every((item) => item.state === 'unavailable')).toBe(true);

    const issue = Number(f.sqlite.prepare("SELECT id FROM issues WHERE issue_key='WEB-1'").get()?.id);
    const update = f.sqlite.prepare('UPDATE issues SET description=? WHERE id=?');
    const refresh = () =>
      refreshDiagramMentions(
        f.env,
        'issue',
        issue,
        f.actor,
        'http://localhost:8787',
        String(f.sqlite.prepare('SELECT description FROM issues WHERE id=?').get(issue)?.description)
      );
    update.run(
      Array.from({ length: 50 }, (_, i) => '[図](/diagrams/' + (i === 1 ? hidden.id : id) + '?rev=1&anchor=whole)').join(' '),
      issue
    );
    await refresh();
    const since = f.queries();
    const linked = await (await f.get('/api/issues/WEB-1/diagrams')).json<{ mentions: Array<{ occurrence: number }> }>();
    expect(f.queries() - since).toBeLessThanOrEqual(5);
    expect(linked.mentions.map((m) => m.occurrence)).toEqual([0, ...Array.from({ length: 48 }, (_, i) => i + 2)]);
    expect(await (await f.get('/api/issues/WEB-1/diagrams', f.admin)).json()).toMatchObject({ mentions: [] });
    update.run('図へのリンクなし', issue);
    await refresh();
    expect(f.sqlite.prepare("SELECT 1 FROM diagram_mentions WHERE source_type='issue' AND source_id=?").get(issue)).toBeUndefined();
  });

  test('a reservation is idempotent, private and empty until a complete two-page snapshot is committed', async () => {
    const f = await fixture();
    const key = crypto.randomUUID(),
      body = { personal: true, title: '下書き', format: 'scene' };
    const d = await f.create(body, f.actor, key);
    expect(await f.create(body, f.actor, key)).toEqual(d);
    expect((await f.post(root, { ...body, title: '別名' }, f.actor, key)).status).toBe(409);
    expect(d.head).toBe(0);
    expect((await f.get(root + '/' + d.id, f.admin)).status).toBe(404);
    expect((await (await f.get(root + '/' + d.id)).json<Details>()).revision).toBeNull();
    const assetId = await f.upload(d.id, 'asset', png);
    const model = structuredClone(scene);
    model.pages[1].elements.push({ id: 'e_2', kind: 'image', box: [1, 2, 3, 4], assetId, alt: '確認' });
    const { payload } = await f.stage(d.id, model);
    expect((await f.get(blobUrl(d.id, 1, payload.source_blob))).status).toBe(404);
    const path = root + '/' + d.id;
    const published = await f.post(path + '/revisions', { ...payload, title: '受付フロー' });
    expect(published.status).toBe(201);
    const detail = await (await f.get(path)).json<Details>();
    expect(detail.diagram.title).toBe('受付フロー');
    expect(detail.diagram.head).toBe(1);
    expect(JSON.stringify(detail)).not.toContain('diagrams/v1/');
    const original = await f.get(detail.revision.source_url);
    expect(await original.json()).toEqual(model);
    expect(original.headers.get('Cache-Control')).toContain('no-store');
    expect(new Uint8Array(await (await f.get(detail.pages[1].preview_url)).arrayBuffer())).toEqual(png);
    expect((await f.get(blobUrl(d.id, 1, assetId))).status).toBe(200);
    expect((await f.get(detail.revision.source_url, f.other)).status).toBe(404);
    expect(f.sqlite.prepare('SELECT id FROM diagram_anchors').all()).toEqual([{ id: 'whole' }]);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_spaces').get()?.n).toBe(1);
    expect(() =>
      f.sqlite.prepare("INSERT INTO diagram_spaces(id,kind,name,owner_id) VALUES ('s_duplicate','personal','duplicate',?)").run(f.actor)
    ).toThrow();
    expect(() => f.sqlite.prepare('DELETE FROM diagram_revisions WHERE diagram_id=? AND rev=1').run(d.id)).toThrow();
  });

  test('private thumbnail grants, dimensions and byte limits are verified before publishing either tier', async () => {
    const f = await fixture();
    const team = await (await f.post('/api/diagram-spaces', { name: '設計' })).json<{ space: { id: string } }>();
    const member = '/api/diagram-spaces/' + team.space.id + '/members/' + f.other;
    const { id } = await f.create({ space_id: team.space.id, title: '図' });
    const path = root + '/' + id;
    const { payload, manifest, previewId } = await f.stage(id);
    expect((await f.post(path + '/revisions', payload)).status).toBe(201);
    const large = await f.upload(id, 'preview', previewPng(1280, 640));
    const thumbnail = previewPng(640, 320);
    expect((await f.call('PUT', member, { role: 'editor' })).status).toBe(200);
    const small = await f.upload(id, 'preview', thumbnail, f.other);
    const first = manifest.pages[0];
    Object.assign(first, { pixelWidth: 1280, pixelHeight: 640, previewId: large });
    async function publish(thumbnailId: string) {
      first.thumbnailId = thumbnailId;
      const manifest_blob = await f.upload(id, 'manifest', encode(manifest));
      return f.post(path + '/revisions', { ...payload, manifest_blob, base_rev: 1 });
    }
    // Another editor's staged bytes are not the caller's upload grant.
    expect((await publish(small)).status).toBe(422);
    expect((await publish(large)).status).toBe(422);
    expect((await publish(await f.upload(id, 'preview', previewPng(640, 480)))).status).toBe(422);
    const heavy = previewPng(640, 320, 0);
    expect(heavy.byteLength).toBeGreaterThan(150_000);
    expect((await publish(await f.upload(id, 'preview', heavy))).status).toBe(422);
    first.thumbnailId = payload.source_blob;
    const invalid = encode(manifest);
    expect((await f.post(path + '/blobs?purpose=manifest&sha256=' + (await sha256(invalid)), invalid)).status).toBe(422);
    expect(await f.upload(id, 'preview', thumbnail)).toBe(small);
    expect((await publish(small)).status).toBe(201);
    expect((await f.call('PUT', member, { role: 'viewer' })).status).toBe(200);
    const requests = { items: [{ id }, { id, rev: 1 }, { id }] };
    const read = f.bucket.get.bind(f.bucket);
    const reads: string[] = [];
    f.bucket.get = (...args) => {
      reads.push(args[0]);
      return read(...args);
    };
    const reply = await f.post(root + '/resolve', requests, f.other);
    expect(reads).toHaveLength(2);
    expect(reads.every((key) => key.includes('/manifests/'))).toBe(true);
    const { items } = await reply.json<{ items: Array<{ thumbnail_url: string | null; preview_url: string }> }>();
    expect(items[0].thumbnail_url).toBe(blobUrl(id, 2, small));
    expect(items[0].preview_url).toBe(blobUrl(id, 2, large));
    expect(items[1].thumbnail_url).toBeNull();
    expect(items[1].preview_url).toBe(blobUrl(id, 1, previewId));
    expect(items[2]).toEqual(items[0]);
    const image = await f.get(blobUrl(id, 2, small), f.other);
    expect(image.headers.get('Cache-Control')).toBe('private, no-store');
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(thumbnail);
    expect((await f.get(blobUrl(id, 1, small), f.other)).status).toBe(404);
    expect((await f.get(blobUrl(id, 2, payload.source_blob), f.other)).status).toBe(403);
    expect((await f.call('DELETE', member)).status).toBe(204);
    expect((await f.get(blobUrl(id, 2, small), f.other)).status).toBe(404);
    expect((await f.post(path + '/restore', { from_rev: 2, base_rev: 2 })).status).toBe(201);
    expect((await f.get(blobUrl(id, 3, small))).status).toBe(200);
  });

  test('competing saves, retries and restore advance exactly one revision per request', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const path = `${root}/${id}`;
    const { payload } = await f.stage(id);
    const key = crypto.randomUUID();
    const send = (title: string, k: string) => f.post(path + '/revisions', { ...payload, title }, f.actor, k);
    const k2 = crypto.randomUUID();
    const [a, b] = await Promise.all([send('左', key), send('右', k2)]);
    expect([a.status, b.status].sort((a, b) => a - b)).toEqual([201, 409]);
    const winner = a.status === 201 ? ['左', key] : ['右', k2];
    const conflict = a.status === 409 ? a : b;
    expect((await conflict.json<{ current: { head: number } }>()).current.head).toBe(1);
    expect((await send(winner[0], winner[1])).status).toBe(201);
    expect((await send('別の内容', winner[1])).status).toBe(409);
    expect((await f.post(path + '/revisions', { ...payload, base_rev: 1, epoch: 2 })).status).toBe(409);
    const advanced = await f.post(path + '/revisions', { ...payload, base_rev: 1 });
    expect(advanced.status).toBe(201);
    const restore = { base_rev: 2, from_rev: 1 };
    expect((await f.post(path + '/restore', { ...restore, epoch: 99 })).status).toBe(409);
    const restoreKey = crypto.randomUUID();
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await f.post(path + '/restore', restore, f.actor, restoreKey);
      expect((await res.json<{ rev: number }>()).rev).toBe(3);
    }
    const history = await (await f.get(path + '/revisions?limit=2')).json<{ items: { rev: number }[]; next_before: number }>();
    expect(history.items.map((r) => r.rev)).toEqual([3, 2]);
    expect(history.next_before).toBe(2);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_anchors').get()?.n).toBe(1);
  });

  test('invalid or missing bytes, staged data for a different diagram, and an R2 failure leave no revision', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const path = root + '/' + id;
    const bad = encode('not a scene');
    expect((await f.post(path + '/blobs?purpose=source&sha256=' + (await sha256(bad)), bad)).status).toBe(422);
    expect((await f.post(path + '/blobs?purpose=preview&sha256=' + (await sha256(bad)), bad)).status).toBe(422);
    expect((await f.post(path + '/blobs?purpose=source&sha256=' + (await sha256(png)), bad)).status).toBe(422);
    const { payload, manifest, previewId } = await f.stage(id);
    const second = await f.create();
    expect((await f.post(root + '/' + second.id + '/revisions', payload)).status).toBe(422);
    manifest.pages[0].pixelWidth = 2;
    const wrong = await f.upload(id, 'manifest', encode(manifest));
    expect((await f.post(path + '/revisions', { ...payload, manifest_blob: wrong })).status).toBe(422);
    f.bucket.objects.delete(objectKey(id, previewId));
    expect((await f.post(path + '/revisions', payload)).status).toBe(503);
    f.bucket.put = async () => {
      throw new Error('synthetic storage failure');
    };
    const response = await f.post(path + '/blobs?purpose=preview&sha256=' + (await sha256(png)), png);
    expect(response.status).toBe(503);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_revisions').get()?.n).toBe(0);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_anchors').get()?.n).toBe(0);
  });

  test('a D1 error during attachment indexing rolls back both revision and head', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const { payload } = await f.stage(id);
    const target = await saveTarget(f.db, id, f.actor, crypto.randomUUID());
    f.sqlite.exec("CREATE TRIGGER fail_index BEFORE INSERT ON diagram_revision_blobs BEGIN SELECT RAISE(ABORT,'test failure'); END");
    await assert.rejects(saveRevision(f.db, f.storage, target, payload), /test failure/);
    expect((await editableDiagram(f.db, id, f.actor)).head).toBe(0);
    expect(await getRevision(f.db, id, 1)).toBeNull();
    f.sqlite.exec('DROP TRIGGER fail_index');
    await saveRevision(f.db, f.storage, target, payload);
    f.bucket.objects.delete(objectKey(id, payload.source_blob));
    expect((await f.post(root + '/' + id + '/revisions', { ...payload, base_rev: 1 })).status).toBe(503);
    expect((await editableDiagram(f.db, id, f.actor)).head).toBe(1);
  });

  test('team roles, scoped anchors and independent copies are evaluated on the server', async () => {
    const f = await fixture();
    const team = await (await f.post('/api/diagram-spaces', { name: '設計' })).json<{ space: { id: string } }>();
    const space_id = team.space.id;
    const member = `/api/diagram-spaces/${space_id}/members/${f.other}`;
    const { id } = await f.create({ space_id, title: '設計図' });
    const path = root + '/' + id;
    const { payload } = await f.stage(id);
    await f.call('PUT', member, { role: 'editor' });
    expect((await f.post(path + '/revisions', payload, f.other)).status).toBe(422);
    expect((await f.post(path + '/revisions', payload)).status).toBe(201);
    const anchor = { rev: 1, target: { kind: 'element', pageId: 'p_1', elementId: 'e_1' } };
    const createAnchor = async () => (await f.post(path + '/anchors', anchor)).json<{ anchor_id: string }>();
    const first = await createAnchor();
    expect(first.anchor_id).toMatch(/^a_/);
    expect(await createAnchor()).toEqual(first);
    expect((await f.post(path + '/anchors', { rev: 1, target: { kind: 'region', pageId: 'p_1', bounds: [0, 0, 999, 9] } })).status).toBe(
      422
    );
    expect((await f.post(path + '/anchors', { ...anchor, rev: 9 })).status).toBe(404);
    const copy = { rev: 1, destination_space_id: 'personal', title: '複製' };
    const duplicate = await (await f.post(path + '/copy', copy)).json<CreateResult>();
    expect(duplicate.diagram.id).not.toBe(id);
    expect((await f.get(root + '/' + duplicate.diagram.id, f.other)).status).toBe(404);
    expect(f.sqlite.prepare('SELECT id FROM diagram_anchors WHERE diagram_id=?').all(duplicate.diagram.id)).toEqual([{ id: 'whole' }]);
    expect((await f.call('PATCH', path, { archived: true }, f.other)).status).toBe(403);
    expect((await f.call('PUT', member, { role: 'commenter' })).status).toBe(200);
    const viewer = await (await f.get(path, f.other)).json<Details>();
    expect(viewer.capabilities.can_comment).toBe(true);
    expect(viewer.capabilities.can_edit).toBe(false);
    expect(viewer.revision.source_url).toBeUndefined();
    expect((await f.get(viewer.pages[0].preview_url, f.other)).status).toBe(200);
    expect((await f.get(blobUrl(id, 1, payload.source_blob), f.other)).status).toBe(403);
    expect((await f.post(path + '/copy', copy, f.other)).status).toBe(403);
    expect((await f.call('DELETE', member)).status).toBe(204);
    expect((await f.get(viewer.pages[0].preview_url, f.other)).status).toBe(404);
    expect((await f.get(path, f.other)).status).toBe(404);
  });

  test('a large copy resumes in a private namespace, publishes once and never collects committed data', async () => {
    const f = await fixture();
    const { id } = await f.create();
    expect((await f.post(root + '/' + id + '/revisions', (await f.stage(id)).payload)).status).toBe(201);
    const member = f.sqlite.prepare('INSERT INTO diagram_revision_blobs(diagram_id,rev,blob_id) VALUES(?,1,?)');
    for (let i = 0; i < 260; i++) {
      const bytes = encode('asset ' + i);
      const blob = 'b_a_' + (await sha256(bytes));
      await f.bucket.put(objectKey(id, blob), bytes);
      member.run(id, blob);
    }
    const key = crypto.randomUUID();
    const copy = (title = '複製') => f.post(root + '/' + id + '/copy', { title, rev: 1, destination_space_id: 'personal' }, f.actor, key);
    const first = await copy();
    assert.equal(first.status, 202);
    assert.deepEqual(await first.json(), { pending: true, copied: 128, total: 263 });
    const target = String(f.sqlite.prepare('SELECT target_id FROM diagram_copy_jobs').get()?.target_id);
    assert.ok(target.startsWith('d_'));
    assert.equal((await f.get(root + '/' + target)).status, 404);
    assert.equal((await copy('別の操作')).status, 409);
    const second = await copy();
    assert.equal(second.status, 202);
    assert.deepEqual(await second.json(), { pending: true, copied: 256, total: 263 });
    assert.equal((await f.get(root + '/' + target)).status, 404);
    const done = await copy();
    assert.equal(done.status, 201);
    assert.equal((await done.json<CreateResult>()).diagram.id, target);
    assert.equal((await (await copy()).json<CreateResult>()).diagram.id, target);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM diagram_revision_blobs WHERE diagram_id=?').get(target)?.n, 263);
    assert.equal(f.sqlite.prepare('SELECT 1 FROM diagram_copy_jobs').get(), undefined);
    await collectAbandonedCopies(f.env);
    assert.equal((await f.get(root + '/' + target)).status, 200);
  });

  test('abandoned partial copies are reclaimed without deleting the source or a still usable retry', async () => {
    const f = await fixture();
    const { id } = await f.create();
    expect((await f.post(root + '/' + id + '/revisions', (await f.stage(id)).payload)).status).toBe(201);
    const original = [...f.bucket.objects.keys()].sort();
    const route = root + '/' + id + '/copy';
    const key = crypto.randomUUID();
    const copy = () => f.post(route, { title: '中断', rev: 1, destination_space_id: 'personal' }, f.actor, key);
    const put = f.bucket.put.bind(f.bucket);
    let calls = 0;
    f.bucket.put = async (name, data) => {
      if (++calls === 2) throw new Error('outage');
      return put(name, data);
    };
    assert.equal((await copy()).status, 503);
    const target = String(f.sqlite.prepare('SELECT target_id FROM diagram_copy_jobs').get()?.target_id);
    assert.equal(f.bucket.objects.size, original.length + 1);
    Object.assign(f.bucket, {
      list: async ({ prefix }: { prefix: string }) => ({
        objects: [...f.bucket.objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
        truncated: false,
      }),
    });
    await collectAbandonedCopies(f.env);
    assert.equal(f.bucket.objects.size, original.length + 1);
    calls = 0;
    assert.equal((await copy()).status, 503);
    assert.equal(f.sqlite.prepare('SELECT target_id FROM diagram_copy_jobs').get()?.target_id, target);
    f.sqlite.exec("UPDATE diagram_copy_jobs SET touched_at=datetime('now','-2 days')");
    await collectAbandonedCopies(f.env);
    assert.deepEqual([...f.bucket.objects.keys()].sort(), original);
    assert.equal(f.sqlite.prepare('SELECT 1 FROM diagram_copy_jobs').get(), undefined);
    assert.equal((await f.get(root + '/' + id)).status, 200);
  });

  test('searches by title or key inside the diagram project and checks the scope again on link', async () => {
    const f = await fixture();
    const { id } = await f.create({ title: '検索', project_id: f.project });
    const path = root + '/' + id;
    expect((await f.post(path + '/revisions', (await f.stage(id)).payload)).status).toBe(201);
    const url = path + '/links';
    f.sqlite.exec("UPDATE issues SET summary='草案 85%_完成' WHERE issue_key IN ('TASK-1','WEB-1')");
    f.sqlite.prepare("INSERT INTO issues(project_id,key_id,issue_key,summary) VALUES (?,100,'TASK-100','追加課題')").run(f.project);
    const first = await f.get(url);
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toContain('no-store');
    type Page = { items: { id: number; issue_key: string; summary: string }[]; next_offset: number | null };
    const page = await first.json<Page>();
    expect(page.items.length).toBe(8);
    expect(page.next_offset).toBe(8);
    const rest = await (await f.get(url + '?offset=8')).json<Page>();
    expect(rest.items.length).toBeGreaterThan(0);
    expect(page.items.some((a) => rest.items.some((b) => b.id === a.id))).toBe(false);
    const search = async (q: string) => (await (await f.get(url + '?q=' + encodeURIComponent(q))).json<Page>()).items;
    expect((await search('task-1'))[0].issue_key).toBe('TASK-1');
    expect((await search('85%_完')).map((i) => i.issue_key)).toEqual(['TASK-1']);
    expect(await search('WEB-1')).toEqual([]);
    expect((await f.get(url + '?offset=-1')).status).toBe(422);
    expect((await f.get(url + '?q=' + 'x'.repeat(201))).status).toBe(422);
    const web = Number(f.sqlite.prepare("SELECT id FROM issues WHERE issue_key='WEB-1'").get()?.id);
    expect((await f.post(url, { anchor_id: 'whole', issue_id: web, role: 'work' })).status).toBe(404);
    f.sqlite.prepare("UPDATE project_members SET role='guest' WHERE project_id=? AND user_id=?").run(f.project, f.actor);
    expect((await f.get(url)).status).toBe(403);
    expect((await f.post(url, { anchor_id: 'whole', issue_id: page.items[0].id, role: 'work' })).status).toBe(404);
  });

  test('linking a personal diagram keeps it private, including on the issue, and requires ongoing project access', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const path = root + '/' + id;
    expect((await f.post(path + '/revisions', (await f.stage(id)).payload)).status).toBe(201);
    const url = path + '/links';
    expect((await f.get(url, f.admin)).status).toBe(404);
    const found = await (await f.get(url + '?q=web-1')).json<{ items: { id: number; issue_key: string }[] }>();
    expect(found.items[0].issue_key).toBe('WEB-1');
    const input = { anchor_id: 'whole', issue_id: found.items[0].id, role: 'work' };
    const initial = await f.post(url, input);
    expect(initial.status).toBe(201);
    const { link } = await initial.json<{ link: { id: string; created: boolean } }>();
    expect(await (await f.post(url, input)).json()).toEqual({ link: { id: link.id, created: false } });
    const reverse = async (user: number) =>
      (await (await f.get('/api/issues/WEB-1/diagrams', user)).json<{ explicit: { diagram_id: string }[] }>()).explicit;
    expect((await reverse(f.actor)).map((r) => r.diagram_id)).toEqual([id]);
    expect(await reverse(f.admin)).toEqual([]);
    const archive = f.sqlite.prepare("UPDATE projects SET archived=? WHERE project_key='WEB'");
    archive.run(1);
    expect((await reverse(f.actor)).map((r) => r.diagram_id)).toEqual([id]);
    expect(await reverse(f.admin)).toEqual([]);
    expect((await f.post(url, input)).status).toBe(404);
    expect(await (await f.get(url + '?q=WEB-1')).json()).toMatchObject({ items: [] });
    archive.run(0);
    const links = async () =>
      (await f.get(path + '/issues')).json<{ items: { issue_key: string; anchor_id: string }[]; counts: { total: number } }>();
    expect((await links()).counts.total).toBe(1);
    const { anchor_id } = await (
      await f.post(path + '/anchors', { rev: 1, target: { kind: 'page', pageId: 'p_1' } })
    ).json<{ anchor_id: string }>();
    const dest = url + '/' + link.id;
    expect((await f.call('PATCH', dest, { from_anchor_id: 'whole', anchor_id, rev: 1, epoch: 1 })).status).toBe(200);
    expect((await links()).items[0]).toMatchObject({ issue_key: 'WEB-1', anchor_id });
    const membership = f.sqlite.prepare(
      "UPDATE project_members SET role=? WHERE user_id=? AND project_id=(SELECT id FROM projects WHERE project_key='WEB')"
    );
    membership.run('guest', f.actor);
    expect(await reverse(f.actor)).toEqual([]);
    expect((await links()).counts.total).toBe(0);
    expect(await (await f.get(url + '?q=web-1')).json()).toMatchObject({ items: [] });
    expect((await f.post(url, input)).status).toBe(404);
    expect((await f.call('PATCH', dest, { from_anchor_id: anchor_id, anchor_id: 'whole', rev: 1, epoch: 1 })).status).toBe(404);
    await f.call('DELETE', dest);
    membership.run('member', f.actor);
    expect((await links()).counts.total).toBe(1);
    expect((await f.call('DELETE', dest)).status).toBe(204);
    expect((await links()).items).toEqual([]);
  });

  test('review pages keep the first post of each visible thread and page only their replies, including timestamp ties', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const path = root + '/' + id;
    expect((await f.post(path + '/revisions', (await f.stage(id)).payload)).status).toBe(201);
    f.sqlite
      .prepare(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<101)
      INSERT INTO diagram_threads(id,diagram_id,anchor_id,rev) SELECT printf('t_%03d',i),?,'whole',1 FROM n`
      )
      .run(id);
    f.sqlite.exec(`INSERT INTO diagram_messages(id,thread_id,body) SELECT 'm_'||id,id,'original '||id FROM diagram_threads;
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
      INSERT INTO diagram_messages(id,thread_id,body,created_at) SELECT printf('reply_%03d',i),'t_002','reply '||i,'2030-01-01' FROM n;
      INSERT INTO diagram_messages(id,thread_id,body,created_at) VALUES ('later','t_101','not in view','2030-02-01');`);
    type Bundle = { items: { id: string }[]; messages: { id: string; thread_id: string }[]; next_before_message?: string };
    const threads = path + '/threads?anchor_id=whole&unresolved=1';
    const first = await (await f.get(threads)).json<Bundle>();
    assert.equal(first.items.length, 100);
    assert.equal(first.messages.length, 500);
    assert.deepEqual(
      first.messages
        .slice(0, 100)
        .map((m) => m.id)
        .sort(),
      first.items.map((t) => 'm_' + t.id).sort()
    );
    assert.equal(first.next_before_message, 'reply_102');
    const older = await (await f.get(threads + '&before_message=' + first.next_before_message)).json<Bundle>();
    assert.equal(older.next_before_message, undefined);
    const all = [...first.messages, ...older.messages];
    assert.ok(all.every((m) => m.thread_id !== 't_101'));
    assert.equal(new Set(all.map((m) => m.id)).size, 601);
    assert.equal(older.messages.at(-1)?.id, 'reply_001');
    const thread = path + '/threads/t_002';
    expect((await f.post(thread + '/messages', { body: 'new reply' })).status).toBe(201);
    expect((await f.call('PATCH', thread, { resolved: true })).status).toBe(200);
    expect((await f.post(thread + '/messages', { body: 'closed' })).status).toBe(409);
    const open = await (await f.get(threads)).json<Bundle>();
    assert.ok(open.items.some((item) => item.id === 't_101'));
    assert.ok(!open.messages.some((item) => item.thread_id === 't_002'));
  });

  test('a team link is only visible to team members who also have project access', async () => {
    const f = await fixture();
    const { space } = await (await f.post('/api/diagram-spaces', { name: '設計' })).json<{ space: { id: string } }>();
    const member = `/api/diagram-spaces/${space.id}/members/${f.other}`;
    await f.call('PUT', member, { role: 'editor' });
    const { id } = await f.create({ space_id: space.id, title: '図' });
    const path = root + '/' + id;
    await f.post(path + '/revisions', (await f.stage(id)).payload);
    const issue_id = Number(f.sqlite.prepare("SELECT id FROM issues WHERE issue_key='WEB-1'").get()?.id);
    const input = { anchor_id: 'whole', issue_id, role: 'work' };
    expect((await f.post(path + '/links', input)).status).toBe(201);
    expect(await (await f.get(path + '/links?q=WEB-1', f.other)).json()).toMatchObject({ items: [] });
    expect((await f.post(path + '/links', input, f.other)).status).toBe(404);
    expect(await (await f.get(path + '/issues', f.other)).json()).toMatchObject({ items: [], counts: { total: 0 } });
    await f.call('PUT', member, { role: 'viewer' });
    expect((await f.get(path + '/links?q=TASK-1', f.other)).status).toBe(403);
  });

  test('moves only the selected explicit link off a deleted shape, with current permission and optimistic guards', async () => {
    const f = await fixture();
    const { id } = await f.create({ title: '受付', project_id: f.project });
    const path = root + '/' + id;
    const issue_id = Number(f.sqlite.prepare('SELECT id FROM issues WHERE project_id=? LIMIT 1').get(f.project)?.id);
    async function position(rev: number, elementId: string) {
      const saved = await f.post(path + '/anchors', { rev, target: { kind: 'element', pageId: 'p_1', elementId } });
      expect(saved.status).toBe(201);
      return (await saved.json<{ anchor_id: string }>()).anchor_id;
    }
    async function link(anchor_id: string, role: string) {
      const saved = await f.post(path + '/links', { anchor_id, issue_id, role });
      expect(saved.status).toBe(201);
      return (await saved.json<{ link: { id: string } }>()).link.id;
    }
    expect((await f.post(path + '/revisions', (await f.stage(id)).payload)).status).toBe(201);
    const old = await position(1, 'e_1');
    const moving = await link(old, 'work');
    const sibling = await link(old, 'review');
    expect((await f.post(path + '/threads', { rev: 1, anchor_id: old, body: '保存時の指摘' })).status).toBe(201);
    const next = structuredClone(scene);
    next.pages[0].elements[0].id = 'e_2';
    const { payload } = await f.stage(id, next);
    expect((await f.post(path + '/revisions', { ...payload, base_rev: 1 })).status).toBe(201);
    expect((await f.post(path + '/links', { anchor_id: old, issue_id, role: 'bug' })).status).toBe(422);
    const fresh = await position(2, 'e_2');
    const page = await f.post(path + '/anchors', { rev: 2, target: { kind: 'page', pageId: 'p_1' } });
    const third = (await page.json<{ anchor_id: string }>()).anchor_id;
    const foreign = await f.create({ title: '別の図', project_id: f.project });
    const other = await link(fresh, 'review');
    const url = path + '/links/' + moving;
    const input = { from_anchor_id: old, anchor_id: fresh, rev: 2, epoch: 1 };
    expect((await f.call('PATCH', root + '/' + foreign.id + '/links/' + moving, input)).status).toBe(404);
    const patch = (body: object, key?: string) => f.call('PATCH', url, body, f.actor, key);
    const anchorOf = (link: string) => f.sqlite.prepare('SELECT anchor_id FROM diagram_issue_links WHERE id=?').get(link)?.anchor_id;
    const historical = () =>
      ['diagram_mentions', 'diagram_messages', 'diagram_threads', 'diagram_anchors'].map((table) =>
        f.sqlite.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()
      );
    const before = historical();
    expect((await patch(input, '')).status).toBe(422);
    expect((await patch({ ...input, issue_id })).status).toBe(422);
    expect((await patch({ ...input, rev: 1 })).status).toBe(409);
    expect((await patch({ ...input, epoch: 2 })).status).toBe(409);
    expect((await patch({ ...input, anchor_id: 'a_unknown' })).status).toBe(404);
    expect((await f.call('PATCH', path + '/links/' + sibling, input)).status).toBe(409);
    expect([moving, sibling, other].map(anchorOf)).toEqual([old, old, fresh]);
    const key = crypto.randomUUID();
    const replies = await Promise.all([patch(input, key), patch(input, key)]);
    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ link: { id: moving, anchor_id: fresh } });
    }
    expect((await patch({ ...input, anchor_id: 'whole' }, key)).status).toBe(409);
    expect((await patch({ ...input, anchor_id: 'whole' })).status).toBe(409);
    expect((await patch({ ...input, from_anchor_id: fresh, anchor_id: old })).status).toBe(422);
    expect([moving, sibling, other].map(anchorOf)).toEqual([fresh, old, fresh]);
    expect(historical()).toEqual(before);
    const hit = await f.post(root + '/resolve', {
      items: [
        { id, anchor_id: old },
        { id, anchor_id: old, rev: 1 },
        { id, anchor_id: fresh },
      ],
    });
    expect((await hit.json<{ items: { state: string }[] }>()).items.map((row) => row.state)).toEqual(['detached', 'ok', 'ok']);
    const read = f.bucket.get.bind(f.bucket);
    f.bucket.get = (...args) => {
      f.sqlite.prepare("UPDATE project_members SET role='guest' WHERE project_id=? AND user_id=?").run(f.project, f.actor);
      return read(...args);
    };
    // Access was revoked after validation started, before the guarded UPDATE.
    expect((await patch({ ...input, from_anchor_id: fresh, anchor_id: third })).status).toBe(409);
    expect((await patch(input, key)).status).toBe(403);
    f.sqlite.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(f.project, f.actor);
    expect((await patch(input, key)).status).toBe(404);
    expect(anchorOf(moving)).toBe(fresh);
  });

  test('project visibility and archive checks apply to lists, downloads and immutable copies', async () => {
    const f = await fixture();
    const { id } = await f.create({ title: '登録フロー', project_id: f.project }, f.admin);
    const path = root + '/' + id;
    f.sqlite.prepare("UPDATE project_members SET role='guest' WHERE project_id=? AND user_id=?").run(f.project, f.actor);
    const projectList = await (await f.get('/api/projects/TASK/diagrams')).json<{ items: { id: string }[] }>();
    expect(projectList.items.map((item) => item.id)).toEqual([id]);
    expect((await f.post(root, { project_id: f.project, title: '作成' })).status).toBe(403);
    expect((await f.call('PATCH', path, { title: '変更' })).status).toBe(403);
    f.sqlite.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(f.project, f.actor);
    expect((await f.get(path)).status).toBe(404);
    expect((await f.get('/api/projects/TASK/diagrams')).status).toBe(404);
    f.sqlite.prepare('UPDATE projects SET importing=1 WHERE id=?').run(f.project);
    expect(await diagramAccess(f.db, id, f.admin)).toBeNull();
    f.sqlite.prepare('UPDATE projects SET importing=0 WHERE id=?').run(f.project);
    const { payload } = await f.stage(id, scene, f.admin);
    expect((await f.post(path + '/revisions', payload, f.admin)).status).toBe(201);
    f.sqlite.prepare('DELETE FROM projects WHERE id=?').run(f.project);
    expect(f.sqlite.prepare('SELECT prefix FROM diagram_cleanup').get()?.prefix).toBe('diagrams/v1/' + id + '/');
    expect(await getRevision(f.db, id, 1)).toBeNull();
  });

  test('a room checkpoint is durable, cannot be overwritten via HTTP and can only publish a matching preview once', async () => {
    const f = await fixture({ DIAGRAMS_REALTIME: '1', DIAGRAM_ROOMS: {} });
    const { id } = await f.create({ title: '会議', personal: true, write_mode: 'room' });
    const path = root + '/' + id;
    const info = (await (await f.get(path)).json<CreateResult>()).diagram;
    expect(
      (await f.post(path + '/content', { base_rev: 0, epoch: info.epoch, expected_updated_at: info.updated_at, append_template: 'flow' }))
        .status
    ).toBe(422);
    const blank = await revisionScene(f.db, f.storage, id, 0);
    expect(blank).toEqual(await revisionScene(f.db, f.storage, id, 0));
    const { payload, manifest } = await f.stage(id);
    expect((await f.post(path + '/revisions', payload)).status).toBe(409);
    const checkpoint = {
      diagramId: id,
      actor: f.actor,
      epoch: 1,
      baseRev: 0,
      throughSeq: 5,
      requestId: crypto.randomUUID(),
      scene,
      purpose: 'manual' as const,
    };
    const published = await commitRoomCheckpoint(f.db, f.storage, checkpoint);
    expect(published.rev).toBe(1);
    expect(await revisionScene(f.db, f.storage, id, 1)).toEqual(scene);
    const r = await getRevision(f.db, id, 1);
    expect(r?.preview_pending).toBe(1);
    const before = await readManifest(f.storage, r!);
    expect(before.pages[0].previewId).toBeNull();
    const thumbnail = await f.upload(id, 'preview', previewPng(1, 1));
    manifest.pages[0].thumbnailId = thumbnail;
    const body = {
      rev: 1,
      through_seq: 5,
      manifest_blob: await f.upload(id, 'manifest', encode(manifest)),
      source_sha256: published.sha256,
    };
    expect((await f.get(blobUrl(id, 1, thumbnail))).status).toBe(404);
    expect((await f.post(path + '/preview', { ...body, through_seq: 4 })).status).toBe(409);
    expect((await f.post(path + '/preview', { ...body, source_sha256: undefined })).status).toBe(422);
    manifest.pages[0].worldBounds[0] += 1;
    const altered = await f.upload(id, 'manifest', encode(manifest));
    expect((await f.post(path + '/preview', { ...body, manifest_blob: altered })).status).toBe(422);
    expect((await f.post(path + '/preview', body)).status).toBe(200);
    expect((await f.get(blobUrl(id, 1, thumbnail))).status).toBe(200);
    expect((await f.post(path + '/preview', body)).status).toBe(409);
    expect((await getRevision(f.db, id, 1))?.preview_pending).toBe(0);
    const access = await editableDiagram(f.db, id, f.actor);
    const restored = await restoreRevision(f.db, f.storage, access, f.actor, crypto.randomUUID(), 1, 1, async (run) => {
      const drained = await commitRoomCheckpoint(f.db, f.storage, {
        ...checkpoint,
        baseRev: 1,
        throughSeq: 6,
        requestId: crypto.randomUUID(),
      });
      return run({ rev: drained.rev, throughSeq: 6 });
    });
    expect(restored.rev).toBe(3);
    expect((await roomAccess(f.db, id, f.actor))?.epoch).toBe(2);
    expect((await getRevision(f.db, id, 2))?.room_seq).toBe(6);
    f.sqlite.prepare("UPDATE users SET status='suspended' WHERE id=?").run(f.actor);
    expect(await roomAccess(f.db, id, f.actor)).toBeNull();
    expect(await commitRoomCheckpoint(f.db, f.storage, checkpoint)).toEqual(published);
    await assert.rejects(commitRoomCheckpoint(f.db, f.storage, { ...checkpoint, requestId: crypto.randomUUID() }));
  });

  test('requires decodable preview and thumbnail scanlines, including in a bundle', async () => {
    const f = await fixture();
    const valid = 'b_p_' + (await sha256(png));
    const badCrc = previewPng(1, 1);
    badCrc[29] ^= 1;
    for (const bytes of [
      badCrc,
      previewPng(1, 1, 6, Buffer.from([1])),
      previewPng(1, 1, 6, deflateSync(Buffer.from([5, 0, 0, 0]))),
      previewPng(1, 1, 6, deflateSync(Buffer.alloc(5))),
      previewPng(1, 1, 6, deflateSync(Buffer.alloc(3))),
    ]) {
      const bad = 'b_p_' + (await sha256(bytes));
      const files = new Map([
        [bad, bytes],
        [valid, png],
      ]);
      for (const ids of [{ previewId: bad }, { previewId: valid, thumbnailId: bad }]) {
        const page = { ...manifestFor(scene, valid).pages[0], ...ids };
        await assert.rejects(checkPreviews(f.storage, 'd_input', [page], false, files), { status: 422 });
      }
    }
  });

  test('rejects an invalid draw.io page or envelope before storing a source', async () => {
    const f = await fixture();
    const { id } = await f.create({ personal: true, title: '検証', format: 'drawio' });
    for (const xml of [
      '<mxfile></mxfile>',
      '<mxfile><diagram>encoded</diagram></mxfile>',
      '<mxGraphModel><root/></orphan></mxGraphModel>',
      '<mxGraphModel><not-root/></mxGraphModel>',
    ]) {
      expect((await f.post(`${root}/${id}/blobs?purpose=source&sha256=${await sha256(xml)}`, encode(xml))).status).toBe(422);
    }
    expect(f.bucket.objects.size).toBe(0);
  });

  test('rejects a room operation if just the derived display data would exceed the object limit', () => {
    const pages = Array.from({ length: 100 }, (_, i) => ({ id: 'p_' + i, name: 'x'.repeat(167700), elements: [] }));
    const large: Scene = { schema: 1, pages };
    expect(encode(large).length).toBeLessThan(16 * 1024 * 1024);
    assert.throws(() => checkRoomManifestSize(large), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    pages.pop();
    checkRoomManifestSize(large);
  });

  test('non-scene originals round-trip byte for byte without a renderer or a room', async () => {
    const f = await fixture();
    for (const [format, source] of [
      ['drawio', '<mxfile><diagram name="図"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram></mxfile>'],
      [
        'drawio',
        '<mxfile><diagram>' +
          deflateRawSync(encodeURIComponent('<mxGraphModel><root/></mxGraphModel>')).toString('base64') +
          '</diagram></mxfile>',
      ],
      ['mermaid', 'graph TD\nA-->B'],
    ]) {
      const { id } = await f.create({ personal: true, title: '取り込み', format });
      const bytes = encode(source);
      const source_blob = await f.upload(id, 'source', bytes);
      const manifest_blob = await f.upload(id, 'manifest', encode({ schema: 1, pages: [] }));
      const path = root + '/' + id;
      expect((await f.post(path + '/revisions', { source_blob, manifest_blob, purpose: 'import', epoch: 1, base_rev: 0 })).status).toBe(
        201
      );
      const detail = await (await f.get(path)).json<Details>();
      expect(detail.pages).toEqual([]);
      expect(new Uint8Array(await (await f.get(detail.revision.source_url)).arrayBuffer())).toEqual(new Uint8Array(bytes));
    }
  });
  test('only a confirmed admin deletion takes over suspended owners without sharing their personal drawings with existing teams', async () => {
    const f = await fixture();
    const original = await f.create();
    const personal = await f.create({ personal: true, title: '管理者の個人図' }, f.admin);
    const { space } = await (await f.post('/api/diagram-spaces', { name: '設計' })).json<{ space: { id: string } }>();
    const team = await f.create({ space_id: space.id, title: '共有図' });
    expect((await f.call('PUT', '/api/diagram-spaces/' + space.id + '/members/' + f.other, { role: 'viewer' })).status).toBe(200);
    f.sqlite.prepare("UPDATE users SET status='suspended' WHERE id=?").run(f.actor);
    const path = '/api/org/users/' + f.actor;
    const take = path + '?transfer_diagrams_to=' + f.admin;
    expect((await f.call('DELETE', path, undefined, f.admin)).status).toBe(409);
    expect((await f.call('DELETE', path + '?transfer_diagrams_to=' + f.other, undefined, f.admin)).status).toBe(409);
    expect((await f.call('DELETE', take, undefined, f.other)).status).toBe(403);
    expect(await diagramAccess(f.db, original.id, f.admin)).toBeNull();
    expect((await f.call('DELETE', take, undefined, f.admin)).status).toBe(200);
    expect(f.sqlite.prepare('SELECT id FROM users WHERE id=?').get(f.actor)).toBeUndefined();
    expect((await diagramAccess(f.db, original.id, f.admin))?.kind).toBe('team');
    expect((await diagramAccess(f.db, personal.id, f.admin))?.kind).toBe('personal');
    expect(await diagramAccess(f.db, original.id, f.other)).toBeNull();
    expect((await diagramAccess(f.db, team.id, f.admin))?.canManage).toBe(true);
    expect((await diagramAccess(f.db, team.id, f.other))?.canEdit).toBe(false);
  });

  test('owner transfer protects the old account from partial deletion and removes implicit access', async () => {
    const f = await fixture();
    const original = await f.create();
    const target = await f.create({ personal: true, title: '他の個人図' }, f.other);
    const userPath = '/api/org/users/' + f.actor;
    expect((await f.call('DELETE', userPath, undefined, f.admin)).status).toBe(409);
    expect(await ownsDiagramSpace(f.db, f.actor)).toBe(true);
    const path = '/api/diagram-spaces/' + original.space_id;
    const transfer = { owner_id: f.other, kind: 'team', confirm_transfer: true, name: '引継ぎ' };
    expect((await f.call('PATCH', path, { owner_id: f.other })).status).toBe(422);
    expect((await f.call('PATCH', path, transfer, f.other)).status).toBe(404);
    const key = crypto.randomUUID();
    expect((await f.call('PATCH', path, transfer, f.actor, key)).status).toBe(200);
    expect((await f.call('PATCH', path, transfer, f.actor, key)).status).toBe(200);
    expect(await ownsDiagramSpace(f.db, f.actor)).toBe(false);
    expect(await diagramAccess(f.db, original.id, f.actor)).toBeNull();
    expect((await diagramAccess(f.db, original.id, f.other))?.kind).toBe('team');
    expect((await diagramAccess(f.db, target.id, f.other))?.kind).toBe('personal');
    expect((await f.call('PATCH', path, { owner_id: f.actor }, f.other)).status).toBe(409);
    expect((await f.call('PUT', path + '/members/' + f.actor, { role: 'editor' }, f.other)).status).toBe(200);
    expect((await f.call('PATCH', path, { owner_id: f.actor }, f.other)).status).toBe(200);
    expect((await diagramAccess(f.db, original.id, f.actor))?.canManage).toBe(true);
    expect(await diagramAccess(f.db, original.id, f.other)).toBeNull();
  });

  test('list cursor, title precondition and reversible archive preserve the correct visible items', async () => {
    const f = await fixture();
    const [a, b] = await Promise.all([f.create({ personal: true, title: '手続き甲' }), f.create({ personal: true, title: '手続き乙' })]);
    await f.create({ project_id: f.project, title: 'プロジェクト' }, f.admin);
    const query = root + '?limit=1&space_id=personal&q=手続き&format=scene';
    type Page = { items: { id: string }[]; next_cursor: string | null };
    const mine = await (await f.get(root + '?owner_id=me')).json<Page>();
    expect(new Set(mine.items.map((d) => d.id))).toEqual(new Set([a.id, b.id]));
    expect((await (await f.get(root + '?owner_id=' + f.admin)).json<Page>()).items).toHaveLength(1);
    expect((await f.get(root + '?owner_id=invalid')).status).toBe(422);
    const first = await (await f.get(query)).json<Page>();
    const second = await (await f.get(query + '&cursor=' + encodeURIComponent(first.next_cursor!))).json<Page>();
    expect(new Set([first.items[0].id, second.items[0].id])).toEqual(new Set([a.id, b.id]));
    expect(second.next_cursor).toBeNull();
    const path = root + '/' + a.id;
    const patch = (body: object) => f.call('PATCH', path, body);
    expect((await patch({ title: '整理済み', updated_at: a.updated_at })).status).toBe(200);
    expect((await patch({ title: '古い変更', updated_at: a.updated_at })).status).toBe(409);
    expect((await patch({ archived: true })).status).toBe(200);
    expect((await f.get(path)).status).toBe(404);
    const archived = await f.get(path + '?archived=1');
    expect(archived.status).toBe(200);
    expect((await archived.json<{ capabilities: { can_edit: boolean } }>()).capabilities.can_edit).toBe(false);
    expect((await f.get(path + '?archived=1', f.other)).status).toBe(404);
    expect((await (await f.get(root + '?archived=1')).json<Page>()).items.map((item) => item.id)).toEqual([a.id]);
    expect((await patch({ archived: false })).status).toBe(200);
    expect((await f.get(path)).status).toBe(200);
  });

  test('uploads enforce actual image bytes while accepting a scene above the ordinary JSON route limit', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const big = structuredClone(scene);
    big.pages[0].elements = [{ id: 'e_big', kind: 'text', box: [0, 0, 100, 100], text: 'x'.repeat(2 * 1024 * 1024) }];
    expect(await f.upload(id, 'source', encode(big))).toMatch(/^b_s_/);
    const tooLarge = new Uint8Array(10 * 1024 * 1024 + 1);
    const path = root + '/' + id + '/blobs?purpose=asset&sha256=' + (await sha256(tooLarge));
    expect((await f.post(path, tooLarge)).status).toBe(413);
  });
});

describe('migration and read-only retention', () => {
  test('upgrading a populated pre-diagrams database keeps existing rows and adds the ownership and cleanup constraints', async () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec('PRAGMA foreign_keys=ON');
      const dir = path.join(import.meta.dirname, '../../db/migrations');
      const file = '0031_diagrams.sql';
      for (const entry of fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.sql') && name < file)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        sqlite.exec(fs.readFileSync(path.join(dir, entry), 'utf8'));
      }
      const db = sqliteAsD1(sqlite);
      await seedDemoDataIfEmpty({ DB: db });
      const counts = () => sqlite.prepare('SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM issues) AS issues').get();
      const before = counts();
      expect(Number(before?.issues)).toBeGreaterThan(0);
      for (const migration of fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.sql') && name >= file)
        .sort()) {
        for (const statement of fs.readFileSync(path.join(dir, migration), 'utf8').split('--> statement-breakpoint'))
          sqlite.exec(statement);
      }
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM diagram_public_crops').get()?.n).toBe(0);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM diagram_votes').get()?.n).toBe(0);
      expect(counts()).toEqual(before);
      expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM diagram_spaces').get()?.n).toBe(0);
      expect(() => sqlite.prepare("INSERT INTO diagram_anchors VALUES ('d_1','whole','{}',99)").run()).toThrow();
    } finally {
      sqlite.close();
    }
  });

  test('retention reports only old unreferenced candidates and leaves both stores intact', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const { payload } = await f.stage(id);
    for (let base_rev = 0; base_rev < 5; base_rev++) {
      expect((await f.post(root + '/' + id + '/revisions', { ...payload, base_rev, purpose: 'auto' })).status).toBe(201);
    }
    f.sqlite.exec(`UPDATE diagram_revisions SET created_at=datetime('now','-60 days') WHERE rev IN (1,4,5);
     UPDATE diagram_revisions SET created_at=date('now','-4 days') || ' 12:00:00' WHERE rev IN (2,3);`);
    f.sqlite
      .prepare(
        "INSERT INTO diagram_mentions(source_type,source_id,occurrence,body_hash,diagram_id,anchor_id,pinned_rev,embedded) VALUES ('issue',1,0,'body',?,'whole',4,1)"
      )
      .run(id);
    expect(await revisionCandidates(f.db, id)).toEqual([2]);
    const uploaded = new Date('2000-01-01T00:00:00Z');
    const published = objectKey(id, payload.source_blob);
    const staged = objectKey(id, await f.upload(id, 'source', encode({ schema: 1, pages: [scene.pages[1]] })));
    const orphan = objectKey(id, 'b_s_' + '0'.repeat(64));
    const fresh = objectKey(id, 'b_s_' + '1'.repeat(64));
    await f.bucket.put(orphan, encode('unreferenced'));
    f.sqlite.exec("UPDATE diagram_blob_uploads SET created_at='2000-01-01 00:00:00'");
    const before = f.bucket.objects.size;
    expect(
      await orphanCandidates(f.db, [
        { key: published, uploaded },
        { key: staged, uploaded },
        { key: orphan, uploaded },
        { key: fresh, uploaded: new Date() },
      ])
    ).toEqual([orphan]);
    expect(f.bucket.objects.size).toBe(before);
    expect(f.bucket.objects.has(orphan)).toBe(true);
    expect((await getRevision(f.db, id, 2))?.rev).toBe(2);
  });

  test('an access change between validation and the conditional D1 batch cannot publish a revision', async () => {
    const f = await fixture();
    const { id } = await f.create();
    const { payload } = await f.stage(id);
    const target = await saveTarget(f.db, id, f.actor, crypto.randomUUID());
    let suspended = false;
    const db = new Proxy(f.db, {
      get(target, prop) {
        if (prop !== 'batch') return Reflect.get(target, prop);
        return (statements: D1PreparedStatement[]) => {
          suspended = f.sqlite.prepare("UPDATE users SET status='suspended' WHERE id=?").run(f.actor).changes === 1;
          return target.batch(statements);
        };
      },
    });
    await assert.rejects(saveRevision(db, f.storage, target, payload));
    expect(suspended).toBe(true);
    expect(f.sqlite.prepare('SELECT head FROM diagrams WHERE id=?').get(id)?.head).toBe(0);
    expect(await getRevision(f.db, id, 1)).toBeNull();
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_revision_blobs').get()?.n).toBe(0);
    expect(f.sqlite.prepare('SELECT count(*) AS n FROM diagram_anchors').get()?.n).toBe(0);
  });
});

describe('live access refresh', () => {
  test('membership, role, archive and deletion wake only relevant room diagrams after access changes', async () => {
    const notified: string[] = [];
    const rooms = {
      idFromName: (id: string) => id,
      get: (id: string) => ({
        async fetch(url: string) {
          if (url.endsWith('/recheck')) notified.push(id);
          return new Response(null, { status: 204 });
        },
      }),
    };
    const f = await fixture({ DIAGRAMS_REALTIME: '1', DIAGRAM_ROOMS: rooms });
    const team = await (await f.post('/api/diagram-spaces', { kind: 'team', name: '開発' })).json<{ space: { id: string } }>();
    const room = await f.create({ title: 'チーム', write_mode: 'room', space_id: team.space.id });
    const projectRoom = await f.create({ title: '共同', write_mode: 'room', project_id: f.project }, f.admin);
    await f.create({ title: '単独', write_mode: 'single', project_id: f.project }, f.admin);
    await f.create({ title: '別の図', write_mode: 'room', personal: true }, f.admin);
    const membership = '/api/diagram-spaces/' + team.space.id + '/members/' + f.other;
    expect((await f.call('PUT', membership, { role: 'editor' })).status).toBe(200);
    expect(notified.splice(0)).toEqual([room.id]);
    expect((await f.call('DELETE', membership)).status).toBe(204);
    expect(notified.splice(0)).toEqual([room.id]);
    const project = '/api/projects/TASK';
    expect((await f.call('DELETE', project + '/members/' + f.actor, undefined, f.admin)).status).toBe(200);
    expect(notified.splice(0)).toEqual([projectRoom.id]);
    expect(await roomAccess(f.db, projectRoom.id, f.actor)).toBeNull();
    expect((await f.call('PATCH', '/api/org/users/' + f.actor, { role: 'guest' }, f.admin)).status).toBe(200);
    expect(notified.splice(0)).toEqual([room.id]);
    expect(await roomAccess(f.db, room.id, f.actor)).toBeNull();
    expect((await f.call('PATCH', project, { archived: true }, f.admin)).status).toBe(200);
    expect(notified.splice(0)).toEqual([projectRoom.id]);
    expect((await roomAccess(f.db, projectRoom.id, f.admin))?.canEdit).toBe(false);
    expect((await f.call('DELETE', project, undefined, f.admin)).status).toBe(200);
    expect(notified.splice(0)).toEqual([projectRoom.id]);
    expect(await roomAccess(f.db, projectRoom.id, f.admin)).toBeNull();
    expect(f.sqlite.prepare('SELECT prefix FROM diagram_cleanup WHERE prefix=?').get('diagrams/v1/' + projectRoom.id + '/')).toBeTruthy();
  });
});
