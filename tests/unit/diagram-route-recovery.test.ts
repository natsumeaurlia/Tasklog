import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const recoveryPath = '../../src/route-assets.ts';

describe('returning to a lazy route across a deployment', () => {
  it('recovers a missing stylesheet or JS module once and preserves the exact address', async () => {
    const { recoverRouteAsset } = await import(recoveryPath);
    const origin = 'https://tasklog.example';
    const { window } = new JSDOM('<main></main>', { url: origin + '/diagrams/d_1?mode=review&rev=2#note' });
    const content = window.document.querySelector('main')!;
    let reloads = 0;
    const reload = () => ++reloads;
    const missing = new Error('Unable to preload CSS for ' + origin + '/assets/diagrams-123.css');
    const module = new TypeError('Failed to fetch dynamically imported module: ' + origin + '/assets/diagrams-123.js');
    assert.ok(recoverRouteAsset(missing, content, reload));
    assert.equal(reloads, 1);
    assert.equal(window.location.href, origin + '/diagrams/d_1?mode=review&rev=2#note');
    assert.ok(recoverRouteAsset(module, content, reload));
    assert.equal(reloads, 1);
    assert.doesNotMatch(content.textContent, /assets|preload/);
    content.querySelector('button')!.click();
    assert.equal(reloads, 2);
    assert.equal(recoverRouteAsset(new Error('図が見つかりません'), content, reload), false);
    assert.equal(reloads, 2);
    window.close();
  });

  it('does not start a reload loop when session storage is unavailable', async () => {
    const { recoverRouteAsset } = await import(recoveryPath);
    const { window } = new JSDOM('<main></main>');
    const content = window.document.querySelector('main')!;
    assert.ok(recoverRouteAsset(new TypeError('Importing a module script failed.'), content, () => assert.fail('reloading')));
    assert.ok(content.querySelector('button'));
    window.close();
  });
});
