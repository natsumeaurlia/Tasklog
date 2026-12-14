import { fixture, example, summary, cameraFor, center, previewBounds, width, height, mapPreview } from './fixture.mjs';

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
const next = () => new Promise((resolve) => requestAnimationFrame(() => resolve(performance.now())));
const host = document.getElementById('board');
const preview = document.getElementById('preview');
const assets = new Map();
let adapter;
const start = performance.now();
const { mount } = await import('/candidate.js');
function enter() {
  adapter = mount(host, assets);
}
enter();
await next();
const startup = performance.now() - start;
const camera = { zoom: 2, x: 160, y: 80 };

function manifest(page) {
  return {
    worldBounds: previewBounds,
    pixelWidth: width,
    pixelHeight: height,
    previewId: 'png_1',
    pageId: page.id,
    boxes: page.elements.filter((n) => n.box).map(({ id, box }) => ({ id, box })),
  };
}

async function vertical() {
  const scene = example();
  const page = scene.pages[0];
  const [a] = page.elements;
  adapter.load(page);
  adapter.transform(camera);
  await next();
  check(adapter.pick(320, 160) === a.id, 'native hit test');
  const input = document.createElement('input');
  host.after(input);
  let composing = false;
  const history = [];
  function edit(shape) {
    history.push(page.elements[0]);
    page.elements[0] = shape;
    adapter.patch(shape);
  }
  function undo() {
    page.elements[0] = history.pop();
    adapter.patch(page.elements[0]);
  }
  function commit() {
    if (!composing && page.elements[0].text !== input.value) edit({ ...a, text: input.value });
  }
  input.addEventListener('compositionstart', () => {
    composing = true;
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    commit();
  });
  input.addEventListener('input', commit);
  input.dispatchEvent(new CompositionEvent('compositionstart'));
  input.value = '申込み';
  input.dispatchEvent(new InputEvent('input', { isComposing: true }));
  check(history.length === 0, 'premature IME');
  input.dispatchEvent(new CompositionEvent('compositionend'));
  input.dispatchEvent(new InputEvent('input'));
  check(history.length === 1 && page.elements[0].text === '申込み', 'IME duplicate');
  input.remove();
  undo();
  const moved = { ...a, box: [24, 96, 160, 80] };
  edit(moved);
  undo();
  check(page.elements[0].box[0] === 0, 'undo move');
  edit(moved);
  await next();
  const before = await adapter.png();
  const saved = new Blob([JSON.stringify(scene)], { type: 'application/json' });
  const read = JSON.parse(await saved.text());
  adapter.dispose();
  enter();
  adapter.load(read.pages[0]);
  adapter.transform(camera);
  await next();
  const png = await adapter.png();
  check(before === png, 'PNG mismatch after JSON reload');
  const info = manifest(read.pages[0]);
  preview.src = png;
  await preview.decode();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(preview, 0, 0);
  const dark = (x, y, w, h) => {
    const buffer = ctx.getImageData(x, y, w, h).data;
    let count = 0;
    for (let j = 0; j < buffer.length; j += 4) if (buffer[j] < 140 && buffer[j + 3] > 96) count++;
    return count;
  };
  check(dark(332, 322, 72, 60) > 20 && dark(924, 130, 72, 60) > 20, 'Japanese label missing');
  check(dark(531, 348, 30, 8) > 2 && dark(768, 156, 29, 8) > 2, 'line detached');
  const [px, py] = center(moved.box);
  preview.onclick = (e) => {
    const [x, y] = mapPreview([e.clientX, e.clientY], preview.getBoundingClientRect(), info.worldBounds);
    const match = info.boxes.find(({ box: [l, t, w, h] }) => x >= l && x <= l + w && y >= t && y <= t + h);
    check(match?.id === moved.id, 'wrong PNG target');
    adapter.transform({ zoom: 1, x: width / 2 - px, y: height / 2 - py });
    preview.dataset.hit = adapter.pick(width / 2, height / 2);
  };
  return { startup, bytes: saved.size, png, expected: moved.id };
}

async function measure({ count, limit, ms, repeat, complex = false }) {
  const scene = fixture(count, { complex });
  const page = scene.pages[0];
  const view = cameraFor(page, limit);
  const a = page.elements.find((item) => item.box);
  const t = performance.now();
  adapter.load(page);
  adapter.transform(view);
  await next();
  const loadMs = performance.now() - t;
  const counts = adapter.counts();
  check(counts.nodes === count && counts.edges === count * 1.5, 'count mismatch');
  const visible = page.elements.filter((n) => n.box && n.box[0] * view.zoom < width && n.box[1] * view.zoom < height).length;
  check(visible === (limit ? 500 : count), 'visible count ' + visible);
  const samples = {};
  for (let trial = 0; trial < repeat; trial++) {
    for (const op of ['pan', 'zoom', 'drag']) {
      adapter.transform(view);
      const values = (samples[op] ??= { frames: [], commit: [], nextFrame: [] });
      let frame = await next();
      const began = frame;
      do {
        const shift = Math.sin((frame - began) * 0.007);
        const time = performance.now();
        if (op === 'pan') adapter.transform({ ...view, x: 60 * shift, y: 20 * shift });
        if (op === 'zoom') adapter.transform({ ...view, zoom: view.zoom * (1 + 0.15 * shift) });
        if (op === 'drag') adapter.patch({ ...a, box: [a.box[0] + 28 * shift, a.box[1] + 8 * shift, ...a.box.slice(2)] });
        const committed = performance.now();
        const after = await next();
        values.frames.push(after - frame);
        values.commit.push(committed - time);
        values.nextFrame.push(after - time);
        frame = after;
      } while (frame - began < ms);
      if (op === 'drag') adapter.patch(a);
    }
  }
  const stats = {};
  for (const [op, timings] of Object.entries(samples))
    stats[op] = Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, summary(v)]));
  return { count, visible, ...counts, complex, loadMs, stats, sceneBytes: new Blob([JSON.stringify(scene)]).size };
}
window.bench = { vertical, measure, close: () => adapter.dispose() };
