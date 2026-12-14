import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';

// Computed path keeps the root type check out of client modules, which have their own tsconfig with DOM types.
const searchableSelectModulePath = '../../src/searchable-select.ts';
// jsdom cannot resolve the package imports and reports each one.
const css = readFileSync(resolve(import.meta.dir, '../../src/css/tasklog.css'), 'utf8').replace(/@import[^;]+;/g, '');

describe('a searchable select in a filter field', () => {
  it('shows the searchable box in place of the native select', async () => {
    const { window } = new JSDOM(
      `<style>${css}</style>
      <div class="filter-field">
        <label for="f-ms">マイルストーン</label>
        <select class="form-control" id="f-ms"><option value=""></option><option value="1">v1.0</option></select>
      </div>`
    );
    const keys = ['window', 'document', 'CSS'] as const;
    const saved = keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    Object.assign(globalThis, { window, document: window.document, CSS: window.CSS });
    try {
      const { makeSearchable } = await import(searchableSelectModulePath);
      const label = window.document.querySelector('label');
      const select = window.document.querySelector('select');
      assert.ok(label && select);
      makeSearchable(select);
      const trigger = window.document.querySelector('.ss-trigger');
      assert.ok(trigger);
      assert.equal(window.getComputedStyle(select).display, 'none');
      assert.equal(window.getComputedStyle(trigger).display, 'flex');
      assert.equal(label.htmlFor, trigger.id);
    } finally {
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else Reflect.deleteProperty(globalThis, key);
      }
      window.close();
    }
  });
});
