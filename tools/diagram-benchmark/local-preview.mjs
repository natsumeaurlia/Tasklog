// Real production client, real handlers, throwaway test bindings. Never read
// a developer's .env, account, bucket or D1. Host only on ephemeral loopback.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Hono } from 'hono';
import apiMiddleware from '../../middleware/01.api.ts';
import { measurePage } from '../../spec/diagrams/geometry.ts';
import { sha256 } from '../../server/diagrams/storage.ts';
import { createBackgroundContext, createMemoryBucket } from '../../tests/helpers/memory-db.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../../tests/helpers/org.ts';
import { loadApiRoutes, METHODS } from '../../tests/helpers/route-app.ts';
import { fixture } from './fixture.mjs';

const mime = { js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', svg: 'image/svg+xml', png: 'image/png' };
const encode = (v) => Buffer.from(JSON.stringify(v));

export async function preview(root) {
  const app = new Hono();
  const storage = createMemoryBucket();
  const { env, sqlite } = await seededEnv({ DIAGRAMS_MODE: 'single', STORAGE: storage });
  const fixtureSession = sessionCookieFor(sqlite, userIdOf(sqlite, 'sato'));
  app.use(apiMiddleware);
  for (const [pattern, handlers] of Object.entries(await loadApiRoutes())) {
    for (const method of METHODS) if (handlers[method]) app.on(method, pattern, handlers[method]);
  }

  async function handle(path, method, headers, body) {
    const background = createBackgroundContext();
    const response = await app.request(origin + path, { method, headers, body }, env, {
      waitUntil: (p) => background.waitUntil(p),
      passThroughOnException() {},
      props: {},
    });
    await background.flush();
    return response;
  }

  async function post(path, value) {
    const binary = value instanceof Uint8Array;
    const result = await handle(
      path,
      'POST',
      {
        cookie: fixtureSession,
        'Idempotency-Key': crypto.randomUUID(),
        'Content-Type': binary ? 'application/octet-stream' : 'application/json',
      },
      binary ? value : encode(value)
    );
    assert(result.ok, 'Local fixture ' + path.split('?')[0] + ' failed: ' + result.status);
    return result.json();
  }

  async function serve(request, response) {
    const url = new URL(request.url, origin);
    if (url.origin !== origin || request.headers.host !== url.host) return response.writeHead(400).end();
    if (url.pathname.startsWith('/api/')) {
      if (!/^(GET|POST)$/.test(request.method) || /\/(ai|webhooks|mcp|updates|sso)(\/|$)/.test(url.pathname))
        return response.writeHead(403).end();
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = await handle(
        url.pathname + url.search,
        request.method,
        request.headers,
        chunks.length ? Buffer.concat(chunks) : undefined
      );
      response.writeHead(result.status, Object.fromEntries(result.headers));
      return response.end(Buffer.from(await result.arrayBuffer()));
    }
    const asset = url.pathname.match(/^\/assets\/([\w.-]+)\.(js|css|woff2|svg|png)$/);
    if (asset) {
      response.writeHead(200, { 'Content-Type': mime[asset[2]], 'Cache-Control': 'public,max-age=3600,immutable' });
      return response.end(readFileSync(join(root, url.pathname)));
    }
    if (!/^\/(view\/TASK-\d+|diagrams(\/d_[\w-]+(\/edit)?)?)$/.test(url.pathname)) return response.writeHead(404).end();
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': fixtureSession + '; Path=/; HttpOnly; SameSite=Strict',
      'Content-Security-Policy':
        "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-src 'none'",
    });
    return response.end(readFileSync(join(root, 'index.html')));
  }

  const errors = [];
  const local = createServer((request, response) => {
    void serve(request, response).catch((error) => {
      errors.push(error);
      response.destroy();
    });
  });
  await new Promise((resolve, reject) => local.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + local.address().port;
  return {
    origin,
    async close() {
      await new Promise((resolve) => local.close(resolve));
      sqlite.close();
      assert.deepEqual(errors, []);
    },
    async seedEmbeds(id) {
      const ids = [id];
      while (ids.length < 10) {
        const { diagram } = await post('/api/diagrams/' + id + '/copy', {
          title: '図' + ids.length,
          rev: 1,
          destination_space_id: 'personal',
        });
        ids.push(diagram.id);
      }
      assert.equal(new Set(ids).size, 10);
      const links = ids.map((id, i) => '[図' + i + '](/diagrams/' + id + '?view=embed)');
      // Separate the first batch from the other eight by more than the
      // viewport and IntersectionObserver root margin even before PNG decode.
      links.splice(2, 0, Array.from({ length: 100 }, (_, i) => '行' + i).join('\n'));
      sqlite.prepare("UPDATE issues SET description=? WHERE issue_key='TASK-2'").run(links.join('\n\n'));
    },
    async seedImages(pngs) {
      const { diagram } = await post('/api/diagrams', { personal: true, title: '画像100枚', format: 'scene' });
      const api = '/api/diagrams/' + diagram.id;
      async function upload(purpose, bytes) {
        const data = await post(api + '/blobs?purpose=' + purpose + '&sha256=' + (await sha256(bytes)), bytes);
        return data.blob_id;
      }
      const doc = fixture(100, { images: 100 });
      const page = doc.pages[0];
      const images = page.elements.filter((shape) => shape.kind === 'image');
      for (const [i, image] of images.entries()) image.assetId = await upload('asset', Buffer.from(pngs[i], 'base64'));
      assert.equal(new Set(images.map((shape) => shape.assetId)).size, 100);
      const source_blob = await upload('source', encode(doc));
      // This is just the landing page's test thumbnail. The editor decodes
      // every individual 224x96 asset again on each entry.
      const previewId = await upload('preview', Buffer.from(pngs[0], 'base64'));
      const { worldBounds, elements } = measurePage(page);
      const manifest_blob = await upload(
        'manifest',
        encode({
          schema: 1,
          pages: [{ pageId: page.id, name: page.name, worldBounds, elements, pixelWidth: 224, pixelHeight: 96, previewId }],
        })
      );
      await post(api + '/revisions', { source_blob, manifest_blob, base_rev: 0, epoch: 1, purpose: 'manual' });
      return diagram.id;
    },
  };
}
