import { parseDiagramLink, type DiagramReference } from '../../spec/diagrams/markdown.ts';

interface ResolveResponse {
  items: Array<{
    state: 'ok' | 'unavailable' | 'detached';
    title?: string;
    preview_url?: string | null;
    thumbnail_url?: string | null;
    preview_revision?: number;
    preview_pending?: boolean;
    render_preview?: boolean;
    rev?: number;
    head?: number;
    last_seen_rev?: number;
    more_history_rev?: number;
  }>;
}

async function resolve(items: Array<{ id: string; rev?: number; anchor_id?: string }>, signal?: AbortSignal) {
  const res = await fetch('/api/diagrams/resolve', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
    signal,
  });
  if (!res.ok) return;
  const result: ResolveResponse = await res.json();
  return result.items;
}

function detached(note: HTMLElement, link: DiagramReference, item: ResolveResponse['items'][number]) {
  if (item.state === 'unavailable') {
    note.remove();
    return;
  }
  note.textContent = '対象は移動または削除済み';
  if (!link.anchor_id) return;
  const rev = item.state === 'ok' ? item.rev : item.last_seen_rev;
  if (rev) {
    const a = document.createElement('a');
    a.href = '/diagrams/' + encodeURIComponent(link.id) + '?' + new URLSearchParams({ anchor: link.anchor_id, rev: String(rev) });
    a.textContent = '最後に表示された版（' + rev + '）を開く';
    note.append(' ・ ', a);
    return;
  }
  const earlier = item.more_history_rev;
  if (!earlier) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'さらに前の版を探す';
  button.onclick = () => {
    button.disabled = true;
    void resolve([{ id: link.id, anchor_id: link.anchor_id, rev: earlier }])
      .then((items) => {
        if (!note.isConnected) return;
        const older = items?.at(0);
        if (!older) throw new Error('履歴を取得できません');
        detached(note, link, older);
      })
      .catch((err: unknown) => {
        console.error('図の履歴を取得できません', err);
        button.textContent = '履歴を再取得';
        button.disabled = false;
      });
  };
  note.append(' ・ ', button);
}

type Group = { key: string; link: DiagramReference; elements: Set<HTMLElement>; result?: ResolveResponse['items'][number] };

function unavailable(element: HTMLElement) {
  const note = element.ownerDocument.createElement('small');
  note.textContent = '図を表示できません。リンクから確認してください。';
  element.append(note);
}

function paint(element: HTMLElement, link: DiagramReference, item: ResolveResponse['items'][number]) {
  element.removeAttribute('aria-busy');
  if (item.state === 'detached') {
    const note = document.createElement('small');
    detached(note, link, item);
    element.append(note);
    return;
  }
  const a = element.querySelector('a');
  const src = item.thumbnail_url ?? item.preview_url;
  if (!a || item.state !== 'ok' || !item.rev || (link.rev && item.rev !== link.rev)) return unavailable(element);
  const older = item.preview_revision;
  if (older !== undefined && (link.rev || !item.preview_pending || !Number.isSafeInteger(older) || older < 1 || older >= item.rev))
    return unavailable(element);
  if (item.preview_pending) {
    const note = document.createElement('small');
    note.textContent = older ? '最新版の画像を準備中。表示は版' + older + 'です。' : '表示用画像を準備中です。';
    element.append(note);
  }
  const prefix = '/api/diagrams/' + encodeURIComponent(link.id) + '/revisions/' + (older ?? item.rev) + '/blobs/';
  if (!src?.startsWith(prefix) || !/^b_p_[0-9a-f]{64}$/.test(src.slice(prefix.length))) {
    if (!item.preview_pending) unavailable(element);
    return;
  }
  // Identical private URLs let the browser share an image request across anchors.
  // The original link opens the larger preview; do not prefetch it via srcset.
  const img = document.createElement('img');
  img.alt = item.title ?? '図';
  img.decoding = 'async';
  img.loading = 'lazy';
  img.style.maxWidth = '100%';
  img.style.cursor = 'pointer';
  // Keep native link navigation (including modifier clicks). The document's
  // Markdown lightbox would otherwise zoom the thumbnail instead.
  img.onclick = (event) => event.stopPropagation();
  img.onerror = () => {
    img.remove();
    unavailable(element);
  };
  img.src = src;
  a.append(img);
  if (item.head !== undefined && item.rev < item.head) {
    const note = document.createElement('small');
    note.textContent = '版' + item.rev + '・最新版あり';
    element.append(note);
  }
}

function watcher(doc: Document) {
  const waiting = new Set<HTMLElement>();
  const queued = new Set<HTMLElement>();
  const groups = new Map<string, Group>();
  const batches = new Map<AbortController, Group[]>();
  const Observer = doc.defaultView?.IntersectionObserver;
  const near = Observer
    ? new Observer(
        (entries) => {
          for (const entry of entries) {
            const element = entry.target as HTMLElement;
            if (!entry.isIntersecting || !waiting.delete(element)) continue;
            near?.unobserve(element);
            if (element.isConnected) queue(element);
          }
        },
        { rootMargin: '240px' }
      )
    : null;

  function idle() {
    if (!waiting.size && !queued.size && !batches.size) {
      near?.disconnect();
      cleanup.disconnect();
    }
  }

  // A route can disappear before an intersection callback or during a POST.
  // Cancel only once the last subscriber to that batch has gone.
  const cleanup = new MutationObserver((records) => {
    if (!records.some((r) => r.removedNodes.length)) return;
    for (const element of waiting) {
      if (element.isConnected) continue;
      near?.unobserve(element);
      waiting.delete(element);
    }
    for (const [controller, batch] of batches) {
      for (const group of batch) {
        for (const element of group.elements) if (!element.isConnected) group.elements.delete(element);
        if (!group.elements.size && groups.get(group.key) === group) groups.delete(group.key);
      }
      if (batch.every((group) => !group.elements.size)) controller.abort();
    }
    idle();
  });

  async function load(batch: Group[]) {
    const controller = new AbortController();
    batches.set(controller, batch);
    try {
      const requests = batch.map(({ link }) => ({ id: link.id, rev: link.rev, anchor_id: link.anchor_id }));
      const result = await resolve(requests, controller.signal);
      if (!result || controller.signal.aborted) return;
      const pending: number[] = [];
      const cancelled = () => controller.signal.aborted;
      function publish(i: number, item: ResolveResponse['items'][number]) {
        batch[i].result = item;
        const { link, elements } = batch[i];
        for (const element of elements) if (element.isConnected) paint(element, link, item);
      }
      result.forEach((item, i) => {
        if (item.render_preview && item.rev) pending.push(i);
        else if (batch[i]) publish(i, item);
      });
      // A server-composed scene has no PNG yet. Limit rasterization to one diagram at a time.
      for (const i of pending) {
        if (cancelled()) return;
        if (!batch[i]?.elements.size) continue;
        let item = result[i];
        try {
          const { finishRevisionPreview } = await import('./revision-preview.ts');
          await finishRevisionPreview(batch[i].link.id, item.rev!, null, controller.signal);
          item = (await resolve([requests[i]], controller.signal))?.[0] ?? item;
        } catch (err) {
          if (cancelled()) return;
          console.error('図の表示用画像を作成できません', err);
        }
        publish(i, item);
      }
    } catch (e) {
      if (!controller.signal.aborted) console.error('図を読み込めません', e);
    } finally {
      batches.delete(controller);
      for (const group of batch) {
        if (groups.get(group.key) === group) groups.delete(group.key);
        if (!group.result && !controller.signal.aborted) {
          for (const element of group.elements) if (element.isConnected) paint(element, group.link, { state: 'unavailable' });
        }
      }
      idle();
    }
  }

  function flush() {
    const fresh: Group[] = [];
    for (const element of queued) {
      if (!element.isConnected) continue;
      const link = parseDiagramLink(element.dataset.tasklogDiagramSrc ?? '', doc.location.origin);
      if (link?.view !== 'embed') continue;
      const key = JSON.stringify([link.id, link.rev, link.anchor_id]);
      let group = groups.get(key);
      if (!group) {
        group = { key, link, elements: new Set() };
        groups.set(key, group);
        fresh.push(group);
      }
      group.elements.add(element);
      if (group.result) paint(element, group.link, group.result);
    }
    queued.clear();
    for (let i = 0; i < fresh.length; i += 50) void load(fresh.slice(i, i + 50));
    idle();
  }

  function queue(element: HTMLElement) {
    if (!queued.size) queueMicrotask(flush);
    element.setAttribute('aria-busy', 'true');
    queued.add(element);
  }

  return (element: HTMLElement) => {
    cleanup.observe(doc.documentElement, { childList: true, subtree: true });
    if (near) {
      waiting.add(element);
      near.observe(element);
    } else queue(element);
  };
}

const watchers = new WeakMap<Document, ReturnType<typeof watcher>>();
const visited = new WeakSet<HTMLElement>();

export function observeDiagramEmbeds(root: ParentNode): void {
  for (const element of root.querySelectorAll<HTMLElement>('[data-tasklog-diagram-src]')) {
    if (visited.has(element)) continue;
    visited.add(element);
    element.dataset.tasklogDiagramObserved = '';
    const doc = element.ownerDocument;
    const observe = watchers.get(doc) ?? watcher(doc);
    watchers.set(doc, observe);
    observe(element);
  }
}
