import { it } from 'bun:test';
import assert from 'node:assert/strict';
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';

const markdownPath = '../../src/markdown.ts';
const formatsPath = '../../src/diagrams/formats/index.ts';
await import(markdownPath);
const { renderMermaidPreview } = await import(formatsPath);

it('uses the strict Markdown renderer, retains a successful preview on line errors and ignores stale results', async () => {
  const { window } = new JSDOM('<!doctype html><html><body><div></div></body></html>');
  const purify = createDOMPurify(window);
  const keys = ['window', 'document', 'CSSStyleSheet', 'XMLSerializer', 'Image', 'DOMParser', 'SVGElement'] as const;
  Object.assign(window.SVGElement.prototype, {
    getBBox: () => ({ x: 0, y: 0, width: 40, height: 20 }),
    getComputedTextLength: () => 40,
  });
  const host = window.document.querySelector('div')!;
  for (const key of keys) Object.assign(globalThis, { [key]: window[key] });
  Object.assign(createDOMPurify, purify);
  try {
    const source = 'flowchart LR\n  A[Start] --> B[Finish]';
    await renderMermaidPreview(host, source);
    const accepted = host.querySelector('img.mermaid-diagram');
    assert.equal(accepted?.getAttribute('alt'), source);
    await assert.rejects(renderMermaidPreview(host, 'flowchart LR\n  A -->\n  ??? broken ((('), { name: 'MermaidSourceError', line: 3 });
    assert.equal(host.firstChild, accepted);
    const newest = 'flowchart LR\n  A[Current]';
    await Promise.all([renderMermaidPreview(host, 'flowchart LR\n  A[Prior]'), renderMermaidPreview(host, newest)]);
    assert.equal(host.querySelector('img')?.getAttribute('alt'), newest);
    assert.equal(window.document.body.children.length, 1);
  } finally {
    for (const key of keys) Reflect.deleteProperty(globalThis, key);
    for (const key of Object.keys(purify)) Reflect.deleteProperty(createDOMPurify, key);
    window.close();
  }
});

it('retries a lost Mermaid response with the original manifest, without uploading any blob twice', async () => {
  const sharePath = '../../src/diagrams/mermaid-share.ts';
  const { publishMermaidSnapshot } = await import(sharePath);
  const snapshot = {
    original: new Blob(['graph TD']),
    png: new Blob(['png']),
    width: 1,
    height: 1,
    imported: { scene: { pages: [{}] }, manifest: { pages: [{}] } },
  };
  const key = crypto.randomUUID();
  const original = globalThis.fetch;
  const commits: { key: string | null; body: unknown }[] = [];
  let uploads = 0;
  Object.assign(globalThis, {
    fetch: async (url: string, options: RequestInit) => {
      if (url.includes('/blobs?')) return Response.json({ blob_id: 'part_' + ++uploads });
      commits.push({ key: new Headers(options.headers).get('Idempotency-Key'), body: options.body });
      if (commits.length === 1) throw new Error('lost response');
      return Response.json({ rev: 7 });
    },
  });
  try {
    const save = () => publishMermaidSnapshot('d_retry', 6, 1, '名前', key, snapshot);
    await assert.rejects(save(), /lost response/);
    assert.equal(await save(), 7);
    assert.equal(uploads, 3);
    assert.equal(commits[0].key, key);
    assert.deepEqual(commits[0], commits[1]);
  } finally {
    globalThis.fetch = original;
  }
});
