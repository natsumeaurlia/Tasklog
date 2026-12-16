import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { Hono, type Handler, type MiddlewareHandler } from 'hono';
import apiMiddleware from '../../middleware/01.api.ts';
import { insidePixels, previewSize, MAX_PUBLIC_SOURCE_PIXELS } from '../../spec/diagrams/public-region.ts';
import { orphanCandidates } from '../../server/diagrams/maintenance.ts';
import { cropPng } from '../../server/diagrams/png-crop.ts';
import { blobId, objectKey, sha256, type BlobPurpose } from '../../server/diagrams/storage.ts';
import { createBackgroundContext, createMemoryBucket } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { loadApiRoutes, METHODS } from '../helpers/route-app.ts';

const routes = await loadApiRoutes();
const root = '/api/diagrams/d_fixture/public-crops';
const world: [number, number, number, number] = [-40, -30, 60, 50];
const region: [number, number, number, number] = [-20, -20, 30, 30];
const raster = { pixelWidth: 6, pixelHeight: 5, worldBounds: world };
const origin = 'https://tasklog.example';

function pngChunk(type: string, body: Buffer) {
  const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type), body, Buffer.alloc(4)]);
  bytes.writeUInt32BE(body.length, 0);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

/** Tiny valid 6x5 images. Each row uses a different standard PNG filter. */
function syntheticPage(seed: number, alpha = true) {
  const channels = alpha ? 4 : 3;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(6, 0);
  header.writeUInt32BE(5, 4);
  header[8] = 8;
  header[9] = alpha ? 6 : 2;
  const source = Array.from({ length: 5 }, (_, y) =>
    Array.from({ length: 6 }, (_, x) => {
      const rgb = [seed + x * 3 + y * 7, x * 30, y * 40];
      return alpha ? [...rgb, x === 3 && y === 2 ? 0 : 255] : rgb;
    }).flat()
  );
  const rows = source.map((row, y) => {
    const previous = source[y - 1] as number[] | undefined;
    const residuals = row.map((sample, i) => {
      const a = row[i - channels] ?? 0,
        b = previous?.[i] ?? 0,
        c = previous?.[i - channels] ?? 0;
      const estimate = a + b - c;
      const best = [a, b, c].sort((u, v) => Math.abs(estimate - u) - Math.abs(estimate - v))[0];
      return sample - [0, a, b, Math.floor((a + b) / 2), best][y];
    });
    return Buffer.from([y, ...residuals]);
  });
  const encoded = deflateSync(Buffer.concat(rows));
  const bytes = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('tEXt', Buffer.from('Title\0Private page label')),
    pngChunk('IDAT', encoded.subarray(0, 7)),
    pngChunk('IDAT', encoded.subarray(7)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return { bytes, source, channels };
}

function assertPixels(png: Buffer, seed: number, alpha: boolean, top = 1, height = 3) {
  const { source, channels } = syntheticPage(seed, alpha);
  const tags: string[] = [];
  let pixels = Buffer.alloc(0);
  for (let start = 8; start < png.length;) {
    const end = start + 8 + png.readUInt32BE(start);
    const tag = png.toString('ascii', start + 4, start + 8);
    tags.push(tag);
    assert.equal(png.readUInt32BE(end), crc32(png.subarray(start + 4, end)));
    if (tag === 'IDAT') pixels = Buffer.from(inflateSync(png.subarray(start + 8, end)));
    start = end + 4;
  }
  assert.deepEqual(tags, ['IHDR', 'IDAT', 'IEND']);
  assert.equal(png.includes('Private page label'), false);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[25]], [3, height, alpha ? 6 : 2]);
  const visible = source.slice(top, top + height).flatMap((row, y) => {
    const samples = row.slice(2 * channels, 5 * channels);
    if (alpha && y + top === 2) samples.fill(0, channels, 2 * channels);
    return [0, ...samples];
  });
  assert.deepEqual([...pixels], visible);
}

async function fixture() {
  const bucket = createMemoryBucket();
  const { env, sqlite } = await seededEnv({ STORAGE: bucket, DIAGRAMS_ENABLED: '1' });
  const admin = userIdOf(sqlite, 'admin'),
    member = userIdOf(sqlite, 'sato');
  const auth = { Cookie: sessionCookieFor(sqlite, admin) };
  const peer = { Cookie: sessionCookieFor(sqlite, member) };
  const app = new Hono();
  app.use(apiMiddleware as unknown as MiddlewareHandler);
  for (const [path, mod] of Object.entries(routes))
    for (const method of METHODS) if (mod[method]) app.on(method, path, mod[method] as Handler);
  const bg = createBackgroundContext();
  async function request(path: string, method = 'GET', headers: Record<string, string> = {}, body?: unknown) {
    const init: RequestInit = {
      method,
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    };
    const response = await app.request(origin + path, init, env, {
      waitUntil: (p: Promise<unknown>) => bg.waitUntil(p),
      passThroughOnException() {},
      props: {},
    });
    await bg.flush();
    return response;
  }
  const raw = async (path: string, method = 'GET', headers: Record<string, string> = auth, body?: unknown) => {
    const res = await request(path, method, headers, body);
    return { status: res.status, body: await res.json<Record<string, unknown>>(), headers: res.headers };
  };
  sqlite.exec(`INSERT INTO diagram_spaces(id,kind,name,project_id) SELECT 's_task','project','Task',id FROM projects WHERE project_key='TASK';
    INSERT INTO diagrams(id,space_id,title,format,head) VALUES('d_fixture','s_task','Private title','drawio',2);`);
  sqlite.prepare("UPDATE project_members SET role='member' WHERE user_id=?").run(member);
  async function store(kind: BlobPurpose, bytes: Uint8Array) {
    const blob = blobId(kind, await sha256(bytes));
    const key = objectKey('d_fixture', blob);
    await bucket.put(key, bytes);
    return { blob, key };
  }
  for (const rev of [1, 2]) {
    const src = await store('source', Buffer.from(`<mxfile>Private drawing ${rev}</mxfile>`));
    const first = await store('preview', syntheticPage(rev * 10).bytes);
    const other = await store('preview', syntheticPage(rev * 50).bytes);
    const pages = [first, other].map(({ blob }, i) => ({
      ...raster,
      pageId: `p_${i + 1}`,
      name: 'Private page',
      previewId: blob,
      elements: [],
    }));
    const manifest = await store('manifest', Buffer.from(JSON.stringify({ schema: 1, pages })));
    sqlite
      .prepare(
        `INSERT INTO diagram_revisions(diagram_id,rev,request_id,request_hash,source_key,manifest_key,sha256,purpose)
      VALUES('d_fixture',?,?,'request',?,?,?,'review')`
      )
      .run(rev, String(rev), src.key, manifest.key, src.blob.slice(4));
    for (const { blob } of [first, other, src, manifest])
      sqlite.prepare("INSERT INTO diagram_revision_blobs VALUES('d_fixture',?,?)").run(rev, blob);
  }
  const issueLink = async (key: string) => {
    const result = await raw(`/api/issues/${key}/share`, 'POST', auth, {});
    assert.ok([200, 201].includes(result.status));
    return { id: (result.body.share as { id: number }).id, token: result.body.token as string };
  };
  const link = await issueLink('TASK-1');
  const audience = async (kind: string, id: number) => {
    const choices = (await raw(root)).body.links as { kind: string; id: number; generation: string }[];
    const selected = choices.find((row) => row.kind === kind && row.id === id)!;
    return { kind, id, generation: selected.generation };
  };
  const target = await audience('issue', link.id);
  const payload = { rev: 1, page_id: 'p_1', region, share: target, confirmed: true };
  const publish = (body: unknown = payload, key: string = crypto.randomUUID(), headers = auth) =>
    raw(root, 'POST', { ...headers, 'Idempotency-Key': key }, body);
  const image = (id: unknown, token = link.token) => `/api/share/${token}/diagram-crops/${String(id)}`;
  return { auth, peer, sqlite, env, bucket, link, payload, publish, request, raw, image, issueLink, audience };
}

describe('A16: fixed-revision PNG shares', () => {
  it('decodes every standard filter, crops inward and re-encodes only visible RGB(A) channels', () => {
    for (const alpha of [true, false]) {
      const { bytes } = syntheticPage(10, alpha);
      const { png } = cropPng(bytes, raster, [-21, -30, 32, 50]);
      assertPixels(png, 10, alpha, 0, 5);
      assert.throws(() => cropPng(bytes, raster, world));
      assert.throws(() => cropPng(bytes, raster, [0, 0, 0.1, 0.1]));
      assert.throws(() => cropPng(bytes, raster, [-50, -10, 10, 10]));
      assert.throws(() => cropPng(bytes, { ...raster, pixelWidth: 7 }, region));
    }
  });

  it('publishes only a confirmed old-revision region and serves only that derivative through the issue link', async () => {
    const f = await fixture();
    const portal = () => f.raw(`/api/share/${f.link.token}`, 'GET', {});
    assert.deepEqual((await portal()).body.diagram_crops, []);
    const key = crypto.randomUUID();
    const created = await f.publish(f.payload, key);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id;
    assert.deepEqual(created.body, { id, width: 3, height: 3 });
    assert.deepEqual((await f.publish(f.payload, key)).body, created.body);
    assert.equal((await f.publish({ ...f.payload, rev: 2 }, key)).status, 409);
    const shared = (await portal()).body;
    assert.deepEqual(shared.diagram_crops, [id]);
    assert.doesNotMatch(JSON.stringify(shared), /Private page|Private drawing|d_fixture|p_1|preview_id|image_sha256|rev":/);
    const list = await f.raw(root);
    assert.equal(list.status, 200);
    assert.equal((list.body.items as unknown[]).length, 1);
    assert.equal(JSON.stringify(list.body).includes('token_hash'), false);
    const get = f.bucket.get.bind(f.bucket);
    const reads: string[] = [];
    f.bucket.get = async (name, options) => {
      reads.push(name);
      return get(name, options);
    };
    const res = await f.request(f.image(id));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'image/png');
    assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assertPixels(Buffer.from(await res.arrayBuffer()), 10, true);
    assert.equal(reads.length, 1);
    assert.match(reads[0], /^diagrams\/v1\/d_fixture\/public-crops\/[a-f0-9]{64}\.png$/);
    assert.equal((await f.request(f.image(id) + '?rev=2&page_id=p_2')).status, 404);
    const other = await f.issueLink('TASK-2');
    assert.equal((await f.request(f.image(id, other.token))).status, 404);
    assert.equal(reads.length, 1);
    const inventory = [{ key: reads[0], uploaded: new Date(0) }];
    assert.deepEqual(await orphanCandidates(f.env.DB, inventory), []);
    const revoke = () => f.request(root + '/' + id, 'DELETE', { ...f.auth, 'Idempotency-Key': crypto.randomUUID() });
    assert.equal((await revoke()).status, 204);
    assert.equal((await revoke()).status, 204);
    assert.equal((await f.request(f.image(id))).status, 404);
    assert.deepEqual((await portal()).body.diagram_crops, []);
    assert.equal((await f.publish(f.payload, key)).status, 404);
    assert.deepEqual(await orphanCandidates(f.env.DB, inventory), [reads[0]]);
    assert.ok(f.bucket.objects.has(reads[0]));
  });

  it('requires the project manager and explicit matching share, page, revision and confirmation', async () => {
    const f = await fixture();
    assert.equal((await f.request(root)).status, 401);
    assert.equal((await f.raw(root, 'GET', f.peer)).status, 403);
    assert.equal((await f.publish(f.payload, crypto.randomUUID(), f.peer)).status, 403);
    assert.equal((await f.publish({ ...f.payload, confirmed: false })).status, 422);
    assert.equal((await f.publish({ ...f.payload, page_id: 'p_absent' })).status, 422);
    assert.equal((await f.publish({ ...f.payload, rev: 3 })).status, 404);
    const wrong = await f.issueLink('WEB-1');
    assert.equal((await f.publish({ ...f.payload, share: { ...f.payload.share, id: wrong.id } })).status, 404);
    f.sqlite.exec('UPDATE diagram_revisions SET preview_pending=1 WHERE rev=1');
    assert.equal((await f.publish()).status, 422);
    assert.equal(
      [...f.bucket.objects.keys()].some((k) => k.includes('/public-crops/')),
      false
    );
  });

  it('isolates invalid crop requests from the containing issue share limit', async () => {
    const f = await fixture();
    const missing = f.image('c_' + crypto.randomUUID());
    for (let i = 0; i < 30; i++) assert.equal((await f.request(missing)).status, 404);
    assert.equal((await f.request(missing)).status, 429);
    assert.equal((await f.request('/api/share/' + f.link.token)).status, 200);
  });

  it('does not restore a grant after a link is disabled, rotated or deleted', async () => {
    const f = await fixture();
    const first = (await f.publish()).body.id;
    const toggle = async (enabled: boolean) => f.raw('/api/issues/TASK-1/share', 'POST', f.auth, { enabled });
    assert.equal((await f.request(f.image(first))).status, 200);
    assert.equal((await toggle(false)).status, 200);
    assert.equal((await f.request(f.image(first))).status, 404);
    assert.equal((await toggle(true)).status, 200);
    assert.equal((await f.request(f.image(first))).status, 404);
    const second = (await f.publish()).body.id;
    assert.equal((await f.request(f.image(second))).status, 200);
    const replacement = await f.issueLink('TASK-1');
    assert.notEqual(replacement.token, f.link.token);
    assert.equal((await f.request(f.image(second))).status, 404);
    assert.equal((await f.request(f.image(second, replacement.token))).status, 404);
    assert.equal((await f.publish()).status, 409);
    const third = (await f.publish({ ...f.payload, share: await f.audience('issue', replacement.id) })).body.id;
    assert.equal((await f.request(f.image(third, replacement.token))).status, 200);
    assert.equal((await f.request('/api/issues/TASK-1/share', 'DELETE', f.auth)).status, 200);
    assert.equal((await f.request(f.image(third, replacement.token))).status, 404);
  });

  it('uses the exact project-link session and existing password proof; an issue token or a different link grants nothing', async () => {
    const f = await fixture();
    async function project() {
      const password = 'sample password';
      const made = await f.raw('/api/projects/TASK/shares', 'POST', f.auth, { password });
      const id = (made.body.link as { id: number }).id;
      const open = await f.raw('/api/auth/share-link', 'POST', {}, { token: made.body.token, password });
      assert.equal(open.status, 200);
      const Cookie = String(open.headers.get('Set-Cookie')).split(';')[0];
      return { id, headers: { Cookie } };
    }
    const target = await project(),
      other = await project();
    const made = await f.publish({ ...f.payload, share: await f.audience('project', target.id) });
    assert.equal(made.status, 201);
    const id = made.body.id;
    const url = '/api/share/project/diagram-crops/' + id;
    assert.deepEqual((await f.raw('/api/projects/TASK/home', 'GET', target.headers)).body.diagram_crops, [id]);
    assert.deepEqual((await f.raw('/api/projects/TASK/home', 'GET', other.headers)).body.diagram_crops, []);
    assert.equal((await f.request(f.image(id))).status, 404);
    assert.equal((await f.request(url)).status, 404);
    assert.equal((await f.request(url, 'GET', other.headers)).status, 404);
    const opened = await f.request(url, 'GET', target.headers);
    assert.equal(opened.status, 200);
    assertPixels(Buffer.from(await opened.arrayBuffer()), 10, true);
    await f.request('/api/projects/TASK/shares/' + target.id, 'DELETE', f.auth);
    assert.equal((await f.request(url, 'GET', target.headers)).status, 404);
  });

  it('rechecks grant state across private bucket I/O and never substitutes an original for missing image bytes', async () => {
    const f = await fixture();
    const id = (await f.publish()).body.id;
    const path = [...f.bucket.objects.keys()].find((k) => k.includes('/public-crops/'))!;
    const image = f.bucket.objects.get(path)!;
    f.bucket.objects.delete(path);
    assert.equal((await f.request(f.image(id))).status, 404);
    f.bucket.objects.set(path, image);
    const get = f.bucket.get.bind(f.bucket);
    let changed = false;
    f.bucket.get = async (name, options) => {
      const object = await get(name, options);
      changed = name === path && !!object;
      f.sqlite.exec("UPDATE diagrams SET archived_at=datetime('now')");
      return object;
    };
    assert.equal((await f.request(f.image(id))).status, 404);
    assert.ok(changed);
    assert.ok(f.sqlite.prepare('SELECT archived_at FROM diagrams').get()?.archived_at);
  });

  it('does not publish when the link is revoked while storing the derived object', async () => {
    const f = await fixture();
    const put = f.bucket.put.bind(f.bucket);
    f.bucket.put = async (name, bytes) => {
      const stored = await put(name, bytes);
      f.sqlite.prepare('DELETE FROM issue_share_links WHERE id=?').run(f.link.id);
      return stored;
    };
    assert.equal((await f.publish()).status, 409);
    assert.deepEqual((await f.raw(root)).body.items, []);
  });
});

it('shares only full pixels, including decimal edges that would round up in binary arithmetic', () => {
  const crop = (x: number, w: number) => insidePixels([0, 0, 4, 4], 4, 4, [x, 0, w, 1]);
  assert.deepEqual(crop(1, 1), { left: 1, top: 0, width: 1, height: 1 });
  assert.equal(crop(1, 0.9999999999999999), null);
  assert.equal(crop(1.0000000000000002, 1), null);
  assert.deepEqual(insidePixels([-0.1, 0, 0.4, 4], 4, 4, [0, 0, 0.1, 1]), { left: 1, top: 0, width: 1, height: 1 });
  assert.deepEqual(insidePixels([0, 0, 4e-7, 4], 4, 4, [1e-7, 0, 1e-7, 1]), { left: 1, top: 0, width: 1, height: 1 });
});

it('keeps stored previews within the crop decoder limit while preserving local PNG exports', () => {
  for (const [w, h] of [
    [1200, 900],
    [1300, 1301],
    [8192, 1024],
    [1000, 6000],
  ]) {
    const { width, height } = previewSize(w, h, 2);
    assert.ok(width * height <= MAX_PUBLIC_SOURCE_PIXELS && Math.max(width, height) <= 4096);
  }
  assert.equal(previewSize(1200, 900, 2, 12_000_000).width, 2400);
});
