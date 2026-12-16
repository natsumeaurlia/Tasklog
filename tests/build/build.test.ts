import { beforeAll, describe, it, setDefaultTimeout } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import installer from '../../deploy/cloudflare/package.json' with { type: 'json' };
import template from '../../deploy/cloudflare/wrangler.json' with { type: 'json' };
import { OPERATIONS } from '../../spec/operations.ts';
import { VERSION } from '../../spec/version.ts';
import { SERVER_HOOK_TIMEOUT_MS, previewServer } from '../helpers/server.ts';

// Requests to a cold server can take longer than the 5 s default.
setDefaultTimeout(30_000);

describe('production build', () => {
  let baseUrl: string;

  beforeAll(async () => {
    baseUrl = await previewServer();
  }, SERVER_HOOK_TIMEOUT_MS);

  it('keeps the Deploy to Cloudflare template compatible with the Worker shipped in the CLI', () => {
    const worker = JSON.parse(readFileSync(join(import.meta.dirname, '../../dist/ssr/wrangler.json'), 'utf8'));
    const server = 'node_modules/tasklog-cli/dist/server';
    assert.equal(installer.dependencies['tasklog-cli'], VERSION);
    assert.equal(template.main, `${server}/ssr/${worker.main}`);
    assert.deepEqual(template.assets, { ...worker.assets, directory: `${server}/client` });
    for (const key of ['compatibility_date', 'compatibility_flags', 'no_bundle', 'rules', 'ai', 'vars'] as const) {
      assert.deepEqual(template[key], worker[key], key);
    }
    assert.equal(template.d1_databases[0].binding, worker.d1_databases[0].binding);
    assert.equal(template.r2_buckets[0].binding, worker.r2_buckets[0].binding);
  });

  it('serves the SPA shell with its bundled stylesheet and script', async () => {
    const page = await fetch(`${baseUrl}/`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(page.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.match(page.headers.get('Content-Security-Policy') ?? '', /script-src 'self'/);
    const html = await page.text();
    assert.ok(html.includes('Tasklog'));

    const cssHref = html.match(/href="(\/assets\/[^"]+\.css)"/)?.[1];
    assert.ok(cssHref, 'Expected a bundled stylesheet link in index.html');
    const css = await fetch(`${baseUrl}${cssHref}`);
    assert.equal(css.status, 200);
    assert.ok((await css.text()).toLowerCase().replaceAll(' ', '').includes('--sidebar-bg:#4655c4'));

    const scriptSrc = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    assert.ok(scriptSrc, 'Expected a bundled script in index.html');
    const script = await fetch(`${baseUrl}${scriptSrc}`);
    assert.equal(script.status, 200);
    assert.ok((script.headers.get('Content-Type') ?? '').includes('javascript'));
  });

  it('keeps Mermaid and diagram tools out of the normal issue view download', async () => {
    type Chunk = { imports?: string[]; dynamicImports?: string[] };
    const manifest = await (await fetch(`${baseUrl}/.vite/manifest.json`)).json<Record<string, Chunk>>();
    const loaded = new Set(['index.html', 'src/markdown.ts', 'src/views/issue-detail.ts']);
    for (const key of loaded) for (const dep of manifest[key].imports ?? []) loaded.add(dep);
    const eagerDiagrams = [...loaded].filter(
      (key) => key.includes('mermaid') || key.startsWith('src/diagrams/') || key.startsWith('src/views/diagrams')
    );
    assert.deepEqual(eagerDiagrams, []);
    assert.ok(manifest['src/markdown.ts'].dynamicImports?.includes('src/mermaid-diagram.ts'));
    assert.ok(manifest['src/markdown.ts'].dynamicImports?.includes('src/diagrams/embeds.ts'));
    assert.ok(manifest['src/markdown.ts'].dynamicImports?.includes('src/diagrams/picker.ts'));
    assert.ok(manifest['src/views/diagrams.ts'].dynamicImports?.includes('src/diagrams/editor.ts'));
  });

  it('loads the icon fonts when an embedded preview is opened without visiting the board', async () => {
    type Chunk = { imports?: string[]; css?: string[] };
    const manifest = await (await fetch(baseUrl + '/.vite/manifest.json')).json<Record<string, Chunk>>();
    const loaded = new Set(['src/diagrams/revision-preview.ts']);
    for (const key of loaded) for (const dep of manifest[key].imports ?? []) loaded.add(dep);
    assert.ok(!loaded.has('src/views/diagrams.ts'));
    const styles = [...loaded].flatMap((key) => manifest[key].css ?? []);
    const css = (await Promise.all(styles.map(async (path) => (await fetch(baseUrl + '/' + path)).text()))).join('');
    for (const pack of ['mdi', 'tabler', 'bi', 'simple']) assert.ok(css.includes('Tasklog-' + pack));
  });

  it('loads optional layouts only on demand, within the combined 4 KiB gzip budget', async () => {
    type Chunk = { file: string; imports?: string[]; dynamicImports?: string[] };
    const manifest = await (await fetch(`${baseUrl}/.vite/manifest.json`)).json<Record<string, Chunk>>();
    const editor = 'src/diagrams/editor.ts';
    const loaded = new Set([editor]);
    for (const key of loaded) for (const dep of manifest[key].imports ?? []) loaded.add(dep);
    const basic = 'src/diagrams/layout.ts',
      mind = 'src/diagrams/layout-mindmap.ts';
    const extensions = new Set([basic, mind]);
    for (const key of extensions) {
      assert.ok(!loaded.has(key));
      assert.ok(manifest[editor].dynamicImports?.includes(key));
    }
    const basicImports = new Set([basic]);
    for (const file of basicImports) for (const dep of manifest[file].imports ?? []) basicImports.add(dep);
    assert.ok(!basicImports.has(mind));
    let bytes = 0;
    for (const key of extensions) {
      const response = await fetch(`${baseUrl}/${manifest[key].file}`);
      assert.equal(response.status, 200);
      bytes += gzipSync(new Uint8Array(await response.arrayBuffer())).length;
      for (const dep of manifest[key].imports ?? []) if (!loaded.has(dep)) extensions.add(dep);
    }
    assert.ok(bytes <= 4096, `Optional layout chunks: ${bytes} bytes gzipped`);
  });

  it('falls back to the SPA shell for page URLs and runs the API worker', async () => {
    const deepLink = await fetch(`${baseUrl}/projects/TASK/board`);
    assert.equal(deepLink.status, 200);
    assert.ok((await deepLink.text()).includes('<title>Tasklog'));

    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json<{ status: string }>()).status, 'ok');

    const missing = await fetch(`${baseUrl}/api/no-such-endpoint`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json<{ error: { code: string } }>()).error.code, 'NOT_FOUND');
  });

  it('serves the OAuth discovery documents before the SPA and challenges unauthenticated connector requests', async () => {
    const resource = baseUrl + '/api/connector/mcp';
    const response = await fetch(resource, { method: 'POST' });
    assert.equal(response.status, 401);
    const metadata = baseUrl + '/.well-known/oauth-protected-resource/api/connector/mcp';
    assert.ok(response.headers.get('WWW-Authenticate')?.includes(metadata));
    const protectedResource = await (await fetch(metadata)).json<{ resource: string; authorization_servers: string[] }>();
    assert.equal(protectedResource.resource, resource);
    assert.deepEqual(protectedResource.authorization_servers, [baseUrl]);
    const issuer = await (await fetch(baseUrl + '/.well-known/oauth-authorization-server')).json<{ authorization_endpoint: string }>();
    assert.equal(issuer.authorization_endpoint, baseUrl + '/connect');
    const consent = await fetch(issuer.authorization_endpoint);
    assert.equal(consent.headers.get('Cache-Control'), 'no-store');
    assert.ok((await consent.text()).includes('<title>Tasklog'));
  });

  it('serves the API reference and the MCP endpoint from the worker', async () => {
    const spec = await fetch(`${baseUrl}/api/openapi.json`);
    assert.equal(spec.status, 200);
    const document = await spec.json<{ info: { version: string }; servers: { url: string }[]; paths: Record<string, unknown> }>();
    assert.equal(document.info.version, VERSION);
    assert.deepEqual(document.servers, [{ url: baseUrl }]);
    assert.equal(Object.keys(document.paths).length, new Set(OPERATIONS.map((op) => op.path)).size);

    const docs = await fetch(`${baseUrl}/api/docs`);
    assert.equal(docs.status, 200);
    assert.ok((await docs.text()).includes('Tasklog API リファレンス'));

    // This database has no user to sign in as. A refusal still shows that the endpoint, which loads every other route, is in the bundle.
    const refused = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    assert.equal(refused.status, 401);
    assert.equal((await refused.json<{ error: { code: string } }>()).error.code, 'UNAUTHORIZED');
  });
});
