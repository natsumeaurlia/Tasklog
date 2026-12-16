// Exercise the production worker, Vite client, local D1/R2 and a synthetic iframe. No live editor or account.
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateRawSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const config = JSON.parse(readFileSync('dist/ssr/wrangler.json', 'utf8'));
const worker = (enabled) =>
  convertV4MiniflareOptions({
    cf: false,
    host: '127.0.0.1',
    port: 0,
    name: 'tasklog',
    modulesRoot: 'dist/ssr',
    modules: [
      'index.js',
      ...readdirSync('dist/ssr/assets')
        .filter((file) => file.endsWith('.js'))
        .map((file) => 'assets/' + file),
    ].map((path) => ({ type: 'ESModule', path: 'dist/ssr/' + path })),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    d1Databases: { DB: 'drawio-test' },
    r2Buckets: { STORAGE: 'drawio-test' },
    bindings: { DIAGRAMS_MODE: 'single', ...(enabled ? { DIAGRAMS_DRAWIO_EMBED: '1' } : {}) },
    assets: {
      directory: 'dist/client',
      binding: 'ASSETS',
      run_worker_first: true,
      routerConfig: { has_user_worker: true },
      assetConfig: { not_found_handling: 'single-page-application' },
    },
  });
const mf = new Miniflare(worker(true));
const token = randomUUID();
async function seed() {
  const db = await mf.getD1Database('DB');
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync('db/migrations')
    .filter((name) => name.endsWith('.sql'))
    .sort())
    sql.exec(readFileSync('db/migrations/' + file, 'utf8'));
  const statements = sql
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT IN (SELECT name FROM pragma_table_list WHERE type='shadow') AND sql IS NOT NULL ORDER BY type='table' DESC, rowid"
    )
    .all();
  sql.close();
  for (let i = 0; i < statements.length; i += 25) await db.batch(statements.slice(i, i + 25).map((row) => db.prepare(row.sql)));
  await db.batch([
    db.prepare('INSERT INTO org_settings(id) VALUES(1)'),
    db.prepare('INSERT INTO space_settings(id) VALUES(1)'),
    db.prepare("INSERT INTO users(id,user_id,name,email,password_hash) VALUES(1,'editor','Editor','drawio@example.invalid','')"),
    db
      .prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,1,'2999-01-01 00:00:00')")
      .bind(createHash('sha256').update(token).digest('hex')),
  ]);
}
let browser;
try {
  let host = (await mf.ready).origin;
  await seed();
  const editor = 'https://embed.diagrams.net/?embed=1&proto=json';
  const editorOrigin = new URL(editor).origin;
  const frameSources = (policy) =>
    policy
      .split(';')
      .map((directive) => directive.trim().split(/\s+/))
      .find(([name]) => name === 'frame-src')
      ?.slice(1) ?? [];
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const graph =
    '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="x" parent="1" vertex="1" value="受付"><mxGeometry width="180" height="80"/></mxCell></root></mxGraphModel>';
  const initial = '\uFEFF<mxfile><diagram id="a" name="受付">' + graph + '</diagram></mxfile>';
  const fileOnly = '<mxfile><diagram id="a" name="受付">' + graph.replace('受付', '確認') + '</diagram></mxfile>';
  const updated = '<mxfile><diagram id="a" name="受付">' + graph + '</diagram><diagram id="b" name="確認">' + graph + '</diagram></mxfile>';
  const draft = updated.replace('受付', '退避');
  const newer = draft.replace('退避', '未保存の別タブ');
  function pngWithXml() {
    const image = Buffer.from(png, 'base64');
    const data = Buffer.from('tEXtmxfile\0' + initial);
    const size = Buffer.alloc(4),
      sum = Buffer.alloc(4);
    size.writeUInt32BE(data.length - 4);
    sum.writeUInt32BE(crc32(data));
    return Buffer.concat([image.subarray(0, 33), size, data, sum, image.subarray(33)]);
  }
  const stub = `<!doctype html><title>Local draw.io stub</title><script>
const expected=${JSON.stringify(host)};
window.posts=[];
window.send=(data)=>parent.postMessage(JSON.stringify(data),expected);
addEventListener('message', ev=>{
 if(ev.origin!==expected || ev.source!==parent) return;
 const msg=JSON.parse(ev.data);window.posts.push(msg);
 if(msg.action==='export'){
  const canvas=document.createElement('canvas');
  canvas.width=msg.pageId==='a'?1:2;
  canvas.height=1;
  const context=canvas.getContext('2d');
  context.fillStyle=msg.pageId==='a'?'red':'blue';
  context.fillRect(0,0,canvas.width,1);
  window.send({event:'export',format:'png',message:msg,data:canvas.toDataURL()});
 }
});
window.send({event:'init'});
</script>`;
  browser = await chromium.launch({ executablePath: process.env.BROWSER_BIN || undefined, headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 880 } });
  const page = await context.newPage();
  let contacts = [],
    errors = [],
    missed = [];
  await context.route('**/*', async (route) => {
    const r = route.request(),
      u = new URL(r.url());
    if (u.origin === host) return route.continue();
    if (u.href === editor) {
      contacts.push({ url: u.href, referrer: r.headers().referer });
      return route.fulfill({ contentType: 'text/html', body: stub });
    }
    missed.push(u.origin);
    return route.abort();
  });
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.log('pageerror', e.message.slice(0, 170));
  });
  page.on('response', (r) => {
    if (r.status() >= 400) console.log('response', r.status(), new URL(r.url()).pathname);
  });
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('console', m.text().slice(0, 230));
  });
  page.setDefaultTimeout(12500);
  const upload = (loc, name, data) => loc.setInputFiles({ name, mimeType: 'application/xml', buffer: Buffer.from(data) });
  try {
    await context.addCookies([{ name: 'tasklog_session', value: token, url: host, httpOnly: true, sameSite: 'Strict' }]);
    const main = await page.goto(host + '/diagrams');
    assert.ok(main.headers()['content-security-policy']);
    assert.ok(frameSources(main.headers()['content-security-policy']).every((source) => source !== editorOrigin));
    await upload(page.locator('#diagram-open-file'), 'confidential-name.drawio', initial);
    await page.locator('[data-converted] img').waitFor();
    await page.locator('[data-keep]').click();
    await page.locator('[data-reupload]').waitFor();
    assert.equal(contacts.length, 0);
    const id = page.url().split('/').at(-1);
    const lookup = async () => await (await context.request.get(host + '/api/diagrams/' + id)).json();
    // The Worker commits both the original POST and its automatic retry, but neither response
    // reaches the UI. The next explicit save must reuse its receipt.
    const receipts = [];
    const revisions = host + '/api/diagrams/' + id + '/revisions';
    const loseReplies = async () => {
      receipts.length = 0;
      await page.route(revisions, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        receipts.push(route.request().headers()['idempotency-key']);
        const response = await route.fetch();
        assert.equal(response.status(), 201);
        if (receipts.length < 3) return route.fulfill({ status: 503, json: { error: { message: '応答が届きません' } } });
        return route.fulfill({ response });
      });
    };
    const checkReplay = async () => {
      await page.unroute(revisions);
      assert.equal(receipts.length, 3);
      assert.ok(receipts[0]);
      assert.equal(new Set(receipts).size, 1);
    };
    let detail = await lookup();
    assert.equal(detail.diagram.head, 1);
    assert((await (await context.request.get(host + detail.revision.source_url)).body()).equals(Buffer.from(initial)));
    assert.ok(detail.drawio_editor);
    await page.locator('[data-reupload]').click();
    await upload(page.locator('[data-drawio-files] input[accept=".drawio,.xml"]'), 'second.drawio', fileOnly);
    await page.locator('[data-converted] img').waitFor();
    const picker = page.locator('[data-png-file]');
    await picker.setInputFiles({ name: 'invalid.png', mimeType: 'image/png', buffer: Buffer.from('invalid') });
    await page.locator('.drawio-attachment [role=alert]').filter({ hasText: '別のPNG' }).waitFor();
    assert.ok(await page.locator('[data-original]').isHidden());
    assert.ok(await page.locator('[data-submit]').isDisabled());
    assert.equal((await lookup()).diagram.head, 1);
    await picker.setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: pngWithXml() });
    await page.locator('[data-original] img').waitFor();
    await loseReplies();
    await page.locator('[data-submit]').click();
    await page.locator('[data-drawio-files] p[role=status]').filter({ hasText: '応答が届きません' }).waitFor();
    await page.locator('[data-submit]').click();
    await page.locator('.diagram-preview img').waitFor();
    await checkReplay();
    detail = await lookup();
    assert.equal(detail.diagram.head, 2);
    assert.equal(detail.pages.length, 1);
    assert((await (await context.request.get(host + detail.revision.source_url)).body()).equals(Buffer.from(fileOnly)));
    const preview = await (await context.request.get(host + detail.pages[0].preview_url)).body();
    assert.equal(preview.includes('mxfile'), false);

    const docPromise = page.waitForResponse((r) => r.url().endsWith('/drawio-editor'));
    await page.locator('[data-external-editor]').click();
    const doc = await docPromise;
    const csp = doc.headers()['content-security-policy'];
    assert.deepEqual(frameSources(csp), [editorOrigin]);
    assert(!csp.includes('unsafe-inline'));
    await page.locator('#start:enabled').waitFor();
    assert.equal(await page.locator('iframe').count(), 0);
    assert.equal(contacts.length, 0);

    const access = host + '/api/diagrams/' + id;
    await page.route(access, async (route) => {
      if (!contacts.length) return route.continue();
      return route.fulfill({ status: 503, json: { error: { message: '接続を再試行' } } });
    });
    await page.locator('#start').click();
    await page.locator('#status').filter({ hasText: '接続を再試行' }).waitFor();
    assert.equal(await page.locator('iframe').count(), 0);
    assert.ok(await page.locator('#start').isEnabled());
    assert.ok(await page.locator('#consent').isVisible());
    await page.unroute(access);
    await page.locator('#start').click();
    const session = async (page) => {
      await page.locator('iframe').waitFor();
      const frame = page.frames().find((f) => f.url() === editor) ?? (await page.waitForEvent('framenavigated', (f) => f.url() === editor));
      await frame.waitForFunction(() => window.posts?.some((m) => m.action === 'load'));
      return frame;
    };
    const frame = await session(page);
    assert.equal(contacts.length, 2);
    assert.equal(contacts[0].referrer, undefined);
    const load = await frame.evaluate(() => window.posts[0]);
    assert.deepEqual(load, { action: 'load', xml: fileOnly, autosave: 1 });
    await loseReplies();
    await frame.evaluate((xml) => send({ event: 'save', xml }), updated);
    await page.locator('#status').filter({ hasText: '応答が届きません' }).waitFor();
    assert.equal(await page.locator('iframe').evaluate((frame) => frame.inert), false);
    await frame.evaluate((xml) => send({ event: 'save', xml }), updated);
    await page.locator('#status').filter({ hasText: '版3を保存しました' }).waitFor();
    await checkReplay();
    const posts = await frame.evaluate(() => window.posts);
    assert.deepEqual(
      posts.slice(1).map((p) => p.pageId),
      ['a', 'b']
    );
    assert(!JSON.stringify(posts).includes('confidential-name'));
    detail = await lookup();
    assert.equal(detail.diagram.head, 3);
    assert.equal(detail.pages.length, 2);
    assert((await (await context.request.get(host + detail.revision.source_url)).body()).equals(Buffer.from(updated)));
    for (const [index, p] of detail.pages.entries()) {
      const file = await context.request.get(host + p.preview_url);
      assert.equal(file.status(), 200);
      assert.equal(file.headers()['content-type'], 'image/png');
      assert.equal((await file.body()).readUInt32BE(16), index + 1);
      assert.equal(p.pixel_width, index + 1);
    }

    await frame.evaluate((xml) => send({ event: 'autosave', xml }), draft);
    await page.locator('#status').filter({ hasText: '未保存' }).waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    const waitForDraft = async (text) =>
      page.waitForFunction(
        (search) =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open('tasklog-diagram-drafts');
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
              const db = req.result;
              const read = db.transaction('drafts', 'readonly').objectStore('drafts').getAll();
              read.onsuccess = () => {
                db.close();
                resolve(read.result.some((row) => row.xml === search));
              };
            };
          }),
        text
      );
    await waitForDraft(draft);
    page.once('dialog', (d) => d.dismiss());
    await frame.evaluate(() => send({ event: 'exit', modified: true }));
    await page.locator('iframe').waitFor();
    const second = await context.newPage();
    second.setDefaultTimeout(12500);
    second.on('pageerror', (err) => errors.push(err.message));
    const editorPage = host + '/api/diagrams/' + id + '/drawio-editor';
    await second.goto(editorPage);
    const restore = second.locator('#recovery').getByText('同意してこのXMLを復元');
    await restore.waitFor();
    assert.equal(contacts.length, 2);
    assert.equal(await second.locator('iframe').count(), 0);
    const stale = await context.newPage();
    await stale.goto(editorPage);
    const remove = stale.locator('#recovery').getByText('退避データを削除');
    await remove.waitFor();
    await restore.click();
    const resumed = await session(second);
    assert.equal(await resumed.evaluate(() => window.posts[0].xml), draft);
    // A new edit in the first tab must survive successful recovery of the older snapshot in the second.
    await frame.evaluate((xml) => send({ event: 'autosave', xml }), newer);
    await waitForDraft(newer);
    stale.once('dialog', (dialog) => dialog.accept());
    await remove.click();
    await stale.locator('#status').filter({ hasText: '別のタブで変更' }).waitFor();
    assert.ok(await remove.isVisible());
    await stale.close();
    await waitForDraft(newer);
    await resumed.evaluate((xml) => send({ event: 'save', xml, exit: true }), draft);
    await second.locator('[data-external-editor]').waitFor();
    assert.equal((await lookup()).diagram.head, 4);
    await second.goto(editorPage);
    await second.locator('#recovery').getByText('最新版とは異なる', { exact: false }).waitFor();
    assert.equal(await restore.count(), 0);
    assert.equal(contacts.length, 3);
    await second.close();
    page.once('dialog', (d) => d.accept());
    await frame.evaluate(() => send({ event: 'exit', modified: true }));
    await page.locator('[data-external-editor]').waitFor();
    assert.equal((await lookup()).diagram.head, 4);

    // Conversion must persist an immediately reloadable, independent scene, not just a reserved blank diagram.
    const decorated = graph
      .replace('vertex="1"', 'vertex="1" style="rounded=1"')
      .replace(
        '</root>',
        '<mxCell id="link" parent="1" edge="1" source="x" style="startArrow=diamond;startFill=0;endArrow=block;">' +
          '<mxGeometry><mxPoint as="targetPoint" x="260" y="40"/></mxGeometry></mxCell></root>'
      );
    const compressed = deflateRawSync(encodeURIComponent(decorated)).toString('base64');
    const pending =
      '<mxfile><diagram id="a" name="受付">' +
      compressed +
      '</diagram><diagram id="b" name="確認">' +
      graph.replace('vertex="1"', 'vertex="1" style="shape=mxgraph.custom.box"') +
      '</diagram><diagram id="c" name="完了">' +
      graph +
      '</diagram></mxfile>';
    await page.goto(host + '/diagrams');
    await upload(page.locator('#diagram-open-file'), 'conversion.xml', pending);
    await page.locator('[data-converted] img').waitFor();
    const notes = page.locator('.drawio-notes');
    assert.match(await notes.innerText(), /図形を長方形に変更 1件/);
    assert.doesNotMatch(await notes.innerText(), /矢印|角丸|セルID/);
    await notes.locator('summary').click();
    await notes.locator('dd').filter({ hasText: 'ページID b' }).filter({ hasText: 'セルID x' }).waitFor();
    await picker.setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: pngWithXml() });
    await page.locator('[data-original] img').waitFor();
    assert.ok(await page.locator('[data-convert]').isDisabled());
    await page.locator('[data-page]').selectOption('1');
    assert.ok(await page.locator('[data-original]').isHidden());
    await page.locator('[data-page]').selectOption('0');
    await page.locator('[data-original] img').waitFor();
    await page.locator('[data-remove]').click();

    // Only the converted copy fails. Retrying must reuse the already published original.
    const reservations = [];
    const reserve = async (route) => {
      const request = route.request();
      if (request.method() !== 'POST') return route.continue();
      const { format } = request.postDataJSON();
      reservations.push(format);
      if (format === 'scene' && reservations.length === 2) {
        return route.fulfill({ status: 503, json: { error: '再試行してください。' } });
      }
      return route.continue();
    };
    await page.route(host + '/api/diagrams', reserve);
    await page.locator('[data-convert]').click();
    await page.locator('.diagram-import > [role=alert]').filter({ hasText: '原本は保存済みです' }).waitFor();
    assert.ok(await page.locator('[data-pick]').isDisabled());
    assert.ok(await page.getByRole('button', { name: '保存済みの原本を開く' }).isEnabled());
    await page.locator('[data-convert]').click();
    await page.locator('[data-editor]').waitFor();
    await page.unroute(host + '/api/diagrams', reserve);
    assert.deepEqual(reservations, ['drawio', 'scene', 'scene']);
    const copyId = page.url().split('/').at(-2);
    const copy = await (await context.request.get(host + '/api/diagrams/' + copyId)).json();
    assert.equal(copy.diagram.format, 'scene');
    assert.equal(copy.diagram.head, 1);
    assert.equal(copy.pages.length, 3);
    const scene = await (await context.request.get(host + copy.revision.source_url)).json();
    assert.deepEqual(
      scene.pages.map((p) => p.name),
      ['受付', '確認', '完了']
    );
    assert.equal(scene.pages[0].elements[0].style.cornerRadius, 12);
    assert.deepEqual(scene.pages[0].elements[1].style, { startArrow: 'diamond', startFill: false, endArrow: 'block' });
    const list = await (await context.request.get(host + '/api/diagrams?format=drawio')).json();
    const original = list.items.find((row) => row.title === 'conversion');
    assert.notEqual(original.id, copyId);
    const originalDetail = await (await context.request.get(host + '/api/diagrams/' + original.id)).json();
    const source = await (await context.request.get(host + originalDetail.revision.source_url)).body();
    assert(source.equals(Buffer.from(pending)));
    const manifest = await (await context.request.get(host + originalDetail.revision.manifest_url)).json();
    assert.deepEqual(
      manifest.import.pages.map((p) => p.pageId),
      scene.pages.map((p) => p.id)
    );
    assert.equal(contacts.length, 3);
    await page.reload();
    await page.locator('[data-editor]').waitFor();
    await page.getByRole('button', { name: '受付', exact: true }).click();
    assert.equal(await page.getByLabel('角丸の半径', { exact: true }).inputValue(), '12');
    await page.locator('.tld-layer').getByRole('button', { name: 'コネクタ', exact: true }).click();
    assert.equal(await page.getByRole('combobox', { name: '始点の矢印' }).inputValue(), 'diamond');
    assert.equal(await page.getByRole('combobox', { name: '終点の矢印' }).inputValue(), 'block');
    // Turning the deployment opt-in off blocks the dedicated route, without removing file exchange.
    await page.goto(editorPage);
    await page.locator('#start:enabled').waitFor();
    await mf.setOptions(worker(false));
    host = (await mf.ready).origin;
    await page.locator('#start').click();
    await page.locator('#status').filter({ hasText: '利用できません' }).waitFor();
    assert.equal(contacts.length, 3);
    assert.equal((await context.request.get(host + '/api/diagrams/' + id + '/drawio-editor')).status(), 404);
    await page.goto(host + '/diagrams/' + id);
    await page.locator('[data-reupload]').click();
    assert.equal(await page.locator('[data-external-editor]').count(), 0);
    await upload(page.locator('[data-drawio-files] input[accept=".drawio,.xml"]'), 'local.xml', initial);
    await page.locator('[data-converted] img').waitFor();
    await page.locator('[data-submit]').click();
    await page.locator('[data-drawio-files] section').waitFor({ state: 'detached' });
    const local = await lookup();
    assert.equal(local.diagram.head, 5);
    assert.equal(local.drawio_editor, undefined);
    assert.deepEqual(local.pages, []);
    assert.equal(contacts.length, 3);
    assert.deepEqual(errors, []);
    assert.deepEqual(missed, []);
    console.log(
      'PASS: exact import, XML + stripped PNG re-upload, consent, synthetic multi-page save, recovery, conflict, discard and persisted conversion'
    );
  } catch (e) {
    console.log('at', page.url(), (await page.locator('body').innerText()).slice(-500));
    throw e;
  }
} finally {
  await browser?.close();
  await mf.dispose();
}
