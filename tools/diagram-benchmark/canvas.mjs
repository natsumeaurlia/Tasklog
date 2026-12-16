import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, cpus, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { summary } from './fixture.mjs';
import { presentation } from './presentation.mjs';
import { wheelCorrelation, wheelEvent, wheelStages } from './wheel.mjs';

const output = resolve(process.argv[2]);
const require = createRequire(join(output, 'package.json'));
const { chromium } = require('playwright');
const full = process.argv.includes('--full');
const wheelTrace = process.argv.includes('--wheel-trace');
const pinchInput = process.argv.includes('--pinch-input');
const zoomOnly = process.argv.includes('--zoom-only');
assert(!zoomOnly || pinchInput || wheelTrace, 'Use --zoom-only only for a wheel diagnostic');
const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice(7);
const ms = full ? 10000 : 1000;
const repeat = full ? 5 : 1;
const cells = [
  { name: 'normal', count: 1000 },
  { name: 'visible500', count: 4000, limited: true },
  { name: 'whole5000', count: 5000 },
  { name: 'stress500', count: 10000, limited: true, rendererOnly: true },
  { name: 'stressAll', count: 10000, rendererOnly: true },
  { name: 'orthogonal', count: 1000, complex: true },
  { name: 'images', count: 100, images: 100 },
  { name: 'pages', count: 1000, pages: 10 },
].filter((cell) => !only || only.split(',').includes(cell.name));
assert(cells.length, 'No matching workload');
const out = join(output, 'canvas');
mkdirSync(out, { recursive: true });
execFileSync('bun', ['build', join(import.meta.dirname, 'canvas-browser.mjs'), '--target=browser', '--minify', '--outdir', out]);
const read = (file) => readFileSync(join(out, file));
const resources = {
  '/': [
    'text/html',
    '<!doctype html><html lang="ja"><meta charset="utf-8"><link rel="stylesheet" href="/canvas.css"><body style="margin:0"><main></main><script type="module" src="/canvas.js"></script></body></html>',
  ],
  '/canvas.js': ['text/javascript', read('canvas-browser.js')],
  '/canvas.css': ['text/css', read('canvas-browser.css')],
};
const chrome = await chromium.launch({ executablePath: process.env.BROWSER_BIN || undefined, headless: true });
const report = {
  source: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  sourceDirty: !!execFileSync('git', ['status', '--porcelain', '--', 'src', 'spec'], { encoding: 'utf8' }).trim(),
  cpu: cpus()[0].model,
  arch: arch(),
  os: platform(),
  release: release(),
  node: process.version,
  bun: execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim(),
  playwright: require('playwright/package.json').version,
  chromium: chrome.version(),
  dpr: 1,
  headless: true,
  physicalRefreshHz: null,
  power: null,
  seed: 42,
  ms,
  repeat,
  wheelTrace,
  zoomOnly,
  zoomInput: pinchInput ? 'synthetic-mouse-source-pinch' : 'synthetic-ctrl-wheel',
  completed: false,
  cells: [],
};
const save = () =>
  writeFileSync(
    join(
      out,
      (zoomOnly ? 'zoom-only-' : '') +
        (pinchInput ? 'pinch-' : '') +
        (wheelTrace ? 'wheel-' : '') +
        (only ? only.replaceAll(',', '-') + '-' : '') +
        (full ? 'full' : 'quick') +
        '.json'
    ),
    JSON.stringify(report, null, 2)
  );
const round = (n) => Math.round(n * 100) / 100;

async function input(page, op, x, y) {
  const begin = performance.now();
  let elapsed = 0;
  let sent = 0;
  let previous = 0;
  while (elapsed < ms) {
    const shift = Math.sin(elapsed * 0.007);
    if (op === 'zoom') {
      const delta = Math.log(1 + 0.15 * shift) / -0.012;
      if (sent) await page.mouse.wheel(0, delta - previous);
      previous = delta;
    } else {
      const dx = op === 'drag' ? 28 : 60;
      const dy = op === 'drag' ? 8 : 20;
      await page.mouse.move(x + dx * shift, y + dy * shift);
    }
    sent++;
    elapsed = performance.now() - begin;
  }
  return sent - (op === 'zoom' ? 1 : 0);
}

// A separate diagnostic, not a replacement for the Ctrl+wheel matrix:
// Chromium inserts a visual-state callback before forwarding CDP mouse-wheel
// dispatch. Its synthesized mouse-source pinch instead takes the touchpad path.
async function pinch(page, cdp, x, y) {
  await page.evaluate(() => {
    const controller = new AbortController();
    let nonzero = 0,
      consumed = 0;
    addEventListener(
      'wheel',
      (event) => {
        if (!event.target?.classList?.contains('tld-stage') || !event.deltaY) return;
        nonzero++;
        if (event.ctrlKey && event.isTrusted && event.defaultPrevented) consumed++;
      },
      { signal: controller.signal, passive: true }
    );
    window.endPinchInputCheck = () => {
      controller.abort();
      return { nonzero, consumed, viewportScale: visualViewport.scale };
    };
  });
  const begin = performance.now();
  let gestures = 0;
  do {
    await cdp.send('Input.synthesizePinchGesture', {
      x,
      y,
      gestureSourceType: 'mouse',
      scaleFactor: Math.exp(((gestures % 2 ? -1 : 1) * Math.log(1.15)) / 1.2),
      relativeSpeed: 300,
    });
    gestures++;
  } while (performance.now() - begin < ms);
  const check = await page.evaluate(() => window.endPinchInputCheck());
  assert(check.nonzero && check.nonzero === check.consumed && check.viewportScale === 1, 'Pinch did not exercise the app zoom');
  return { gestures, ...check };
}
async function measure(page, cdp, op, trace) {
  const [x, y] = await page.evaluate((operation) => window.workload.reset(operation), op);
  const button = op === 'pan' ? 'middle' : 'left';
  await page.mouse.move(x, y);
  if (op === 'zoom') {
    if (!pinchInput) await page.keyboard.down('Control');
  } else await page.mouse.down({ button });
  const events = [];
  const diagnostic = wheelTrace && op === 'zoom';
  // The renderer reports async tracks only at trace completion. Keep only
  // timing metadata in memory; neither coordinates nor page content are saved.
  const collect = ({ value }) => {
    for (const item of value)
      if (item.name === 'EventLatency' || item.name === 'Display::FrameDisplayed' || (diagnostic && wheelEvent(item))) events.push(item);
  };
  cdp.on('Tracing.dataCollected', collect);
  await cdp.send('Tracing.start', {
    categories: diagnostic ? '-*,benchmark,devtools.timeline' : '-*,benchmark',
    transferMode: 'ReportEvents',
  });
  await page.evaluate(() => window.workload.startFrames());
  const alternate = op === 'zoom' && pinchInput ? await pinch(page, cdp, x, y) : null;
  const sent = alternate?.nonzero ?? (await input(page, op, x, y));
  const { samples: frames, vsync, transforms } = await page.evaluate(() => window.stopFrames());
  if (op !== 'drag') assert(transforms > 2, 'Gesture did not move the canvas');
  // Include presentation of the final queued input, but keep pointer-up and
  // the subsequent commit out of continuous gesture measurements.
  await page.waitForTimeout(140);
  const ended = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
  await cdp.send('Tracing.end');
  await ended;
  cdp.off('Tracing.dataCollected', collect);
  const primary = new Map();
  const matched = [];
  function record(start, end, key) {
    primary.set(start, end);
    matched.push({ start, end, key });
  }
  const { samples, unmatched } = presentation(events, op === 'zoom' ? 'MOUSE_WHEEL' : 'MOUSE_DRAGGED', diagnostic ? record : undefined);
  if (diagnostic) {
    const { samples: alternate, ...counts } = wheelCorrelation(events, primary);
    counts.stages = wheelStages(events, matched);
    trace.wheelDiagnostics ??= { samples: [], runs: [] };
    trace.wheelDiagnostics.samples.push(...alternate);
    trace.wheelDiagnostics.runs.push({ ...counts, display: summary(alternate) });
    console.log('Wheel diagnostic', counts, summary(alternate));
  }
  trace.frames.push(...frames);
  trace.vsync.push(...vsync);
  trace.display.push(...samples);
  trace.unmatched += unmatched;
  trace.sent += sent;
  if (op === 'drag') await page.mouse.move(x + 40, y + 30);
  const release = performance.now();
  if (op === 'zoom') {
    if (!pinchInput) await page.keyboard.up('Control');
  } else {
    // End at a fixed nonzero offset. This includes the cost of finalizing
    // the change in the model and drawing the committed page again.
    await page.mouse.up({ button });
  }
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  if (op === 'drag') {
    trace.finish.push(performance.now() - release);
    await page.evaluate(() => window.workload.verifyDrag());
  }
  assert(frames.length, 'Missing rAF samples');
  trace.runs.push({
    framesP95: summary(frames).p95,
    displayP95: summary(samples)?.p95 ?? null,
    ...(alternate ? { pinch: alternate } : {}),
  });
}
async function heap(cdp) {
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  const { jsEventListeners } = await cdp.send('Memory.getDOMCounters');
  return { heapBytes: usedSize, listeners: jsEventListeners };
}

async function run(cell) {
  const wide = cell.count >= 5000 && !cell.limited;
  const width = wide ? 1680 : 1280;
  const height = wide ? 945 : 720;
  const page = await chrome.newPage({
    viewport: { width, height },
    deviceScaleFactor: 1,
    serviceWorkers: 'block',
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('crash', () => errors.push('Browser crash'));
  await page.route('**/*', (route) => {
    const { origin, pathname } = new URL(route.request().url());
    const resource = origin === 'https://diagram.test' && Object.hasOwn(resources, pathname) && resources[pathname];
    return resource ? route.fulfill({ contentType: resource[0], body: resource[1] }) : route.abort();
  });
  const cdp = await page.context().newCDPSession(page);
  try {
    await page.goto('https://diagram.test/');
    await page.waitForFunction(() => !!window.workload);
    // Measure the editor chrome from its stylesheet so the drawing area stays
    // identical when the toolbars or inspector change size.
    const viewport = await page.evaluate(() => {
      const host = document.querySelector('main');
      host.style.width = '100vw';
      host.style.height = '100vh';
      host.className = 'tld-editor';
      const stage = document.createElement('div');
      stage.className = 'tld-stage';
      host.append(stage);
      const size = { width: innerWidth + (innerWidth - stage.clientWidth), height: innerHeight + (innerHeight - stage.clientHeight) };
      stage.remove();
      host.className = '';
      return size;
    });
    await page.setViewportSize(viewport);
    const config = { ...cell, width, height };
    const loaded = await page.evaluate((options) => window.workload.open(options), config);
    const record = {
      ...config,
      ...loaded,
      afterMountMs: round(loaded.afterMountMs),
      transitions: summary(loaded.transitions),
      before: await heap(cdp),
      stats: {},
      completed: false,
    };
    report.cells.push(record);
    save();
    const ops = zoomOnly ? ['zoom'] : ['pan', 'zoom', 'drag'];
    const traces = Object.fromEntries(
      ops.map((op) => [op, { frames: [], vsync: [], display: [], finish: [], sent: 0, unmatched: 0, runs: [] }])
    );
    for (let i = 0; i < repeat; i++) {
      for (const op of ops) {
        const trace = traces[op];
        await measure(page, cdp, op, trace);
        assert.deepEqual(errors, []);
        const stats = {
          frames: summary(trace.frames),
          vsync: summary(trace.vsync),
          display: summary(trace.display),
          sent: trace.sent,
          unmatched: trace.unmatched,
          releaseToSecondFrame: summary(trace.finish),
          runs: trace.runs,
          wheelDiagnostic: trace.wheelDiagnostics && {
            display: summary(trace.wheelDiagnostics.samples),
            runs: trace.wheelDiagnostics.runs,
          },
        };
        record.stats[op] = stats;
        console.log(cell.name, i + 1, op, stats.frames.p95, stats.display?.p95, stats.display?.count, stats.unmatched);
        save();
      }
    }
    record.after = await heap(cdp);
    await page.evaluate(() => window.workload.close());
    record.closed = await heap(cdp);
    record.completed = true;
    save();
  } finally {
    await page.close();
  }
}
try {
  const browserSession = await chrome.newBrowserCDPSession();
  const { gpu } = await browserSession.send('SystemInfo.getInfo');
  report.gpu = {
    canvas: gpu.featureStatus['2d_canvas'],
    compositing: gpu.featureStatus.gpu_compositing,
    rasterization: gpu.featureStatus.rasterization,
  };
  await browserSession.detach();
  for (const cell of cells) await run(cell);
  report.completed = true;
  save();
} finally {
  await chrome.close();
}
