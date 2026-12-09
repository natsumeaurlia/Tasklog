import { afterEach, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><head></head><body><div id="app"></div><div id="modal-root"></div></body></html>');
Object.assign(globalThis, { document: window.document, HTMLDialogElement: window.HTMLDialogElement });

// A computed path keeps the root type check out of the client code, which has its own tsconfig with the DOM types.
const pageModulePath = '../../src/views/public-file-share.ts';
const { renderPublicFileShare } = await import(pageModulePath);

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const file = (id: number, filename: string, displayDir: string) => ({
  id,
  filename,
  size_bytes: 100,
  content_type: 'application/pdf',
  display_dir: displayDir,
  previewable: true,
  created_at: '2026-01-01 00:00:00',
});

const FILES = [file(2, 'spec.pdf', ''), file(1, 'photo.png', ''), file(6, 'notes.txt', 'docs'), file(5, 'plan.png', 'docs')];

/** The public page rendered for a link whose list answer is `share` and `files`. */
async function renderShare(allowDownload: boolean) {
  globalThis.fetch = (async () =>
    Response.json({
      share: { label: 'Deliverables', allow_download: allowDownload, expires_at: null, file_count: FILES.length, total_bytes: 400 },
      files: FILES,
    })) as unknown as typeof fetch;
  const container = window.document.getElementById('app')!;
  await renderPublicFileShare(container, 'tok');
  return container;
}

type PageElement = NonNullable<ReturnType<typeof window.document.getElementById>>;

/** Each download link the click on `target` starts, as its URL and saved name. Navigation is cancelled, since jsdom cannot follow it. */
function clickedDownloads(target: PageElement): [string | null, string | null][] {
  const started: [string | null, string | null][] = [];
  const record = (event: { target: unknown; preventDefault(): void }) => {
    const link = (event.target as PageElement).closest('a[download]');
    if (!link) return;
    event.preventDefault();
    started.push([link.getAttribute('href'), link.getAttribute('download')]);
  };
  window.document.addEventListener('click', record);
  target.click();
  window.document.removeEventListener('click', record);
  return started;
}

describe('public file share page', () => {
  it('starts one named download for every file when everything is downloaded', async () => {
    await renderShare(true);
    const all = window.document.getElementById('fshare-download-all');
    assert.ok(all, 'download-all button');
    assert.deepEqual(clickedDownloads(all), [
      ['/api/share/files/tok/items/2?download=1', 'spec.pdf'],
      ['/api/share/files/tok/items/1?download=1', 'photo.png'],
      ['/api/share/files/tok/items/6?download=1', 'notes.txt'],
      ['/api/share/files/tok/items/5?download=1', 'plan.png'],
    ]);
  });

  it('offers no download at all on a preview-only link', async () => {
    const container = await renderShare(false);
    assert.equal(container.querySelector('#fshare-download-all'), null);
    assert.equal(container.querySelectorAll('a[download]').length, 0);
  });

  it('opens a modal preview for uppercase image MIME types via delegated clicks', async () => {
    const imgFile = { ...file(7, 'SHOT.PNG', 'media'), content_type: 'IMAGE/PNG' };
    globalThis.fetch = (async () =>
      Response.json({
        share: { label: 'Photos', allow_download: false, expires_at: null, file_count: 1, total_bytes: 100 },
        files: [imgFile],
      })) as unknown as typeof fetch;
    // jsdom does not implement HTMLDialogElement.prototype.showModal natively.
    const dlgProto = window.HTMLDialogElement.prototype as { showModal?: () => void; close?: () => void };
    if (!dlgProto.showModal) dlgProto.showModal = function () {};
    if (!dlgProto.close) dlgProto.close = function () {};

    const container = window.document.getElementById('app')!;
    await renderPublicFileShare(container, 'tok');
    const previewBtn = container.querySelector('button[data-preview="7"]');
    assert.ok(previewBtn, 'uppercase IMAGE/PNG renders a modal preview button');
    previewBtn.click();
    const img = window.document.querySelector('#modal-root img');
    assert.equal(img?.getAttribute('src'), '/api/share/files/tok/items/7');
  });

  it('ignores duplicate submit clicks while an unlock request is in flight', async () => {
    let unlockCalls = 0;
    let releaseUnlock: (() => void) | null = null;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/unlock')) {
        unlockCalls += 1;
        await new Promise<void>((resolve) => {
          releaseUnlock = resolve;
        });
        return Response.json({ ok: true });
      }
      return Response.json(
        unlockCalls === 0
          ? { locked: true }
          : { share: { label: 'Secret', allow_download: true, expires_at: null, file_count: 0, total_bytes: 0 }, files: [] }
      );
    }) as unknown as typeof fetch;

    const container = window.document.getElementById('app')!;
    await renderPublicFileShare(container, 'lockedtok');
    const form = container.querySelector('#fshare-unlock')!;
    const submitBtn = form.querySelector('button[type="submit"]')!;
    container.querySelector('#fshare-password')!.value = 'correct-horse';

    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.equal(submitBtn.disabled, true);
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.equal(unlockCalls, 1);

    releaseUnlock!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(container.textContent?.includes('Secret'));
  });

  it('drops a slow response from a previous share link once a newer link renders', async () => {
    let releaseOld: (() => void) | null = null;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('oldtok')) {
        await new Promise<void>((resolve) => {
          releaseOld = resolve;
        });
        return Response.json({
          share: { label: 'Old Link', allow_download: true, expires_at: null, file_count: 0, total_bytes: 0 },
          files: [],
        });
      }
      return Response.json({
        share: { label: 'New Link', allow_download: true, expires_at: null, file_count: 0, total_bytes: 0 },
        files: [],
      });
    }) as unknown as typeof fetch;

    const container = window.document.getElementById('app')!;
    const oldRender = renderPublicFileShare(container, 'oldtok');
    await renderPublicFileShare(container, 'newtok');
    assert.ok(container.textContent?.includes('New Link'));

    releaseOld!();
    await oldRender;
    assert.ok(container.textContent?.includes('New Link'));
    assert.ok(!container.textContent?.includes('Old Link'));
  });

  it('leaves the next screen alone when the answer of a share left behind arrives late', async () => {
    let release = () => {};
    globalThis.fetch = (async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return Response.json({
        share: { label: 'Left Behind', allow_download: true, expires_at: null, file_count: 0, total_bytes: 0 },
        files: [],
      });
    }) as unknown as typeof fetch;

    const container = window.document.getElementById('app')!;
    const rendering = renderPublicFileShare(container, 'slowtok');
    // The router draws the next screen, here an issue share, into the same element.
    container.innerHTML = '<p>Issue share page</p>';
    release();
    await rendering;
    assert.equal(container.textContent, 'Issue share page');
  });
});
