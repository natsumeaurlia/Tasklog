import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fixture, cameraFor, width, height, summary, mapPreview, previewBounds } from './fixture.mjs';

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
