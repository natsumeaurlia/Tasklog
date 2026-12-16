// Production Vite assets over loopback. No Wrangler, deploy, account or remote browser.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { parseScene } from '../../spec/diagrams/scene.ts';
import { preview } from './local-preview.mjs';
import { example, fixture, summary } from './fixture.mjs';
import { retention } from './retention.mjs';

const output = resolve(process.argv[2]);
const baseline = resolve(process.argv[3]);
const current = resolve('dist/client');
const require = createRequire(join(output, 'package.json'));
const { chromium } = require('playwright');
const full = process.argv.includes('--full');
const browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || undefined, headless: true });
const report = {
  source: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  sourceDirty: !!execFileSync('git', ['status', '--porcelain', '--', 'src', 'spec', 'server', 'routes'], { encoding: 'utf8' }).trim(),
  node: process.version,
  bun: execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim(),
  playwright: require('playwright/package.json').version,
  chromium: browser.version(),
  viewport: { width: 1440, height: 900 },
  dpr: 1,
  mode: 'single',
  full,
  completed: false,
};
const out = join(output, 'canvas');
mkdirSync(out, { recursive: true });
function save() {
  writeFileSync(join(out, full ? 'routes-full.json' : 'routes-quick.json'), JSON.stringify(report, null, 2));
}
// All fixture operations enter Hono directly. Fail if a handler attempts to
// reach a service outside the in-process test bindings.
globalThis.fetch = async () => {
  throw Error('No outbound fetch from fixture handlers');
};

function bundle(root, paths) {
  const files = [...new Set(paths)].filter((p) => /^\/assets\/[^/]+\.js$/.test(p)).sort((a, b) => a.localeCompare(b));
  const bytes = files.map((p) => gzipSync(readFileSync(join(root, p)), { level: 6 }).byteLength);
  const manifest = JSON.parse(readFileSync(join(root, '.vite/manifest.json'), 'utf8'));
  const loaded = Object.keys(manifest).filter((k) => files.includes('/' + manifest[k].file));
  return {
    files,
    gzip6: bytes.reduce((a, b) => a + b, 0),
    diagramEntries: loaded.filter(
      (key) => key.includes('mermaid') || key.startsWith('src/diagrams/') || key.startsWith('src/views/diagrams')
    ),
  };
}

async function visit(server, run) {
  const page = await browser.newPage({ viewport: report.viewport, deviceScaleFactor: 1, serviceWorkers: 'block' });
  page.setDefaultTimeout(15000);
  const paths = [],
    errors = [],
    batches = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('crash', () => errors.push('Browser crash'));
  page.on('request', (r) => {
    const url = new URL(r.url());
    if (['blob:', 'data:'].includes(url.protocol)) return;
    if (url.origin !== server.origin) errors.push('Unexpected origin');
    paths.push(url.pathname);
    if (url.pathname === '/api/diagrams/resolve') batches.push(r.postDataJSON().items.length);
  });
  page.on('response', (r) => {
    if (!r.ok() && r.status() !== 304) errors.push(new URL(r.url()).pathname + ' ' + r.status());
  });
  try {
    const result = await run(page, paths, batches);
    assert.deepEqual(errors, []);
    return result;
  } catch (e) {
    console.error(
      'Fixture page:',
      await page
        .locator('body')
        .innerText({ timeout: 1000 })
        .then((t) => t.slice(-320)),
      errors
    );
    throw e;
  } finally {
    await page.close();
  }
}

async function issue(server, root) {
  return visit(server, async (page, paths) => {
    await page.goto(server.origin + '/view/TASK-1');
    await page.locator('.issue-detail-container .md-body').first().waitFor();
    await page.waitForLoadState('networkidle');
    const js = bundle(root, paths);
    const stylesheets = [...new Set(paths)].filter((p) => /^\/assets\/[^/]+\.css$/.test(p)).sort((a, b) => a.localeCompare(b));
    const cssGzip6 = stylesheets.reduce((size, asset) => size + gzipSync(readFileSync(join(root, asset)), { level: 6 }).byteLength, 0);
    const diagramCalls = paths.filter((p) => /^\/api\/.*\bdiagrams\b/.test(p)).length;
    assert.deepEqual(js.diagramEntries, []);
    assert.equal(diagramCalls, 0);
    return { ...js, stylesheets, cssGzip6, totalGzip6: js.gzip6 + cssGzip6, diagramCalls };
  });
}

async function blank(server) {
  return visit(server, async (page, paths) => {
    await page.addInitScript(() => {
      window.opens = [];
      document.addEventListener(
        'click',
        (event) => {
          if (!event.target.closest('.diagrams-page button[name="new"]')) return;
          const firstFrame = () => {
            const ready =
              document.querySelector('.tld-still')?.style.transform && document.querySelector('button[data-tool="rect"]:enabled');
            if (ready) window.opens.push(performance.now() - event.timeStamp);
            else requestAnimationFrame(firstFrame);
          };
          requestAnimationFrame(firstFrame);
        },
        true
      );
    });
    await page.goto(server.origin + '/diagrams');
    const start = page.locator('button[name="new"]');
    await start.waitFor();
    await page.waitForLoadState('networkidle');
    const prior = paths.length;
    const n = full ? 6 : 2;
    for (let i = 1; i <= n; i++) {
      await start.click();
      await page.waitForFunction((n) => window.opens.length === n, i);
      if (i < n) await page.getByRole('link', { name: '作図ボード', exact: true }).and(page.locator('.diagram-back')).click();
    }
    const elapsed = await page.evaluate(() => window.opens);
    const extra = bundle(current, paths.slice(prior));
    const total = bundle(current, paths);
    assert(extra.diagramEntries.includes('src/diagrams/editor.ts'));
    await page.locator('.tld-stage').focus();
    await page.keyboard.press('r');
    await page.keyboard.press('Enter');
    await page.locator('.tld-status', { hasText: '1件選択中' }).waitFor();
    return { cold: summary(elapsed.slice(0, 1)), warm: summary(elapsed.slice(1)), extra, total, inserted: true };
  });
}

async function saveScene(server, scene) {
  return visit(server, async (page) => {
    await page.goto(server.origin + '/diagrams');
    await page
      .locator('#diagram-open-file')
      .setInputFiles({ name: 'fixture.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(scene)) });
    await page.locator('.tld-stage').waitFor();
    const start = performance.now();
    await page.locator('[data-save]').click();
    const notice = page.locator('.diagram-notice');
    await page.waitForFunction(() => /同期済み · 版|再試行|失敗/.test(document.querySelector('.diagram-notice')?.textContent), null, {
      timeout: 60000,
    });
    const elapsed = Math.round(performance.now() - start);
    assert.equal(await notice.textContent(), '同期済み · 版1');
    const id = new URL(page.url()).pathname.split('/')[2];
    const { source, rev } = await page.evaluate(async (id) => {
      const { revision } = await (await fetch('/api/diagrams/' + id)).json();
      const result = await fetch(revision.source_url);
      if (!result.ok) throw Error('No stored source');
      return { source: await result.text(), rev: revision.rev };
    }, id);
    const hash = (s) =>
      createHash('sha256')
        .update(JSON.stringify(parseScene(s)))
        .digest('hex');
    assert.equal(rev, 1);
    assert.equal(hash(JSON.parse(source)), hash(scene));
    return {
      id,
      metrics: { elements: scene.pages[0].elements.length, sourceBytes: Buffer.byteLength(source), saveMs: elapsed, sourceMatched: true },
    };
  });
}

async function embeds(server, id) {
  await server.seedEmbeds(id);
  return visit(server, async (page, paths, batches) => {
    await page.goto(server.origin + '/view/TASK-2');
    const boxes = page.locator('[data-tasklog-diagram-src]');
    await boxes.nth(9).waitFor({ state: 'attached' });
    await boxes.nth(0).locator('img').waitFor();
    const read = (i) =>
      boxes
        .nth(i)
        .locator('img')
        .evaluate(async (img) => {
          await img.decode();
          return img.naturalWidth;
        });
    const previews = () => paths.filter((p) => p.includes('/b_p_'));
    await read(0);
    await page.waitForLoadState('networkidle');
    const initial = { batches: batches.slice(), previews: previews().length, loaded: await boxes.locator('img').count() };
    assert.equal(await boxes.count(), 10);
    assert(initial.loaded > 0 && initial.loaded <= 2);
    assert.equal(initial.previews, initial.loaded);
    const widths = [];
    for (let i = 0; i < 10; i++) {
      await boxes.nth(i).scrollIntoViewIfNeeded();
      widths.push(await read(i));
    }
    await page.waitForLoadState('networkidle');
    const primary = paths.filter((p) => /\/b_[sma]_/.test(p)).length;
    const bytes = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .filter((e) => e.name.includes('/b_p_'))
        .map((e) => e.decodedBodySize)
    );
    const js = bundle(current, paths);
    const extra = bundle(
      current,
      js.files.filter((p) => !report.issue.current.files.includes(p))
    );
    assert.equal(primary, 0);
    assert.equal(previews().length, 10);
    assert.equal(bytes.length, 10);
    assert(Math.min(...bytes) > 0);
    assert.equal(
      batches.reduce((a, b) => a + b, 0),
      10
    );
    return {
      initial,
      batches,
      previews: previews().length,
      sourceManifestAssetCalls: primary,
      widths: [...new Set(widths)],
      previewBytes: summary(bytes),
      extra,
    };
  });
}

async function measure(server) {
  const control = await preview(baseline);
  try {
    const before = await issue(control, baseline),
      after = await issue(server, current);
    report.issue = {
      baseline: before,
      current: after,
      delta: after.gzip6 - before.gzip6,
      totalDelta: after.totalGzip6 - before.totalGzip6,
    };
  } finally {
    await control.close();
  }
  console.log('No-diagram issue JS gzip delta', report.issue.delta);
  console.log('No-diagram issue JS+CSS gzip delta', report.issue.totalDelta);
  save();
  report.blank = await blank(server);
  console.log('Blank', report.blank.extra.gzip6, report.blank.cold.p95, report.blank.warm.p95);
  save();
  const { id } = await saveScene(server, example());
  report.smallEmbeds = await embeds(server, id);
  console.log('10 small embeds', report.smallEmbeds);
  save();
  report.saves = [];
  for (const count of full ? [1000, 5000, 8000] : [1000]) {
    const { id, metrics } = await saveScene(server, fixture(count));
    console.log('Read back', metrics);
    report.saves.push(metrics);
    if (count === 1000) {
      report.normalEmbeds = await embeds(server, id);
      console.log('10 standard embeds', report.normalEmbeds);
    }
    save();
  }
  report.retention = await visit(server, (page) => retention(page, server, full ? 20 : 2));
  console.log('After exit', report.retention.at(-1));
  const [first, ...later] = report.retention.slice(1);
  report.listenersAfterWarm = Math.max(...later.map((v) => v.jsEventListeners)) - first.jsEventListeners;
  report.completed = true;
  save();
}
try {
  const server = await preview(current);
  try {
    await measure(server);
  } finally {
    await server.close();
  }
} finally {
  await browser.close();
}
