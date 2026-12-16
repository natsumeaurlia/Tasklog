import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { Hono, type Handler, type MiddlewareHandler } from 'hono';
import edge from '../../middleware/00.security.ts';
import api from '../../middleware/01.api.ts';
import { GET as getEditor } from '../../routes/api/diagrams/[id]/drawio-editor.ts';
import { GET as getDiagram } from '../../routes/api/diagrams/[id]/index.ts';
import { POST as upload } from '../../routes/api/diagrams/[id]/blobs.ts';
import { GET as download } from '../../routes/api/diagrams/[id]/revisions/[rev]/blobs/[blob].ts';
import { POST as save } from '../../routes/api/diagrams/[id]/revisions/index.ts';
import { DRAWIO_ORIGIN } from '../../spec/diagrams/drawio.ts';
import { createBackgroundContext, createMemoryBucket, issueApiKey } from '../helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';

// The browser entry has its own DOM project.
const directory = '../../src/diagrams/formats/';
const { readDiagramSource } = await import(directory + 'read.ts');
const { drawioVersion, priorDrawioMapping, drawioMapping } = await import(directory + 'drawio-version.ts');
const { createEditorProtocol } = await import(directory + 'editor-protocol.ts');
const { readDiagram } = await import(directory + '../client.ts');
const base = '/api/diagrams/d_test';
const endpoint = base + '/drawio-editor';
const bytes = (source: string) => new TextEncoder().encode(source);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = { blob: new Blob([Buffer.from(png, 'base64')], { type: 'image/png' }), width: 1, height: 1 };
const page = (id: string, name: string) =>
  `<diagram id="${id}" name="${name}"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" vertex="1"><mxGeometry width="30" height="40"/></mxCell></root></mxGraphModel></diagram>`;
const initial = '\uFEFF<mxfile>' + page('p1', '受付') + '</mxfile>';
const updated = '<mxfile>' + page('p2', '受付') + page('p1', '変更') + '</mxfile>';

async function fixture(
  run: (f: {
    env: { DIAGRAMS_MODE?: string; DIAGRAMS_DRAWIO_EMBED?: string };
    sqlite: Awaited<ReturnType<typeof seededEnv>>['sqlite'];
    actor: number;
    get: (path: string, headers?: Record<string, string>) => Promise<Response>;
    other: string;
    simulateLostReply: () => string[];
  }) => Promise<void>
) {
  const { env, sqlite } = await seededEnv({ DIAGRAMS_MODE: 'single', STORAGE: createMemoryBucket() });
  const actor = userIdOf(sqlite, 'sato');
  const member = userIdOf(sqlite, 'suzuki');
  const ownerCookie = sessionCookieFor(sqlite, actor);
  const other = sessionCookieFor(sqlite, member);
  sqlite.prepare("INSERT INTO diagram_spaces(id,kind,name,owner_id) VALUES('s_test','team','Team',?)").run(actor);
  sqlite.prepare("INSERT INTO diagram_members(space_id,user_id,role) VALUES('s_test',?,'editor')").run(member);
  sqlite.exec("INSERT INTO diagrams(id,space_id,title,format) VALUES('d_test','s_test','private title','drawio')");
  const app = new Hono();
  app.use(edge as unknown as MiddlewareHandler);
  app.use(api as unknown as MiddlewareHandler);
  const pattern = '/api/diagrams/:id';
  app.get('/', (c) => c.html('<main>SPA</main>'));
  app.get(pattern, getDiagram as unknown as Handler);
  app.get(pattern + '/drawio-editor', getEditor as unknown as Handler);
  app.get(pattern + '/revisions/:rev/blobs/:blob', download as unknown as Handler);
  app.post(pattern + '/blobs', upload as unknown as Handler);
  app.post(pattern + '/revisions', save as unknown as Handler);
  const origin = 'https://tasklog.example';
  const background = createBackgroundContext();
  const ctx = { waitUntil: (p: Promise<unknown>) => background.waitUntil(p), passThroughOnException() {}, props: {} };
  const get = async (path: string, headers: Record<string, string> = { Cookie: ownerCookie }) =>
    app.request(origin + path, { headers }, env, ctx);
  const realFetch = globalThis.fetch;
  const attempts: string[] = [];
  let lose = false;
  async function local(path: string, init: RequestInit = {}) {
    assert.ok(path.startsWith(base + '/') || path === base);
    const headers = new Headers(init.headers);
    headers.set('Cookie', ownerCookie);
    headers.set('Origin', origin);
    const res = await app.request(origin + path, { ...init, headers }, env, ctx);
    if (path === base + '/revisions' && init.method === 'POST') {
      attempts.push(headers.get('Idempotency-Key')!);
      if (lose) {
        lose = false;
        assert.equal(res.status, 201);
        throw new TypeError('lost reply');
      }
    }
    return res;
  }
  try {
    Object.assign(globalThis, { fetch: local });
    await run({
      env,
      sqlite,
      actor,
      get,
      other,
      simulateLostReply: () => {
        attempts.length = 0;
        lose = true;
        return attempts;
      },
    });
  } finally {
    Object.assign(globalThis, { fetch: realFetch });
    await background.flush();
    sqlite.close();
  }
}

async function imported(source: string, signal: AbortSignal, purpose = 'import') {
  const { diagram, revision } = await readDiagram('d_test');
  const original = await readDiagramSource('drawio', bytes(source));
  const prior = revision ? await priorDrawioMapping(diagram.id, revision, signal) : undefined;
  return drawioVersion(diagram, original, purpose, signal, prior);
}

describe('external draw.io editing', () => {
  it('requires an explicit deployment opt-in, current editor session and saved draw.io original even on direct navigation', () =>
    fixture(async ({ env, sqlite, actor, get, other }) => {
      env.DIAGRAMS_DRAWIO_EMBED = '1';
      assert.equal((await get(endpoint)).status, 404);
      env.DIAGRAMS_DRAWIO_EMBED = undefined;
      const signal = new AbortController().signal;
      assert.equal(await (await imported(initial, signal)).commit(), 1);
      const apiKey = { 'X-API-Key': issueApiKey(sqlite, actor) };
      for (const flag of [undefined, '0', 'false', 'yes']) {
        env.DIAGRAMS_DRAWIO_EMBED = flag;
        assert.equal((await get(endpoint)).status, 404);
        assert.equal((await readDiagram('d_test')).drawio_editor, undefined);
      }
      env.DIAGRAMS_DRAWIO_EMBED = 'true';
      assert.equal((await get(endpoint, {})).status, 401);
      assert.equal((await get(endpoint, apiKey)).status, 403);
      assert.equal((await (await get(base, apiKey)).json<{ drawio_editor?: object }>()).drawio_editor, undefined);
      assert.equal((await get(endpoint + '?rev=1')).status, 404);
      assert.equal((await get(endpoint, { Cookie: other })).status, 200);
      assert.deepEqual((await readDiagram('d_test')).drawio_editor, { actor_id: actor });
      const document = await get(endpoint);
      assert.equal(document.status, 200);
      assert.match(document.headers.get('Content-Type')!, /^text\/html/);
      assert.match(document.headers.get('Cache-Control')!, /no-store/);
      assert.equal(document.headers.get('Referrer-Policy'), 'same-origin');
      const policy = document.headers.get('Content-Security-Policy')!;
      assert.ok(policy.split('; ').includes('frame-src ' + DRAWIO_ORIGIN));
      assert.match(policy, /frame-ancestors 'none'/);
      assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|\*/);
      const html = await document.text();
      assert.match(html, /同意して最新版を開く/);
      assert.doesNotMatch(html, /<iframe|<mxfile|private title|tasklog_session|<script[^>]+src="https:/);
      sqlite.exec("UPDATE diagram_members SET role='commenter'");
      assert.equal((await get(endpoint, { Cookie: other })).status, 404);
      sqlite.exec("UPDATE diagram_members SET role='viewer'");
      assert.equal((await get(endpoint, { Cookie: other })).status, 404);
      sqlite.exec("UPDATE diagrams SET format='mermaid'");
      assert.equal((await get(endpoint)).status, 404);
      sqlite.exec("UPDATE diagrams SET format='drawio',archived_at=datetime('now')");
      assert.equal((await get(endpoint)).status, 404);
      sqlite.exec('UPDATE diagrams SET archived_at=NULL');
      env.DIAGRAMS_MODE = 'off';
      assert.equal((await get(endpoint)).status, 404);
      for (const path of ['/', base, endpoint]) {
        const policy = (await get(path)).headers.get('Content-Security-Policy');
        assert.ok(policy);
        const frameRules = policy.split(/\s*;\s*/).filter((directive) => /^(?:frame-src|child-src|default-src)\b/.test(directive));
        assert.deepEqual(frameRules, ["default-src 'self'"]);
      }
    }));

  it('keeps exact bytes in file mode, preserves only matching IDs and never advances a partial or duplicated save', () =>
    fixture(async ({ get, simulateLostReply }) => {
      const signal = new AbortController().signal;
      const first = await imported(initial, signal);
      await first.commit();
      const old = await readDiagram('d_test');
      assert.deepEqual(old.pages, []);
      assert.deepEqual(new Uint8Array(await (await get(old.revision.source_url)).arrayBuffer()), bytes(initial));
      const next = await imported(updated, signal, 'manual');
      assert.equal(next.manifest.pages[1].pageId, first.manifest.pages[0].pageId);
      assert.equal(next.manifest.pages[1].cells[0].elementId, first.manifest.pages[0].cells[0].elementId);
      assert.notEqual(next.manifest.pages[0].pageId, first.manifest.pages[0].pageId);
      const same = await readDiagramSource('drawio', bytes('<mxfile>' + page('p1', '受付').repeat(2) + '</mxfile>'));
      assert.equal(drawioMapping(same.manifest, first.manifest).pages[0].pageId, same.manifest.pages[0].pageId);
      const other = await imported(initial, signal);
      await next.addPreview(0, image);
      await assert.rejects(next.commit(), /各ページ/);
      assert.equal((await readDiagram('d_test')).diagram.head, 1);
      await next.addPreview(1, image);
      const requests = simulateLostReply();
      assert.equal(await next.commit(), 2);
      assert.equal(requests.length, 2);
      assert.equal(requests[0], requests[1]);
      await assert.rejects(other.commit(), { status: 409 });
      const result = await readDiagram('d_test');
      assert.equal(result.diagram.head, 2);
      assert.equal(result.diagram.title, 'private title');
      assert.equal(result.pages.length, 2);
      assert.equal(await (await get(result.revision.source_url)).text(), updated);
      for (const p of result.pages) assert.equal((await get(p.preview_url)).headers.get('Content-Type'), 'image/png');
    }));
});

function protocol(
  authorize: () => Promise<boolean> = async () => true,
  publish?: () => Promise<void>,
  timeoutMs?: number,
  stage?: () => Promise<void>
) {
  const blocked: boolean[] = [];
  const posts: Record<string, unknown>[] = [];
  const backedUp: string[] = [];
  const failures: unknown[] = [];
  const staged: number[] = [];
  const saved: string[] = [];
  let closed = false;
  const frame = {
    postMessage: (data: string, origin: string) => {
      assert.equal(origin, DRAWIO_ORIGIN);
      posts.push(JSON.parse(data));
    },
  };
  const bridge = createEditorProtocol(
    { enabledByAdmin: true, consented: true },
    frame,
    initial,
    {
      authorize,
      busy: (value: boolean) => blocked.push(value),
      prepare: async (xml: string) => ({
        pageIds: ['a', 'b'],
        preview: async (index: number) => {
          await stage?.();
          staged.push(index);
        },
        commit: async () => {
          await publish?.();
          saved.push(xml);
        },
      }),
      saved: () => {},
      failed: (err: unknown) => failures.push(err),
      backupLocally: (xml: string) => backedUp.push(xml),
      confirmDiscard: () => false,
      close: () => {
        closed = true;
      },
    },
    false,
    timeoutMs
  );
  const send = (message: object, source = frame, origin = DRAWIO_ORIGIN) =>
    bridge.receive({ data: JSON.stringify(message), source, origin });
  const preview = (message: object, data = 'data:image/png;base64,' + png) => send({ event: 'export', format: 'png', message, data });
  return { blocked, bridge, send, preview, saved, backedUp, posts, staged, failures, closed: () => closed };
}

describe('draw.io host protocol with a synthetic frame', () => {
  it('sends no XML if a fresh check fails or the page is disposed while checking', async () => {
    const denied = protocol(async () => {
      throw new Error('session changed');
    });
    await denied.send({ event: 'init' });
    assert.equal(denied.posts.length, 0);
    assert.equal(denied.failures.length, 1);
    const disposed = protocol();
    const init = disposed.send({ event: 'init' });
    disposed.bridge.dispose();
    await init;
    assert.equal(disposed.posts.length, 0);
  });

  it('retries only an unconfirmed publication before exporting subsequent edits', async () => {
    let attempts = 0;
    const p = protocol(undefined, async () => {
      if (++attempts === 1) throw new TypeError('missing reply');
    });
    await p.send({ event: 'init' });
    await p.send({ event: 'save', xml: updated });
    assert.equal(p.blocked.at(-1), true);
    await p.preview(p.posts[1]);
    await p.preview(p.posts[2]);
    assert.equal(p.blocked.at(-1), false);
    assert.equal(p.failures.length, 1);
    await p.send({ event: 'save', xml: initial });
    assert.deepEqual(p.saved, [updated]);
    assert.deepEqual(p.staged, [0, 1]);
    assert.equal(p.posts[3].xml, initial);
    await p.preview(p.posts[3]);
    await p.preview(p.posts[4]);
    assert.deepEqual(p.saved, [updated, initial]);
    assert.equal(p.blocked.at(-1), false);
  });

  it('unblocks after a stalled preview or publication and ignores a late response', async () => {
    for (const stage of [true, false]) {
      const gate = Promise.withResolvers<void>();
      const wait = () => gate.promise;
      const p = protocol(undefined, stage ? undefined : wait, 20, stage ? wait : undefined);
      await p.send({ event: 'init' });
      await p.send({ event: 'save', xml: updated });
      await p.preview(p.posts[1]);
      if (!stage) await p.preview(p.posts[2]);
      assert.equal(p.failures.length, 1);
      assert.equal(p.blocked.at(-1), false);
      assert.equal(p.bridge.dirty(), true);
      assert.equal(p.backedUp.at(-1), updated);
      gate.resolve();
      await gate.promise;
      assert.equal(p.bridge.dirty(), true);
      assert.equal(p.posts.length, stage ? 2 : 3);
      p.bridge.dispose();
    }
  });

  it('finishes the in-flight publish before exiting and processes the latest explicit save with a new snapshot', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const p = protocol(undefined, async () => {
      started.resolve();
      await release.promise;
    });
    await p.send({ event: 'init' });
    await p.send({ event: 'save', xml: updated });
    await p.preview(p.posts[1]);
    const published = p.preview(p.posts[2]);
    await started.promise;
    await p.send({ event: 'save', xml: initial });
    await p.send({ event: 'save', xml: initial, exit: true });
    await p.send({ event: 'exit', modified: true });
    assert.deepEqual(p.saved, []);
    assert.equal(p.closed(), false);
    release.resolve();
    await published;
    assert.deepEqual(p.saved, [updated]);
    assert.equal(p.closed(), false);
    assert.equal(p.posts[3].xml, initial);
    await p.preview(p.posts[3]);
    await p.preview(p.posts[4]);
    assert.deepEqual(p.saved, [updated, initial]);
    assert.equal(p.closed(), true);
  });

  it('correlates each page to one snapshot, ignores duplicate exports, retains later edits and recovers from malformed previews', async () => {
    const p = protocol();
    await p.send({ event: 'init' });
    await p.send({ event: 'init' });
    assert.equal(p.posts.length, 1);
    await p.send({ event: 'save', xml: updated, exit: true });
    await p.preview(p.posts[1], 'data:image/png;base64,AA==');
    assert.equal(p.failures.length, 1);
    assert.deepEqual(p.saved, []);
    assert.equal(p.backedUp.at(-1), updated);
    await p.send({ event: 'save', xml: updated, exit: true });
    await p.preview(p.posts[1]);
    assert.deepEqual(p.staged, []);
    assert.equal(p.posts[2].pageId, 'a');
    await Promise.all([p.preview(p.posts[2]), p.preview(p.posts[2])]);
    assert.equal(p.posts[3].pageId, 'b');
    assert.notEqual(p.posts[2].requestId, p.posts[3].requestId);
    await p.send({ event: 'autosave', xml: initial });
    await p.preview(p.posts[3]);
    assert.deepEqual(p.staged, [0, 1]);
    assert.deepEqual(p.saved, [updated]);
    assert.equal(p.closed(), false);
    assert.equal(p.bridge.dirty(), true);
    assert.equal(p.bridge.xml(), initial);
    p.bridge.dispose();
    await p.send({ event: 'save', xml: updated });
    assert.equal(p.posts.length, 4);
  });
});
