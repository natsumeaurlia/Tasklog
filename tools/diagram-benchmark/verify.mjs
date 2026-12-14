import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { MAX_PAGE_ELEMENTS, isScene } from '../../spec/diagrams/scene.ts';
import { fixture, cameraFor, width, height, summary, mapPreview, previewBounds } from './fixture.mjs';
import { presentation } from './presentation.mjs';

await test('seed 42 fixes documents, ratios, endpoint integrity and visible counts', () => {
  for (const n of [1000, 5000, 10000]) {
    const doc = fixture(n),
      page = doc.pages[0];
    const digest = (json) => createHash('sha256').update(JSON.stringify(json)).digest('hex');
    assert.equal(digest(doc), digest(fixture(n)));
    const tally = {};
    const ids = new Set(page.elements.filter((el) => el.box).map((el) => el.id));
    for (const item of page.elements) {
      tally[item.kind] = (tally[item.kind] ?? 0) + 1;
      if (item.kind === 'note') assert.equal(Array.from(item.text).length, 24);
      if (item.parentId) assert.ok(ids.has(item.parentId));
      if (item.kind === 'connector') assert.ok(ids.has(item.from.id) && ids.has(item.to.id));
    }
    assert.deepEqual(tally, { rect: n * 0.6, note: n * 0.2, group: n * 0.1, ellipse: n * 0.1, connector: n * 1.5 });
    const visible = (limit) => {
      const { zoom } = cameraFor(page, limit);
      return page.elements.filter((e) => e.box && e.box[0] * zoom < width && e.box[1] * zoom < height).length;
    };
    assert.equal(visible(false), n);
    if (n === 10000) assert.equal(visible(true), 500);
  }
});
await test('preview mapping and nearest rank, including an empty series', () => {
  assert.deepEqual(mapPreview([208, 896], { left: 24, top: 720, width: 640, height: 360 }, previewBounds), [104, 136]);
  assert.equal(summary(Array.from({ length: 100 }, (_, i) => 100 - i)).p95, 95);
  assert.equal(summary([]), null);
});
await test('real editor matrix obeys the per-page budget, stress documents never do', () => {
  const standard = fixture(4000);
  const page = standard.pages[0];
  assert(isScene(standard));
  assert.equal(page.elements.length, 10000);
  assert.equal(page.elements.filter((e) => e.box && e.box[0] * 0.2 < width && e.box[1] * 0.2 < height).length, 500);
  const cap = fixture(8000);
  assert.equal(cap.pages[0].elements.length, MAX_PAGE_ELEMENTS);
  assert(isScene(cap));
  assert(!isScene(fixture(10000)));
  assert(isScene(fixture(1000, { pages: 10 })));
  const images = fixture(100, { images: 100 });
  assert(isScene(images));
  assert.equal(new Set(images.pages[0].elements.filter((e) => e.kind === 'image').map((e) => e.assetId)).size, 100);
});
await test('presentation requires display evidence; tracks may be reused and PIDs interleaved', () => {
  function latency(ph, ts, pid = 1, display = 7, type = 'MOUSE_DRAGGED') {
    return {
      name: 'EventLatency',
      ph,
      pid,
      ts,
      id2: { local: '0x1' },
      args: { event_latency: { event_type: type, display_trace_id: display } },
    };
  }
  const shown = (ts) => ({ name: 'Display::FrameDisplayed', ts });
  const trace = [
    latency('e', 5090),
    latency('b', 90),
    shown(5090),
    latency('b', 120, 2),
    latency('e', 7120, 2),
    shown(7120),
    latency('b', 10000),
    latency('e', 12000),
    latency('b', 14000, 1, null),
    latency('e', 18000),
    shown(18000),
    latency('b', 24000, 1, 9, 'MOUSE_WHEEL'),
    latency('e', 26000),
    shown(26000),
  ];
  assert.deepEqual(presentation(trace, 'MOUSE_DRAGGED'), { samples: [5, 7], unmatched: 1 });
  assert.deepEqual(presentation(trace, 'MOUSE_WHEEL'), { samples: [2], unmatched: 0 });
});
