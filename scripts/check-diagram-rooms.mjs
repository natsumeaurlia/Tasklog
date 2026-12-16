// Run after a TASKLOG_DIAGRAM_ROOM_WORKER=tasklog-diagram-rooms bun run build. No remote resources are contacted.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { parse as parseConfig } from 'jsonc-parser';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import * as Y from 'yjs';
import { SYNC, UPDATE, newRoomDocument, packFrame, unpackFrame, readRoomScene, writeRoomScene } from '../spec/diagrams/collaboration.ts';

const browserLatency = process.argv.includes('--browser-latency');
const browserMode = process.argv.includes('--browser') || browserLatency;
const app = JSON.parse(readFileSync('dist/ssr/wrangler.json', 'utf8'));
const room = parseConfig(readFileSync('workers/diagram-rooms/wrangler.jsonc', 'utf8'));
assert.deepEqual(app.durable_objects?.bindings, [{ name: 'DIAGRAM_ROOMS', class_name: 'DiagramRoom', script_name: room.name }]);
assert.deepEqual(room.migrations[0].new_sqlite_classes, ['DiagramRoom']);
assert.equal(room.workers_dev, false);
assert.equal(room.preview_urls, false);
// Match the deployed room's nodejs_compat binding instead of Bun's browser stubs.
const source = execFileSync('bun', ['build', 'server/diagrams/room.ts', '--target=browser', '--external=node:*'], {
  encoding: 'utf8',
  maxBuffer: 8 * 1024 * 1024,
});
const common = {
  modules: true,
  compatibilityDate: app.compatibility_date,
  compatibilityFlags: app.compatibility_flags,
  d1Databases: { DB: 'local-diagram-db' },
  r2Buckets: { STORAGE: 'local-diagram-storage' },
};
const mf = new Miniflare(
  convertV4MiniflareOptions({
    cf: false,
    host: '127.0.0.1',
    port: 0,
    workers: [
      {
        ...common,
        name: 'tasklog',
        ...(browserMode
          ? {
              assets: {
                directory: 'dist/client',
                binding: 'ASSETS',
                run_worker_first: true,
                routerConfig: { has_user_worker: true },
                assetConfig: { not_found_handling: 'single-page-application' },
              },
            }
          : {}),
        modulesRoot: 'dist/ssr',
        modules: [
          'index.js',
          ...readdirSync('dist/ssr/assets')
            .filter((file) => file.endsWith('.js'))
            .map((file) => 'assets/' + file),
        ].map((path) => ({ type: 'ESModule', path: 'dist/ssr/' + path })),
        bindings: { ...app.vars, DIAGRAMS_MODE: 'room', DIAGRAMS_REALTIME: '1' },
        durableObjects: { DIAGRAM_ROOMS: { className: 'DiagramRoom', scriptName: room.name, useSQLite: true } },
      },
      { ...common, name: room.name, script: source, durableObjects: { DIAGRAM_ROOMS: { className: 'DiagramRoom', useSQLite: true } } },
    ],
  })
);

const cookies = [];
const latency = process.argv.includes('--latency');
const countArgument = process.argv.find((argument) => argument.startsWith('--clients='));
const count = Number(countArgument?.split('=')[1] ?? 20);
assert.ok(
  [2, 5, 20].includes(count) && (latency || browserLatency || count === 20),
  'Use --latency or --browser-latency with --clients=2, --clients=5 or --clients=20'
);
const origin = 'https://tasklog.local';
const endpoint = origin + '/api/diagrams/d_local/room';
async function seed(db) {
  // Apply the same SQLite schema as the app without relying on D1.exec's line splitting.
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync('db/migrations')
    .filter((file) => file.endsWith('.sql'))
    .sort())
    sql.exec(readFileSync('db/migrations/' + file, 'utf8'));
  const statements = sql
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT IN (SELECT name FROM pragma_table_list WHERE type='shadow') AND sql IS NOT NULL ORDER BY type='table' DESC, rowid"
    )
    .all();
  sql.close();
  for (let i = 0; i < statements.length; i += 25) await db.batch(statements.slice(i, i + 25).map((row) => db.prepare(row.sql)));
  await db.prepare('INSERT INTO org_settings(id) VALUES(1)').run();
  for (let id = 1; id <= count; id++) {
    const token = crypto.randomUUID();
    cookies.push('tasklog_session=' + token);
    await db.batch([
      db
        .prepare("INSERT INTO users(id,user_id,name,email,password_hash) VALUES(?,?,?,?,'')")
        .bind(id, 'user' + id, 'User ' + id, 'test' + id + '@example.invalid'),
      db
        .prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,'2999-01-01 00:00:00')")
        .bind(crypto.createHash('sha256').update(token).digest('hex'), id),
    ]);
  }
  await db.batch([
    db.prepare("INSERT INTO diagram_spaces(id,kind,name,owner_id) VALUES('s_test','team','Room',1)"),
    db.prepare("INSERT INTO diagram_members(space_id,user_id,role) SELECT 's_test',id,'editor' FROM users WHERE id>1"),
    db.prepare("INSERT INTO diagrams(id,space_id,title,format,write_mode,created_by) VALUES('d_local','s_test','Room','scene','room',1)"),
  ]);
}

const request = (index) => mf.dispatchFetch(endpoint, { headers: { Origin: origin, Upgrade: 'websocket', Cookie: cookies[index] } });
async function changeDiagram(method, suffix, body) {
  const response = await mf.dispatchFetch(origin + '/api/diagrams/d_local' + suffix, {
    method,
    headers: { Origin: origin, Cookie: cookies[0], 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error('Expected a diagram change, got ' + response.status + ': ' + (await response.text()).slice(0, 250));
  return response.json();
}

async function open(index, epoch = 1) {
  const response = await request(index);
  if (response.status !== 101)
    throw new Error('Expected a websocket, got ' + response.status + ': ' + (await response.text()).slice(0, 250));
  const socket = response.webSocket;
  const queued = [];
  const listeners = new Map();
  const doc = newRoomDocument();
  socket.accept();
  socket.addEventListener('message', (event) => {
    const message = typeof event.data === 'string' ? JSON.parse(event.data) : unpackFrame(event.data);
    const type = message.type ?? message.kind;
    if (type === 'members') return;
    if (type === SYNC || type === UPDATE) Y.applyUpdate(doc, message.bytes);
    if (latency && type === UPDATE) message.appliedAt = performance.now();
    const callback = listeners.get(type);
    if (callback) {
      listeners.delete(type);
      callback(message);
    } else queued.push({ type, message });
  });
  function wait(type, timeoutMs = 10000) {
    const index = queued.findIndex((event) => event.type === type);
    if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0].message);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('Timed out: ' + type + ', queued: ' + queued.map((e) => e.type).join(','))),
        timeoutMs
      );
      listeners.set(type, (value) => {
        clearTimeout(timeout);
        resolve(value);
      });
    });
  }
  socket.send(JSON.stringify({ type: 'hello', clientId: crypto.randomUUID(), epoch, protocol: 1, lastSeq: 0 }));
  const ready = await wait('ready');
  assert.equal(ready.actor, index + 1);
  assert.equal(ready.epoch, epoch);
  socket.send(packFrame(SYNC, { epoch, seq: 0 }, Y.encodeStateVector(doc)));
  const sync = await wait(SYNC);
  return { doc, socket, wait, epoch, seq: sync.header.seq };
}

function addNote(client, number) {
  const scene = readRoomScene(client.doc);
  const before = Y.encodeStateVector(client.doc);
  scene.pages[0].elements.push({ kind: 'note', id: 'e_' + number, box: [number * 10, 0, 40, 20], text: '確認' + number });
  writeRoomScene(client.doc, scene);
  const opId = crypto.randomUUID();
  const data = packFrame(UPDATE, { epoch: client.epoch, seq: client.seq, opId }, Y.encodeStateAsUpdate(client.doc, before));
  const sentAt = performance.now();
  client.socket.send(data);
  return { opId, data, sentAt };
}

const percentile95 = (samples) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];

async function measureRoomTransport() {
  const clients = await Promise.all(Array.from({ length: count }, (_, index) => open(index)));
  const senderAck = [];
  const peerApplied = [];
  const slowestPeer = [];
  const warmup = 10;
  const sampleCount = 60;
  try {
    for (let step = 0; step < warmup + sampleCount; step++) {
      // Rotate the sender. Match both the sender's committed ACK and every peer's
      // applied update to this sequence; do not measure from an already drained queue.
      const sender = clients[step % count];
      const peers = clients.filter((client) => client !== sender);
      sender.seq = step;
      const ack = sender.wait('ack');
      const received = Promise.all(peers.map((peer) => peer.wait(UPDATE)));
      const { sentAt } = addNote(sender, step + 1);
      const [accepted, applied] = await Promise.all([ack.then((event) => ({ event, elapsed: performance.now() - sentAt })), received]);
      assert.equal(accepted.event.seq, step + 1);
      assert.ok(applied.every((event) => event.header.seq === accepted.event.seq));
      if (step < warmup) continue;
      const peerTimes = applied.map((event) => event.appliedAt - sentAt);
      assert.ok(peerTimes.every((duration) => Number.isFinite(duration) && duration >= 0));
      senderAck.push(accepted.elapsed);
      peerApplied.push(...peerTimes);
      slowestPeer.push(Math.max(...peerTimes));
    }
    assert.ok(clients.every((client) => readRoomScene(client.doc).pages[0].elements.length === warmup + sampleCount));
    const round = (number) => Number(number.toFixed(2));
    console.log(
      JSON.stringify({
        environment: 'local-miniflare',
        clients: count,
        warmup_operations: warmup,
        measured_operations: sampleCount,
        peer_samples: peerApplied.length,
        sender_ack_p95_ms: round(percentile95(senderAck)),
        peer_model_applied_p95_ms: round(percentile95(peerApplied)),
        slowest_peer_per_op_p95_ms: round(percentile95(slowestPeer)),
        browser_paint_and_remote_rtt_measured: false,
      })
    );
  } finally {
    for (const { socket } of clients) if (socket.readyState === 1) socket.close();
  }
}

async function measureRoomBrowser() {
  const module = process.env.TASKLOG_PLAYWRIGHT_MODULE;
  const executablePath = process.env.TASKLOG_BROWSER_BIN;
  assert.ok(module && executablePath, 'Pass TASKLOG_PLAYWRIGHT_MODULE and TASKLOG_BROWSER_BIN to run the browser benchmark');
  const { chromium } = createRequire(import.meta.url)(module);
  const base = new URL(await mf.ready).origin;
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking', '--disable-sync'] });
  const labelName = '図形の文字を編集';
  const warmup = 10;
  const sampleCount = 60;
  let seed;
  try {
    seed = await open(0);
    // Seed one accepted note before measuring revisions of that note. Creating
    // and focusing a new shape is intentionally outside the timed operation.
    const model = readRoomScene(seed.doc);
    const before = Y.encodeStateVector(seed.doc);
    model.pages[0].elements.push({ kind: 'note', id: 'e_browser_seed', box: [120, 100, 180, 80], text: 'SYNC00' });
    writeRoomScene(seed.doc, model);
    const firstAck = seed.wait('ack');
    seed.socket.send(
      packFrame(UPDATE, { epoch: seed.epoch, seq: seed.seq, opId: crypto.randomUUID() }, Y.encodeStateAsUpdate(seed.doc, before))
    );
    assert.equal((await firstAck).type, 'ack');
    const pages = [];
    const observed = [];
    for (let i = 0; i < count; i++) {
      const context = await browser.newContext({ viewport: { width: 960, height: 640 }, serviceWorkers: 'block' });
      await context.route('**/*', (route) => (new URL(route.request().url()).origin === base ? route.continue() : route.abort()));
      await context.addCookies([{ name: 'tasklog_session', value: cookies[i].slice('tasklog_session='.length), url: base }]);
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      const log = new Map();
      observed.push(log);
      await page.exposeFunction('roomBenchReport', (kind, label, time) => {
        const list = log.get(label) ?? {};
        list[kind] ??= time;
        log.set(label, list);
      });
      await page.addInitScript((targetLabel) => {
        const now = () => performance.timeOrigin + performance.now();
        const report = (kind, label) => {
          if (/^SYNC[0-9]{2}$/.test(label)) void window.roomBenchReport(kind, label, now());
        };
        addEventListener(
          'keydown',
          (event) => {
            if (event.key === 'Enter' && event.target?.getAttribute('aria-label') === targetLabel) report('committed', event.target.value);
          },
          true
        );
        const paint = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'fillText').value;
        const seen = new Set();
        CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
          const result = paint.call(this, text, ...args);
          if (this.canvas.classList.contains('tld-still') && /^SYNC[0-9]{2}$/.test(text) && !seen.has(text)) {
            seen.add(text);
            report('canvas', text);
          }
          return result;
        };
      }, labelName);
      pages.push(page);
    }
    for (let index = 0; index < pages.length; index += 5)
      await Promise.all(
        pages.slice(index, index + 5).map(async (page) => {
          await page.goto(base + '/diagrams/d_local/edit');
          await page.getByText('同期済み', { exact: true }).waitFor();
        })
      );
    async function awaitPaint(value, index) {
      const start = performance.now();
      while (!observed[index].get(value)?.canvas) {
        if (performance.now() - start >= 12_000) throw new Error('Canvas update did not arrive in client ' + (index + 1));
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      return observed[index].get(value).canvas;
    }
    await Promise.all(pages.map((_, i) => awaitPaint('SYNC00', i)));
    seed.socket.close();
    const peerCanvas = [];
    const slowest = [];
    for (let step = 1; step <= warmup + sampleCount; step++) {
      const id = step % count;
      const author = pages[id];
      await author.bringToFront();
      const stage = author.locator('.tld-stage');
      await stage.focus();
      await stage.press('ControlOrMeta+a');
      await stage.press('Enter');
      const value = 'SYNC' + String(step).padStart(2, '0');
      const field = author.getByRole('textbox', { name: labelName });
      await field.fill(value);
      await field.press('Enter');
      const samples = await Promise.all(pages.map((_, index) => awaitPaint(value, index)));
      const start = observed[id].get(value)?.committed;
      assert.equal(typeof start, 'number');
      if (step <= warmup) continue;
      const times = samples.flatMap((time, index) => (index === id ? [] : [time - start]));
      assert.ok(times.every((time) => Number.isFinite(time) && time >= 0));
      peerCanvas.push(...times);
      slowest.push(Math.max(...times));
    }
    const editor = pages[0];
    const response = editor.waitForResponse((item) => new URL(item.url()).pathname === '/api/diagrams/d_local/preview' && item.ok());
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await response;
    const detail = await (await pages.at(-1).request.get(base + '/api/diagrams/d_local')).json();
    const source = await (await pages.at(-1).request.get(base + detail.revision.source_url)).json();
    assert.equal(source.pages[0].elements.length, 1);
    assert.equal(source.pages[0].elements[0].text, 'SYNC' + (warmup + sampleCount));
    console.log(
      JSON.stringify({
        environment: 'loopback Chrome and Miniflare',
        chromium: browser.version(),
        clients: count,
        warmup_operations: warmup,
        measured_operations: sampleCount,
        peer_samples: peerCanvas.length,
        peer_canvas_draw_call_p95_ms: +percentile95(peerCanvas).toFixed(2),
        slowest_peer_draw_call_per_op_p95_ms: +percentile95(slowest).toFixed(2),
        final_d1_r2_readback: true,
        compositor_presentation_and_remote_rtt_measured: false,
      })
    );
  } finally {
    if (seed?.socket.readyState === 1) seed.socket.close();
    await browser.close();
  }
}

async function checkSingleAutosave(page, base) {
  const created = await page.request.post(base + '/api/diagrams', {
    headers: { Origin: base, 'Idempotency-Key': crypto.randomUUID() },
    data: { personal: true, title: '自動保存', format: 'scene', write_mode: 'single' },
  });
  assert.equal(created.status(), 201);
  const { diagram } = await created.json();
  const path = base + '/api/diagrams/' + diagram.id;
  await page.goto(base + '/diagrams/' + diagram.id + '/edit');
  const stage = page.locator('.tld-stage');
  await stage.waitFor();
  const keys = [];
  const uploads = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().startsWith(path + '/blobs?')) uploads.push(request.url());
  });
  const first = Promise.withResolvers();
  const resume = Promise.withResolvers();
  await page.route(path + '/revisions', async (route) => {
    const headers = route.request().headers();
    keys.push(headers['idempotency-key']);
    if (keys.length > 1) return route.continue();
    // The server commits, but the client never receives the first response.
    const response = await route.fetch();
    first.resolve(response);
    await resume.promise;
    await route.abort('failed');
  });
  const edit = async (text) => {
    await stage.focus();
    await stage.press('n');
    await stage.press('Enter');
    const input = page.getByRole('textbox', { name: '図形の文字を編集' });
    await input.fill(text);
    await input.press('Enter');
  };
  await edit('先の変更');
  try {
    const response = await Promise.race([
      first.promise,
      page.waitForTimeout(5000).then(() => {
        throw new Error('autosave did not start');
      }),
    ]);
    assert.equal(response.status(), 201);
    await edit('保存中の変更');
  } finally {
    resume.resolve();
  }
  await page.getByText('同期済み · 版2', { exact: true }).waitFor({ timeout: 10000 });
  assert.deepEqual(uploads, []);
  assert.equal(keys.length, 3);
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
  const detail = await (await page.request.get(path)).json();
  assert.equal(detail.revision.rev, 2);
  const scene = await (await page.request.get(base + detail.revision.source_url)).json();
  assert.deepEqual(
    scene.pages[0].elements.map((item) => item.text),
    ['先の変更', '保存中の変更']
  );
  await page.reload();
  await page.getByText('保存中の変更', { exact: true }).first().waitFor();
  console.log('PASS: single autosave retried a lost response, kept in-flight changes and saved exactly two revisions');
  await page.unroute(path + '/revisions');
  await checkLocalDrafts(page, path);
  await checkReservationRetry(page, base);
}

async function checkReservationRetry(page, base) {
  await page.goto(base + '/diagrams');
  const path = base + '/api/diagrams';
  const attempts = [];
  await page.route(path, async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    attempts.push({ key: request.headers()['idempotency-key'], data: request.postDataJSON() });
    if (attempts.length > 1) return route.continue();
    assert.equal((await route.fetch()).status(), 201);
    await route.abort('failed');
  });
  await page.locator('button[name="new"]').click({ timeout: 8000 });
  const title = page.getByRole('textbox', { name: '図の名前' });
  await title.fill('最初の予約名');
  const notice = page.locator('.diagram-notice');
  await notice.filter({ hasText: '再試行' }).waitFor({ timeout: 10000 });
  await title.fill('予約後の変更');
  await notice.filter({ hasText: '同期済み' }).waitFor({ timeout: 10000 });
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].key);
  assert.equal(attempts[0].data.title, '最初の予約名');
  assert.deepEqual(attempts[0], attempts[1]);
  const id = new URL(page.url()).pathname.split('/')[2];
  assert.ok(id);
  const stored = await (await page.request.get(path + '/' + id)).json();
  assert.equal(stored.diagram.title, '予約後の変更');
  assert.equal(stored.diagram.head, 1);
  await page.unroute(path);
  console.log('PASS: a lost reservation retries the original key and payload, then commits the edited title once');
}

async function checkLocalDrafts(page, path) {
  const commits = path + '/revisions';
  const title = page.getByRole('textbox', { name: '図の名前' });
  const status = (text) => page.locator('.diagram-notice').filter({ hasText: text }).waitFor({ timeout: 10000 });
  const store = async () => (await page.request.get(path)).json();
  const lost = [];
  await page.route(commits, async (route) => {
    lost.push(route.request().headers()['idempotency-key']);
    if (lost.length > 1) return route.continue();
    assert.equal((await route.fetch()).status(), 201);
    await route.abort('failed');
  });
  await title.fill('応答が消えた保存');
  await status('再試行');
  await page.reload();
  await status('同期済み');
  assert.equal(await title.inputValue(), '応答が消えた保存');
  assert.equal((await store()).revision.rev, 3);
  assert.equal(lost.length, 2);
  assert.equal(lost[0], lost[1]);
  await page.unroute(commits);
  console.log('PASS: reload reconciles a lost commit receipt without duplicating or locking the revision');

  await page.route(commits, (route) => route.abort('failed'));
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    canvas.getContext('2d').fillRect(0, 0, 64, 64);
    return canvas.toDataURL().split(',')[1];
  });
  await page.locator('input.tld-upload').setInputFiles({ name: '下書き.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await status('再試行');
  await page.reload();
  await status('再試行');
  await page.getByText('書き出し', { exact: true }).click();
  const download = page.waitForEvent('download', { timeout: 8000 });
  await page.locator('[data-png]').click();
  assert.equal(await (await download).failure(), null);
  await page.unroute(commits);
  await page.locator('[data-save]').click();
  await status('同期済み · 版4');
  assert.equal((await store()).revision.rev, 4);
  console.log('PASS: a staged image survives reload, renders a PNG offline and commits with its draft');

  // Both tabs share IndexedDB, but only the second one can publish this revision.
  const next = await page.context().newPage();
  try {
    await next.goto(page.url());
    await next.locator('.tld-stage').waitFor();
    await page.route(commits, (route) => route.abort('failed'));
    await title.fill('先のタブだけの下書き');
    await status('再試行');
    await next.getByRole('textbox', { name: '図の名前' }).fill('別のタブが保存した図');
    await next.getByText('同期済み · 版5', { exact: true }).waitFor({ timeout: 10000 });
    await page.unroute(commits);
    await page.locator('[data-save]').click();
    await page.getByRole('button', { name: '下書きを破棄して最新版を編集' }).waitFor({ timeout: 8000 });
    await page.reload();
    await page.getByText('端末の下書き', { exact: true }).click({ timeout: 8000 });
    await page.getByText('先のタブだけの下書き', { exact: true }).waitFor();
    assert.equal(await title.inputValue(), '別のタブが保存した図');
    assert.equal(await title.isEditable(), true);
    assert.equal(await page.locator('[data-save]').isEnabled(), true);
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('.diagram-drafts').getByRole('button', { name: '破棄', exact: true }).click();
    await page.locator('.diagram-drafts').waitFor({ state: 'detached', timeout: 3000 });
    await title.fill('最新版で編集を再開');
    await status('同期済み · 版6');
    assert.equal((await store()).diagram.title, '最新版で編集を再開');
    console.log('PASS: separate tabs keep conflicting drafts and the latest revision stays editable after reload');
  } finally {
    await next.close();
  }
}

async function checkNavigationAndRetry(page, base) {
  const url = base + '/api/diagrams/d_local';
  const intercepted = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(url, async (route) => {
    if (route.request().method() === 'GET') {
      intercepted.resolve();
      await release.promise;
    }
    await route.continue();
  });
  const title = page.getByRole('textbox', { name: '図の名前' });
  await title.fill('画面移動前の名前');
  await page.locator('a.diagram-back').click({ timeout: 5000 });
  let patched;
  try {
    await Promise.race([
      intercepted.promise,
      page.waitForTimeout(5000).then(() => {
        throw new Error('missing title preflight');
      }),
    ]);
    assert.equal(await title.count(), 1);
    patched = page.waitForResponse((response) => response.url() === url && response.request().method() === 'PATCH', { timeout: 8000 });
  } finally {
    release.resolve();
  }
  assert.ok((await patched).ok());
  await page.waitForURL(base + '/diagrams/d_local');
  await page.getByRole('link', { name: '作図ボード', exact: true }).and(page.locator('.diagram-back')).click({ timeout: 6000 });
  await page.locator('.diagram-board').waitFor({ timeout: 6000 });
  await page.unroute(url);
  assert.equal((await (await page.request.get(url)).json()).diagram.title, '画面移動前の名前');
  console.log('PASS: a delayed title preflight completes before SPA navigation disposes the editor');

  const scene = {
    schema: 1,
    pages: [
      {
        id: 'p_1',
        name: 'ページ',
        elements: [{ kind: 'rect', id: 'e_1', box: [0, 0, 60, 60], text: '修正前', icon: 'mdi:tasklog-missing-icon' }],
      },
    ],
  };
  await page
    .locator('#diagram-open-file')
    .setInputFiles({ name: 'アイコン検証.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(scene)) });
  const stage = page.locator('.tld-stage');
  await stage.waitFor();
  await page.locator('[data-save]').click();
  await page.locator('.diagram-notice').filter({ hasText: '未対応のアイコン' }).waitFor({ timeout: 8000 });
  await stage.press('ControlOrMeta+a');
  await page.getByRole('button', { name: 'アイコンを外す', exact: true }).click();
  await page.locator('[data-save]').click();
  await page.getByText('同期済み · 版1', { exact: true }).waitFor({ timeout: 10000 });
  const current = new URL(page.url()).pathname.split('/')[2];
  const saved = await (await page.request.get(base + '/api/diagrams/' + current)).json();
  const source = await (await page.request.get(base + saved.revision.source_url)).json();
  assert.equal(saved.diagram.title, 'アイコン検証');
  assert.equal(source.pages[0].elements[0].icon, undefined);
  assert.equal(source.pages[0].elements[0].text, '修正前');
  console.log('PASS: removing an unavailable icon replaces a snapshot that was never submitted');
}

async function checkRoomBrowser() {
  // No browser runtime is installed by this test. The caller selects an existing isolated test browser.
  const module = process.env.TASKLOG_PLAYWRIGHT_MODULE;
  const executablePath = process.env.TASKLOG_BROWSER_BIN;
  assert.ok(module && executablePath, 'Pass TASKLOG_PLAYWRIGHT_MODULE and TASKLOG_BROWSER_BIN to run the local browser smoke');
  const { chromium } = createRequire(import.meta.url)(module);
  const base = new URL(await mf.ready).origin;
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking', '--disable-sync'] });
  try {
    const writes = [];
    const pages = [];
    for (let i = 0; i < 2; i++) {
      const context = await browser.newContext();
      await context.route('**/*', (route) => (new URL(route.request().url()).origin === base ? route.continue() : route.abort()));
      await context.addCookies([{ name: 'tasklog_session', value: cookies[i].slice('tasklog_session='.length), url: base }]);
      const page = await context.newPage();
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/diagrams/d_local/preview') writes.push(i);
      });
      pages.push(page);
      await page.goto(base + '/diagrams/d_local/edit');
      await page.getByText('同期済み', { exact: true }).waitFor();
    }
    const [editor, peer] = pages;
    const stage = editor.locator('.tld-stage');
    await stage.focus();
    await stage.press('n');
    await stage.press('Enter');
    const label = editor.getByRole('textbox', { name: '図形の文字を編集' });
    await label.fill('確定した版');
    await label.press('Enter');
    await peer.getByText('確定した版', { exact: true }).first().waitFor();
    const response = editor.waitForResponse((item) => new URL(item.url()).pathname === '/api/diagrams/d_local/preview' && item.ok());
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await response;
    const detail = await (await peer.request.get(base + '/api/diagrams/d_local')).json();
    assert.equal(detail.revision.rev, 1);
    assert.equal(detail.revision.preview_pending, false);
    assert.ok(detail.revision.room_seq >= 1);
    const png = await peer.request.get(base + detail.pages[0].preview_url);
    assert.equal(png.headers()['content-type'], 'image/png');
    const source = await (await peer.request.get(base + detail.revision.source_url)).json();
    assert.equal(source.pages[0].elements[0].text, '確定した版');
    assert.deepEqual(writes, [0]);
    // Follow only after revision 1. A committed update is visible to the
    // subscriber in the app, without changing the shared diagram or sending mail.
    await peer.goto(base + '/diagrams/d_local');
    await peer.getByRole('button', { name: '更新を購読', exact: true }).click();
    await peer.getByRole('button', { name: '購読中', pressed: true }).waitFor();
    let unpause;
    const gate = new Promise((resolve) => {
      unpause = resolve;
    });
    await editor.route('**/api/diagrams/d_local/preview', async (route) => {
      if (route.request().method() === 'POST') await gate;
      return route.continue();
    });
    try {
      await stage.focus();
      await stage.press('ControlOrMeta+a');
      await stage.press('Enter');
      await label.fill('次の確定版');
      await label.press('Enter');
      const nextImage = editor.waitForResponse((item) => new URL(item.url()).pathname === '/api/diagrams/d_local/preview' && item.ok());
      await editor.getByRole('button', { name: '保存', exact: true }).click();
      await editor.getByText('版2を保存しました', { exact: true }).waitFor();
      const pending = await (await peer.request.get(base + '/api/diagrams/d_local')).json();
      assert.equal(pending.revision.rev, 2);
      assert.equal(pending.revision.preview_pending, true);
      assert.equal(pending.pages[0].preview_url, null);
      assert.deepEqual(pending.pages[0].previous_preview, { rev: 1, url: detail.pages[0].preview_url });
      const pinned = await (await peer.request.get(base + '/api/diagrams/d_local?rev=2')).json();
      assert.equal(pinned.pages[0].previous_preview, undefined);
      const embeds = await (
        await peer.request.post(base + '/api/diagrams/resolve', { data: { items: [{ id: 'd_local' }, { id: 'd_local', rev: 2 }] } })
      ).json();
      assert.equal(embeds.items[0].rev, 2);
      assert.equal(embeds.items[0].preview_revision, 1);
      assert.equal(embeds.items[0].preview_url, detail.pages[0].preview_url);
      assert.deepEqual(embeds.items[0].world_bounds, detail.pages[0].world_bounds);
      assert.equal(embeds.items[0].pixel_width, detail.pages[0].pixel_width);
      assert.equal(embeds.items[0].pixel_height, detail.pages[0].pixel_height);
      assert.equal(embeds.items[1].preview_url, null);
      assert.equal(embeds.items[1].preview_revision, undefined);
      await peer.goto(base + '/diagrams/d_local');
      await peer.getByText('最新の版の画像を準備中。表示は版1です。', { exact: true }).waitFor();
      unpause();
      await nextImage;
      await peer.goto(base + '/diagrams');
      await peer.getByText('購読中の更新', { exact: true }).click();
      const unread = peer.getByRole('link', { name: 'Room（未読 1 版）', exact: true });
      await unread.waitFor();
      assert.equal(await unread.getAttribute('href'), '/diagrams/d_local?rev=2');
      await peer.getByRole('button', { name: '版2まで既読', exact: true }).click();
      await peer.getByText('未読の更新はありません。', { exact: false }).waitFor();
    } finally {
      unpause();
    }
    await peer.goto(base + '/diagrams/d_local?rev=2');
    await peer.getByText('その他', { exact: true }).click();
    await peer.getByRole('button', { name: '複製', exact: true }).click();
    const copyDialog = peer.getByRole('dialog');
    await copyDialog.getByLabel('複製先', { exact: true }).selectOption('s_test');
    await copyDialog.getByRole('button', { name: '複製する', exact: true }).click();
    await peer.waitForURL((url) => /^\/diagrams\/d_[a-f0-9-]+$/.test(url.pathname));
    const copyId = new URL(peer.url()).pathname.split('/').at(-1);
    const copy = await (await peer.request.get(base + '/api/diagrams/' + copyId)).json();
    assert.equal(copy.diagram.space_id, 's_test');
    assert.equal(copy.revision.rev, 1);
    assert.equal(copy.seen_rev, null);

    // A title is catalog metadata. Saving it must not depend on a canvas edit,
    // and a peer with the previous name must never overwrite the newer one.
    await peer.goto(base + '/diagrams/d_local/edit');
    await peer.getByText('同期済み', { exact: true }).waitFor();
    const title = editor.getByRole('textbox', { name: '図の名前' });
    const renamed = editor.waitForResponse(
      (response) => response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/diagrams/d_local'
    );
    await title.fill('申請フロー');
    assert.ok((await renamed).ok());
    const stale = peer.getByRole('textbox', { name: '図の名前' });
    await stale.fill('古い名前で上書き');
    await stale.press('Enter');
    await peer.getByText(/別の人が図の名前を変更/).waitFor();
    await peer.reload();
    await peer.getByText('同期済み', { exact: true }).waitFor();
    assert.equal(await stale.inputValue(), '申請フロー');
    console.log('PASS: room title autosaves while focused and a stale editor cannot overwrite it');
    await checkNavigationAndRetry(editor, base);
    await checkSingleAutosave(editor, base);
    console.log(
      'PASS: two local browsers edited a room, one editor rendered the committed snapshot; the peer read fixed JSON and PNG, followed changes, and copied into a team'
    );
  } finally {
    await browser.close();
  }
}

async function checkRoomCorrectness(db) {
  const presence = { type: 'presence', pageId: 'p_1', point: [43, 20], selectedIds: [] };
  // A delayed cursor update can arrive after the last peer has disconnected.
  const solo = await open(1);
  await db.prepare("UPDATE diagram_members SET role='viewer' WHERE user_id=2").run();
  solo.socket.send(JSON.stringify(presence));
  await solo.wait('denied');
  await db.prepare("UPDATE diagram_members SET role='editor' WHERE user_id=2").run();
  console.log('PASS: a lone socket with a revoked role was denied on a presence message');

  const clients = [];
  for (let i = 0; i < count; i++) clients.push(await open(i));
  const first = clients[0];
  first.socket.send(JSON.stringify(presence));
  for (const peer of clients.slice(1)) assert.deepEqual(await peer.wait('presence'), { ...presence, actor: 1 });
  const ops = clients.map((client, index) => addNote(client, index + 1));
  const acknowledgments = await Promise.all(clients.map((client) => client.wait('ack')));
  assert.deepEqual(
    acknowledgments.map((a) => a.seq).sort((a, b) => a - b),
    Array.from({ length: count }, (_, i) => i + 1)
  );
  for (const client of clients) {
    for (let j = 1; j < count; j++) await client.wait(UPDATE);
    assert.equal(readRoomScene(client.doc).pages[0].elements.length, count);
  }
  for (const client of clients) assert.deepEqual(readRoomScene(client.doc), readRoomScene(first.doc));
  await mf.unsafeEvictDurableObject(room.name, 'DiagramRoom', { name: 'd_local', webSockets: 'hibernate' });
  first.socket.send(JSON.stringify({ type: 'checkpoint', requestId: crypto.randomUUID(), throughSeq: count }));
  const checkpoint = await first.wait('checkpointed');
  assert.equal(checkpoint.throughSeq, count);
  const revision = await db.prepare("SELECT rev,preview_pending,room_seq FROM diagram_revisions WHERE diagram_id='d_local'").first();
  assert.deepEqual(revision, { rev: 1, preview_pending: 1, room_seq: count });

  await mf.unsafeEvictDurableObject(room.name, 'DiagramRoom', { name: 'd_local', webSockets: 'hibernate' });
  first.socket.close();
  const again = await open(0);
  assert.equal(again.seq, count);
  again.socket.send(ops[0].data);
  assert.deepEqual(await again.wait('ack'), acknowledgments[0]);
  const removed = clients.at(-1);
  await db.prepare("UPDATE diagram_members SET role='viewer' WHERE user_id=?").bind(count).run();
  addNote(again, count + 1);
  assert.equal((await again.wait('ack')).seq, count + 1);
  await removed.wait('denied');
  assert.equal(readRoomScene(removed.doc).pages[0].elements.length, count);
  assert.equal((await request(count - 1)).status, 403);
  const last = clients[1];
  last.socket.send(JSON.stringify({ type: 'unrecognized' }));
  await last.wait('invalid');
  // A restore must drain the dirty old epoch before creating a new revision.
  const restored = await changeDiagram('POST', '/restore', { base_rev: 1, from_rev: 1 });
  assert.equal(restored.rev, 3);
  assert.equal((await again.wait('reset')).epoch, 2);
  const afterRestore = await open(0, 2);
  assert.equal(afterRestore.seq, 0);
  assert.equal(readRoomScene(afterRestore.doc).pages[0].elements.length, count);
  const prior = await db.prepare("SELECT room_seq FROM diagram_revisions WHERE diagram_id='d_local' AND rev=2").first();
  assert.equal(prior.room_seq, count + 1);
  addNote(afterRestore, count + 2);
  assert.equal((await afterRestore.wait('ack')).seq, 1);
  const single = await changeDiagram('PATCH', '', { write_mode: 'single', base_rev: 3, epoch: 2 });
  assert.equal(single.diagram.head, 4);
  assert.equal(single.epoch, 3);
  assert.equal((await afterRestore.wait('reset')).epoch, 3);
  assert.equal((await request(0)).status, 409);
  const back = await changeDiagram('PATCH', '', { write_mode: 'room', base_rev: 4, epoch: 3 });
  assert.equal(back.epoch, 4);
  const reopened = await open(0, 4);
  assert.equal(reopened.seq, 0);
  assert.equal(readRoomScene(reopened.doc).pages[0].elements.length, count + 1);
  let seq = 0;
  let head = 4;
  if (process.argv.includes('--alarms')) {
    addNote(reopened, 1000);
    seq++;
    assert.equal((await reopened.wait('ack')).seq, seq);
    await mf.unsafeEvictDurableObject(room.name, 'DiagramRoom', { name: 'd_local', webSockets: 'hibernate' });
    assert.equal((await reopened.wait('checkpointed', 45000)).throughSeq, seq);
    head++;
    console.log('PASS: 30-second Durable Object alarm after hibernation');
  }
  for (let index = 0; index < 100; index++) {
    addNote(reopened, 1001 + index);
    seq++;
    assert.equal((await reopened.wait('ack')).seq, seq);
  }
  // The deterministic RoomLog test checks the exact 100-edit threshold.
  // On a slow runner the real alarm may have checkpointed part of this burst.
  // Drain through the last ACK before checking last-departure persistence.
  let auto = await reopened.wait('checkpointed', 45000);
  assert.equal(auto.rev, ++head);
  while (auto.throughSeq < seq) {
    const previous = auto.throughSeq;
    auto = await reopened.wait('checkpointed', 45000);
    assert.ok(auto.throughSeq > previous);
    assert.equal(auto.rev, ++head);
  }
  assert.equal(auto.throughSeq, seq);
  addNote(reopened, 1101);
  assert.equal((await reopened.wait('ack')).seq, ++seq);
  for (const { socket } of [reopened, afterRestore, again, ...clients]) if (socket.readyState === 1) socket.close();
  const deadline = Date.now() + 10000;
  let lastSaved;
  do {
    await new Promise((resolve) => setTimeout(resolve, 50));
    lastSaved = await db.prepare("SELECT rev,room_seq FROM diagram_revisions WHERE diagram_id='d_local' ORDER BY rev DESC LIMIT 1").first();
  } while (lastSaved.rev === head && Date.now() < deadline);
  assert.deepEqual(lastSaved, { rev: head + 1, room_seq: seq });
  console.log(
    'PASS: Void HTTP 101, ' +
      count +
      ' editors, SQLite ACK, live-socket hibernation, D1/R2 checkpoint, reconnect and dedup, ACL loss, invalid message, revision restore, single/room handoff, 100-op and last-departure checkpoint'
  );
}

try {
  const db = await mf.getD1Database('DB', 'tasklog');
  await seed(db);
  assert.equal((await mf.dispatchFetch(endpoint, { headers: { Origin: origin, Upgrade: 'websocket' } })).status, 401);
  if (latency) await measureRoomTransport();
  else if (browserLatency) await measureRoomBrowser();
  else if (browserMode) await checkRoomBrowser();
  else await checkRoomCorrectness(db);
} finally {
  await mf.dispose();
}
