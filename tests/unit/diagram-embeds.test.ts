import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { blobUrl } from '../../server/diagrams/storage.ts';

const entry = '../../src/diagrams/';
const { observeDiagramEmbeds } = await import(entry + 'embeds.ts');
const { uploadDiagramPreviews } = await import(entry + 'client.ts');
const turn = () => new Promise<void>((done) => setImmediate(done));
const full = 'b_p_' + '0'.repeat(64);
const small = 'b_p_' + '1'.repeat(64);

async function withGlobals(values: Record<string, unknown>, run: () => Promise<void>) {
  const previous = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, values);
  try {
    await run();
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

type RequestItem = { id: string; rev?: number; anchor_id?: string };
type Batch = { items: RequestItem[]; signal: AbortSignal; finish: (items: unknown[]) => void };
interface EmbedElement {
  textContent: string | null;
  getAttribute(name: string): string | null;
  querySelector(selector: string): EmbedElement | null;
  dispatchEvent(event: Event): boolean;
  remove(): void;
}
type Entry = { target: EmbedElement; isIntersecting: boolean };

async function markdown(
  run: (fixture: {
    add: (query?: string) => EmbedElement;
    makeClick: () => Event;
    near: (...targets: EmbedElement[]) => void;
    batches: Batch[];
    waiting: Set<EmbedElement>;
  }) => Promise<void>,
  preview?: () => Promise<Response>
) {
  const { window } = new JSDOM('<body></body>', { url: 'http://localhost:8787/view/TASK-1' });
  const { document, MutationObserver } = window;
  const batches: Batch[] = [];
  const waiting = new Set<EmbedElement>();
  let notify: (entries: Entry[]) => void;
  class Observer {
    constructor(fn: typeof notify, options: { rootMargin: string }) {
      expect(options.rootMargin).toBe('240px');
      notify = fn;
    }
    observe(target: EmbedElement) {
      waiting.add(target);
    }
    unobserve(target: EmbedElement) {
      waiting.delete(target);
    }
    disconnect() {
      waiting.clear();
    }
  }
  Object.assign(window, { IntersectionObserver: Observer });
  function add(query = '') {
    const p = document.createElement('p');
    const link = document.createElement('a');
    link.href = '/diagrams/d_test?view=embed' + query;
    link.textContent = '詳細へ';
    p.dataset.tasklogDiagramSrc = link.href;
    p.append(link);
    document.body.append(p);
    observeDiagramEmbeds(document);
    return p;
  }
  const near = (...targets: EmbedElement[]) => notify(targets.map((target) => ({ target, isIntersecting: true })));
  const fetch = (url: string, init: { body: string; signal: AbortSignal }) => {
    if (preview && url === '/api/diagrams/d_test?rev=2') return preview();
    expect(url).toBe('/api/diagrams/resolve');
    const { items } = JSON.parse(init.body);
    return new Promise<Response>((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      batches.push({ items, signal: init.signal, finish: (items) => resolve(Response.json({ items })) });
    });
  };
  try {
    const makeClick = () => new window.Event('click', { cancelable: true, bubbles: true });
    document.addEventListener('click', (event: Event) => event.preventDefault());
    await withGlobals({ document, MutationObserver, fetch }, () => run({ add, near, batches, waiting, makeClick }));
  } finally {
    window.close();
  }
}

test('ten nearby references share one resolve item; a late subscriber joins it and a pinned revision stays separate', async () => {
  await markdown(async ({ add, near, batches, waiting, makeClick }) => {
    const first = Array.from({ length: 10 }, () => add('&anchor=a_1'));
    const old = add('&anchor=a_1&rev=2');
    const far = add('&anchor=a_2');
    await turn();
    expect(batches).toHaveLength(0);
    near(...first, old);
    await turn();
    const late = add('&anchor=a_1');
    near(late);
    await turn();
    expect(batches).toHaveLength(1);
    expect(batches[0].items).toEqual([
      { id: 'd_test', anchor_id: 'a_1' },
      { id: 'd_test', anchor_id: 'a_1', rev: 2 },
    ]);
    expect(waiting.has(far)).toBe(true);
    batches[0].finish([
      { state: 'ok', rev: 3, head: 3, thumbnail_url: blobUrl('d_test', 3, small), preview_url: blobUrl('d_test', 3, full) },
      { state: 'ok', rev: 2, head: 3, preview_url: blobUrl('d_test', 2, full) },
    ]);
    await turn();
    for (const p of [...first, late]) {
      expect(p.querySelector('a img')?.getAttribute('src')).toBe(blobUrl('d_test', 3, small));
      expect(p.querySelector('a')?.getAttribute('href')).toBe('/diagrams/d_test?view=embed&anchor=a_1');
    }
    // A plain Event with click type exercises bubbling and cancellation
    // without asking jsdom to navigate to a new document.
    const img = late.querySelector('img');
    expect(img?.dispatchEvent(makeClick())).toBe(true);
    expect(old.querySelector('img')?.getAttribute('src')).toBe(blobUrl('d_test', 2, full));
    expect(old.textContent).toContain('版2・最新版あり');
    expect(far.querySelector('img')).toBeNull();
    far.remove();
    await turn();
    expect(waiting.size).toBe(0);
  });
});

test('paints a late subscriber while another preview in the same batch is still being generated', async () => {
  let complete!: (response: Response) => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  await markdown(
    async ({ add, near, batches }) => {
      const first = add('&anchor=a_1'),
        pending = add('&anchor=a_2');
      near(first, pending);
      await turn();
      batches[0].finish([
        { state: 'ok', rev: 3, thumbnail_url: blobUrl('d_test', 3, small) },
        { state: 'ok', rev: 2, render_preview: true },
      ]);
      await waiting;
      const late = add('&anchor=a_1');
      near(late);
      await turn();
      expect(late.querySelector('img')?.getAttribute('src')).toBe(blobUrl('d_test', 3, small));
      expect(batches).toHaveLength(1);
      complete(Response.json({ revision: { rev: 2, preview_pending: false } }));
      await turn();
      expect(batches).toHaveLength(2);
      batches[1].finish([{ state: 'ok', rev: 2, thumbnail_url: blobUrl('d_test', 2, small) }]);
      await turn();
      expect(pending.querySelector('img')?.getAttribute('src')).toBe(blobUrl('d_test', 2, small));
    },
    () =>
      new Promise<Response>((resolve) => {
        complete = resolve;
        started();
      })
  );
});

test('batches are limited by unique references and aborted only when the final mounted subscriber disappears', async () => {
  await markdown(async ({ add, near, batches }) => {
    const group = Array.from({ length: 51 }, (_, i) => add('&anchor=a_' + i));
    const subscriber = add('&anchor=a_0');
    near(...group, subscriber);
    await turn();
    expect(batches.map((b) => b.items.length)).toEqual([50, 1]);
    for (const p of group) p.remove();
    await turn();
    expect(batches.map((b) => b.signal.aborted)).toEqual([false, true]);
    subscriber.remove();
    await turn();
    expect(batches[0].signal.aborted).toBe(true);
  });
});

test('a missing or inaccessible diagram explains why only the original link remains', async () => {
  await markdown(async ({ add, near, batches }) => {
    const missing = add();
    const failed = add('&anchor=a_2');
    near(missing, failed);
    await turn();
    expect(missing.getAttribute('aria-busy')).toBe('true');
    batches[0].finish([{ state: 'unavailable' }]);
    await turn();
    for (const p of [missing, failed]) {
      expect(p.getAttribute('aria-busy')).toBeNull();
      expect(p.querySelector('small')?.textContent).toContain('図を表示できません');
      expect(p.querySelector('a')?.textContent).toBe('詳細へ');
      expect(p.querySelector('img')).toBeNull();
    }
  });
});

test('a thumbnail must be the preview type in the same diagram and revision', async () => {
  await markdown(async ({ add, near, batches }) => {
    const bad = [blobUrl('d_other', 1, small), blobUrl('d_test', 2, small), blobUrl('d_test', 1, 'b_s_' + '0'.repeat(64))];
    const elements = bad.map((_, i) => add('&anchor=a_' + i));
    near(...elements);
    await turn();
    batches[0].finish(bad.map((thumbnail_url) => ({ state: 'ok', rev: 1, thumbnail_url })));
    await turn();
    for (const element of elements) {
      expect(element.querySelector('img')).toBeNull();
      expect(element.querySelector('a')?.textContent).toBe('詳細へ');
    }
  });
});

test('a large PNG is sampled locally, retried under the byte budget and released; small PNGs share one upload', async () => {
  const sizes: number[][] = [];
  const uploads: number[] = [];
  let closed = 0;
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    toBlob(done: (file: Blob) => void) {
      sizes.push([canvas.width, canvas.height]);
      done(new Blob([new Uint8Array(sizes.length === 1 ? 300_000 : 145_000)]));
    },
  };
  const document = { createElement: () => canvas };
  const createImageBitmap = async () => ({
    close() {
      closed++;
    },
  });
  const fetch = async (url: string, init: { body: Blob }) => {
    expect(url).toStartWith('/api/diagrams/d_test/blobs?purpose=preview&sha256=');
    uploads.push(init.body.size);
    return Response.json({ blob_id: init.body.size === 145_000 ? small : full });
  };
  await withGlobals({ document, createImageBitmap, fetch }, async () => {
    const data = { width: 1280, height: 640, blob: new Blob([new Uint8Array(600_000)]) };
    expect(await uploadDiagramPreviews('d_test', data)).toEqual({ preview_blob: full, thumbnail_blob: small });
    expect(sizes[0]).toEqual([640, 320]);
    expect(sizes[1][0]).toBeLessThan(640);
    expect(closed).toBe(1);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    const tiny = { width: 24, height: 20, blob: new Blob([new Uint8Array(80)]) };
    expect(await uploadDiagramPreviews('d_test', tiny)).toEqual({ preview_blob: full, thumbnail_blob: full });
    await withGlobals({ createImageBitmap: undefined }, async () => {
      expect(await uploadDiagramPreviews('d_test', data)).toEqual({ preview_blob: full });
    });
    expect(uploads).toEqual([600_000, 145_000, 80, 600_000]);
  });
});

test('only a failed shared image is retried, without refreshing the surrounding form', async () => {
  const { sharedCropImages, bindSharedCropRetries } = await import(entry + 'shared-crop-images.ts');
  const ids = ['c_' + crypto.randomUUID(), 'c_' + crypto.randomUUID()];
  const { window } = new JSDOM('<main><input value="下書き">' + sharedCropImages(ids) + '</main>', { url: 'https://tasklog.example' });
  try {
    const main = window.document.querySelector('main')!;
    const [one, two] = main.querySelectorAll('img');
    bindSharedCropRetries(main);
    const first = one.getAttribute('src');
    const second = two.getAttribute('src');
    one.dispatchEvent(new window.Event('load'));
    two.dispatchEvent(new window.Event('error'));
    expect(main.querySelectorAll('button').length).toBe(1);
    const observer = new window.MutationObserver(() => undefined);
    observer.observe(main, { attributes: true, subtree: true, attributeFilter: ['src'] });
    main.querySelector('button')!.click();
    expect(observer.takeRecords().map((r: { target: unknown }) => r.target)).toEqual([two]);
    expect(two.getAttribute('src')).toBe(second);
    expect(one.getAttribute('src')).toBe(first);
    two.dispatchEvent(new window.Event('load'));
    expect(main.querySelector('input')!.value).toBe('下書き');
    expect(main.querySelector('button')).toBeNull();
  } finally {
    window.close();
  }
});
