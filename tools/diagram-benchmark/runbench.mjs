import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { cpus, arch, platform, release } from 'node:os';
const home = resolve(process.argv[2]);
const require = createRequire(join(home, 'package.json'));
const { chromium } = require('playwright');
const full = process.argv.includes('--full');
const ms = full ? 10000 : 1000,
  repeat = full ? 5 : 1;
const scenarios = [{ count: 1000 }, { count: 10000, limit: true }, { count: 5000 }, { count: 10000 }, { count: 100, complex: true }];
const read = (name) => readFileSync(join(home, name), 'utf8');
const browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || undefined, headless: true });
const results = {
  platform: platform(),
  release: release(),
  arch: arch(),
  cpu: cpus()[0].model,
  chromium: browser.version(),
  playwright: require('playwright/package.json').version,
  bytes: JSON.parse(read('bytes.json')),
  ms,
  repeat,
  dpr: 1,
};
try {
  for (const candidate of ['leafer', 'noddle']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1100 }, deviceScaleFactor: 1 });
    page.on('pageerror', (error) => console.error(candidate, error.message, error.stack?.slice(0, 800)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error(candidate, msg.text().slice(0, 180));
    });
    const html =
      '<!doctype html><html lang="ja"><body style="margin:0"><div id="board" style="width:1280px;height:720px"></div>' +
      '<img id="preview" style="display:block;width:640px;height:360px;margin-left:24px"><script type="module" src="/driver.js"></script></body></html>';
    const files = { '/driver.js': read('driver.js'), '/candidate.js': read(candidate + '.js') };
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://diagram.test') return route.abort();
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      if (!Object.hasOwn(files, url.pathname)) return route.abort();
      return route.fulfill({ contentType: 'application/javascript', body: files[url.pathname] });
    });
    await page.goto('https://diagram.test/');
    await page.waitForFunction(() => window.bench !== undefined, null, { timeout: 6000 });
    const output = await page.evaluate(() => window.bench.vertical());
    const png = Buffer.from(output.png.split(',')[1], 'base64');
    writeFileSync(join(home, candidate + '.png'), png);
    await page.locator('#preview').click({ position: { x: 184, y: 176 } });
    assert.equal(await page.locator('#preview').getAttribute('data-hit'), output.expected);
    const item = (results[candidate] = { startup: output.startup, jsonBytes: output.bytes, pngBytes: png.length, measurements: [] });
    console.log(candidate, item);
    for (const scenario of scenarios) {
      const result = await page.evaluate((config) => window.bench.measure(config), { ...scenario, ms, repeat });
      item.measurements.push(result);
      console.log(
        candidate,
        result.count,
        result.visible,
        Object.values(result.stats).map((s) => s.frames?.p95)
      );
      writeFileSync(join(home, full ? 'full.json' : 'quick.json'), JSON.stringify(results, null, 2));
    }
    await page.evaluate(() => window.bench.close());
    await page.close();
  }
} finally {
  await browser.close();
}
