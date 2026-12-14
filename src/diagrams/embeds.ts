import { parseDiagramLink, type DiagramReference } from '../../spec/diagrams/markdown.ts';

interface ResolveResponse {
  items: Array<{
    state: 'ok' | 'unavailable' | 'detached';
    title?: string;
    preview_url?: string;
    rev?: number;
    head?: number;
    last_seen_rev?: number;
    more_history_rev?: number;
  }>;
}

const pending = new Set<HTMLElement>();
let ticking = false;
const visited = new WeakSet<HTMLElement>();
const near =
  typeof IntersectionObserver === 'undefined'
    ? null
    : new IntersectionObserver(
        (events) => {
          for (const event of events) {
            const element = event.target;
            if (!(element instanceof HTMLElement)) continue;
            if (!element.isConnected || event.isIntersecting) near?.unobserve(element);
            if (event.isIntersecting && element.isConnected) queue(element);
          }
        },
        { rootMargin: '240px' }
      );

function queue(element: HTMLElement): void {
  pending.add(element);
  if (!ticking) {
    ticking = true;
    queueMicrotask(() => {
      void flush();
    });
  }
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

async function flush(): Promise<void> {
  ticking = false;
  const batch = [...pending].slice(0, 50);
  for (const element of batch) pending.delete(element);
  if (pending.size) queue([...pending][0]);
  const items = batch.flatMap((element) => {
    if (!element.isConnected) return [];
    const link = parseDiagramLink(element.dataset.tasklogDiagramSrc ?? '', location.origin);
    return link?.view === 'embed' ? [{ element, link }] : [];
  });
  if (!items.length) return;
  const requests = items.map(({ link }) => ({ id: link.id, rev: link.rev, anchor_id: link.anchor_id }));
  const controller = new AbortController();
  const cleanup = new MutationObserver(() => {
    if (items.every(({ element }) => !element.isConnected)) controller.abort();
  });
  cleanup.observe(document.documentElement, { childList: true, subtree: true });
  try {
    const result = await resolve(requests, controller.signal);
    if (!result) return;
    items.forEach(({ element, link }, index) => {
      if (!element.isConnected) return;
      const item = result.at(index);
      if (!item) return;
      if (item.state === 'detached') {
        const note = document.createElement('small');
        detached(note, link, item);
        element.append(note);
        return;
      }
      const src = item.preview_url;
      if (item.state !== 'ok' || !src?.startsWith('/api/diagrams/' + encodeURIComponent(link.id) + '/revisions/')) return;
      const img = document.createElement('img');
      img.alt = item.title ?? '図';
      img.src = src;
      img.decoding = 'async';
      img.loading = 'lazy';
      img.style.maxWidth = '100%';
      const a = element.querySelector('a');
      if (a) a.append(img);
      if (item.rev !== undefined && item.head !== undefined && item.rev < item.head) {
        const note = document.createElement('small');
        note.textContent = '版' + item.rev + '・最新版あり';
        element.append(note);
      }
    });
  } catch (e) {
    if (!controller.signal.aborted) console.error('図を読み込めません', e);
  } finally {
    cleanup.disconnect();
  }
}

export function observeDiagramEmbeds(root: ParentNode): void {
  for (const element of root.querySelectorAll<HTMLElement>('[data-tasklog-diagram-src]')) {
    if (visited.has(element)) continue;
    visited.add(element);
    element.dataset.tasklogDiagramObserved = '';
    if (near) near.observe(element);
    else queue(element);
  }
}
