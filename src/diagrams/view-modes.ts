import { api, esc, navigate, state, toast } from '../api.ts';
import type { AnchorTarget, Box, Scene, Shape } from '../../spec/diagrams/scene.ts';
import { diagramsPath, type DiagramDetail, type PreviewPage } from './client.ts';
import './view-modes.css';

const modes = { diagram: '図のみ', links: '関連課題', progress: '進捗', review: 'レビュー' } as const;
type Mode = keyof typeof modes;
const defaults = { assignee: true, due: true, status: true, open: false, mine: false, unresolved: false, backlinks: false };
type Options = typeof defaults;
export type DisplayOption = keyof Options;

export interface ViewerTarget {
  state: string;
  page_id?: string;
  focus?: Box;
  last_seen_rev?: number;
  more_history_rev?: number;
}

export interface DiagramPin {
  anchor: string;
  label: string;
  row: HTMLElement;
  relatedRows?: HTMLElement[];
}

export interface InspectorContext {
  userId: number;
  pinned: boolean;
  options: Options;
  setOption(key: DisplayOption, value: boolean): void;
  signal: AbortSignal;
  anchor(): Promise<string>;
  pins(items: DiagramPin[]): void;
  compare(): void;
}

function validMode(value: unknown): value is Mode {
  return typeof value === 'string' && Object.hasOwn(modes, value);
}

function preferences(user: number, id: string) {
  const key = Number.isSafeInteger(user) && user > 0 ? 'tasklog:diagram-view:' + user + ':' + id : null;
  const data = { mode: 'diagram' as Mode, ...defaults };
  if (key) {
    try {
      const saved: unknown = JSON.parse(window.localStorage.getItem(key) ?? 'null');
      if (saved && typeof saved === 'object') {
        if ('mode' in saved && validMode(saved.mode)) data.mode = saved.mode;
        for (const option of Object.keys(defaults) as DisplayOption[]) {
          const value: unknown = Reflect.get(saved, option);
          if (typeof value === 'boolean') data[option] = value;
        }
      }
    } catch {
      // Invalid or blocked storage must not prevent viewing this diagram.
      return { data, save };
    }
  }
  function save() {
    if (!key) return;
    try {
      window.localStorage.setItem(key, JSON.stringify(data));
    } catch (err) {
      console.warn('図の表示設定をこの端末に保存できません。', err);
    }
  }
  return { data, save };
}

export const modeControls = `<div role="group" class="diagrams-bar diagram-modes" aria-label="図の表示モード">
  ${Object.entries(modes)
    .map(([mode, label]) => `<button type="button" class="btn" data-mode="${mode}" data-${mode} aria-pressed="false">${label}</button>`)
    .join('')}
  <button type="button" class="btn" data-backlinks hidden aria-pressed="false">参照元</button></div>`;

function project(box: Box, page: PreviewPage) {
  const [x, y, width, height] = box;
  const [left, top, w, h] = page.world_bounds;
  return { x: (100 * (x - left)) / w, y: (100 * (y - top)) / h, w: (100 * width) / w, h: (100 * height) / h };
}

function focusRect(layer: HTMLElement, page: PreviewPage, box?: Box) {
  layer.querySelector('[data-diagram-focus]')?.remove();
  if (!box) return;
  const rect = document.createElement('span');
  rect.dataset.diagramFocus = '';
  const { x, y, w, h } = project(box, page);
  Object.assign(rect.style, { left: x + '%', top: y + '%', width: w + '%', height: h + '%' });
  layer.append(rect);
}

function lastSeen(target: ViewerTarget, anchor: string, id: string) {
  const rev = target.last_seen_rev ?? target.more_history_rev;
  if (!rev) return '';
  const path = '/diagrams/' + encodeURIComponent(id) + '?' + new URLSearchParams({ anchor, rev: String(rev), mode: 'diagram' });
  return ` <a href="${esc(path)}" data-nav="${esc(path)}">${target.last_seen_rev ? '最後に表示された版 ' + rev + ' を開く' : '版 ' + rev + ' 以前を確認'}</a>`;
}

export function mountDiagramModes(
  host: HTMLElement,
  detail: DiagramDetail,
  params: URLSearchParams,
  page: PreviewPage | undefined,
  target: ViewerTarget | undefined,
  signal: AbortSignal
) {
  const { diagram, capabilities, revision } = detail;
  if (diagram.archived_at) return;
  const userId = Number(state.user?.id);
  const { data, save } = preferences(userId, diagram.id);
  const explicit = params.getAll('mode');
  const pinned = !!revision && (revision.rev !== diagram.head || params.has('rev'));
  // A fixed image never inherits a live progress overlay, even for the current head.
  let mode = explicit.length === 1 && validMode(explicit[0]) ? explicit[0] : pinned && data.mode === 'progress' ? 'diagram' : data.mode;
  const sidebar = host.querySelector<HTMLElement>('[data-inspector]')!;
  const button = host.querySelector<HTMLButtonElement>('[data-backlinks]')!;
  const img = host.querySelector<HTMLImageElement>('.diagram-preview-surface img');
  const layer = host.querySelector<HTMLElement>('[data-diagram-overlay]');
  const cache = new Map<string, ViewerTarget>();
  let selected = target?.state === 'ok' ? (params.get('anchor') ?? 'whole') : 'whole';
  if (target) cache.set(params.get('anchor') ?? 'whole', target);
  if (layer && page) {
    focusRect(layer, page, target?.focus);
    if (img && target?.state === 'ok' && target.focus) {
      const rect = layer.querySelector<HTMLElement>('[data-diagram-focus]');
      const showAnchor = () => {
        if (!rect?.isConnected || signal.aborted || !img.naturalWidth) return;
        const bounds = rect.getBoundingClientRect();
        if (bounds.top < 0 || bounds.bottom > window.innerHeight || bounds.left < 0 || bounds.right > window.innerWidth)
          rect.scrollIntoView({ block: 'center', inline: 'nearest' });
      };
      if (img.complete) queueMicrotask(showAnchor);
      else img.addEventListener('load', showAnchor, { once: true, signal });
    }
  }
  if (target?.state === 'detached') {
    const notice = host.querySelector<HTMLElement>('[data-detached]')!;
    notice.innerHTML = '指定された要素はこの版にありません。' + lastSeen(target, params.get('anchor') ?? '', diagram.id);
    notice.hidden = false;
  }
  let pending: AnchorTarget | undefined;
  let active = new AbortController();
  let pinGeneration = 0;
  let clickGeneration = 0;
  let resolvingClick = -1;
  signal.addEventListener('abort', () => active.abort(), { once: true });

  function updateAddress() {
    const url = new URL(window.location.href);
    url.searchParams.set('mode', mode);
    if (selected !== 'whole') url.searchParams.set('anchor', selected);
    else url.searchParams.delete('anchor');
    window.history.replaceState(window.history.state, '', url);
  }

  function select(anchor: string, next?: AnchorTarget, bounds?: Box) {
    ++clickGeneration;
    selected = anchor;
    pending = next;
    updateAddress();
    const detached = host.querySelector<HTMLElement>('[data-detached]');
    if (detached) detached.hidden = true;
    const label = sidebar.querySelector('[data-selection]');
    if (label) label.textContent = !pending && selected === 'whole' ? '図全体' : '選択した位置';
    if (page && layer) {
      focusRect(layer, page, bounds ?? cache.get(selected)?.focus);
      for (const pin of layer.querySelectorAll<HTMLElement>('[data-pin]'))
        pin.setAttribute('aria-pressed', String(!pending && pin.dataset.pin === selected));
    }
  }

  async function resolveSelection() {
    if (resolvingClick === clickGeneration) throw new Error('位置を確認中です。選択してからもう一度お試しください。');
    const saved = pending;
    const generation = clickGeneration;
    if (!saved) return selected;
    const { anchor_id }: { anchor_id: string } = await api(diagramsPath(diagram.id) + '/anchors', {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: { rev: revision?.rev, target: saved },
    });
    if (generation !== clickGeneration || signal.aborted) throw new Error('位置が変更されました。もう一度選択してください。');
    select(anchor_id, undefined, saved.kind === 'region' ? saved.bounds : undefined);
    return anchor_id;
  }

  async function drawPins(pins: DiagramPin[], request: AbortSignal) {
    const cancelled = () => request.aborted;
    if (!layer || !page || !revision || cancelled()) return;
    const generation = ++pinGeneration;
    layer.querySelectorAll('[data-pin]').forEach((pin) => pin.remove());
    const missing = pins.map((p) => p.anchor).filter((a) => a !== 'whole' && !cache.has(a));
    for (let index = 0; index < missing.length; index += 50) {
      const ids = missing.slice(index, index + 50);
      const result: { items: ViewerTarget[] } = await api('/api/diagrams/resolve', {
        method: 'POST',
        body: { items: ids.map((anchor_id) => ({ id: diagram.id, anchor_id, rev: revision.rev })) },
      });
      if (request.aborted || generation !== pinGeneration || !layer.isConnected) return;
      result.items.forEach((item, i) => cache.set(ids[i], item));
    }
    for (const pin of pins) {
      const pos = cache.get(pin.anchor);
      if (pos?.state === 'detached') {
        for (const row of pin.relatedRows ?? [pin.row]) {
          if (row.querySelector('[data-missing]')) continue;
          const note = document.createElement('small');
          note.dataset.missing = '';
          note.innerHTML = 'この版に位置なし。' + lastSeen(pos, pin.anchor, diagram.id);
          row.append(note);
        }
      }
      if (pin.anchor !== 'whole' && (pos?.state !== 'ok' || pos.page_id !== page.page_id)) continue;
      if (!pending && pin.anchor === selected && pos?.focus) focusRect(layer, page, pos.focus);
      const el = document.createElement('button');
      el.type = 'button';
      el.dataset.pin = pin.anchor;
      el.textContent = pin.label;
      el.setAttribute('aria-pressed', String(!pending && selected === pin.anchor));
      if (pos?.focus) {
        const { x, y, w } = project(pos.focus, page);
        el.style.left = Math.min(100, Math.max(0, x + w)) + '%';
        el.style.top = Math.min(100, Math.max(0, y)) + '%';
        el.style.transform = `translate(${x + w > 50 ? '-100%' : '0'}, ${y > 50 ? '-100%' : '0'})`;
      } else if (pin.anchor === 'whole') el.style.left = '0';
      else el.style.right = '0';
      el.onclick = () => {
        select(pin.anchor);
        pin.row.tabIndex = -1;
        pin.row.focus();
      };
      layer.append(el);
    }
  }

  function canSelect() {
    return mode === 'review' ? capabilities.can_comment : mode === 'links' && !pinned && canLink(detail);
  }

  async function clickPreview(event: MouseEvent) {
    if (!page || !img || !revision) return;
    const edit = mode === 'diagram' && diagram.format === 'scene' && !pinned && capabilities.can_edit && !!revision.manifest_url;
    if (!edit && !canSelect()) return;
    const bounds = img.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const seq = ++clickGeneration;
    resolvingClick = seq;
    const [left, top, width, height] = page.world_bounds;
    const x = left + ((event.clientX - bounds.left) * width) / bounds.width;
    const y = top + ((event.clientY - bounds.top) * height) / bounds.height;
    let hit: { id: string; bounds: Box } | undefined;
    const url = revision.manifest_url;
    if (url?.startsWith(diagramsPath(diagram.id) + '/revisions/')) {
      const res = await fetch(url, { signal, credentials: 'same-origin' });
      if (!res.ok) throw new Error('図形の情報を取得できません。');
      const manifest: { pages: Array<{ pageId: string; elements: Array<{ id: string; bounds: Box }> }> } = await res.json();
      if (signal.aborted || seq !== clickGeneration || !img.isConnected) return;
      const elements = manifest.pages.find((record) => record.pageId === page.page_id)?.elements ?? [];
      hit = elements.findLast(({ bounds: [bx, by, bw, bh] }) => x >= bx && x <= bx + bw && y >= by && y <= by + bh);
    }
    if (edit) {
      const query = new URLSearchParams({ page: page.page_id });
      if (hit) query.set('element', hit.id);
      navigate('/diagrams/' + encodeURIComponent(diagram.id) + '/edit?' + query);
    } else if (hit) {
      select('whole', { kind: 'element', pageId: page.page_id, elementId: hit.id }, hit.bounds);
    } else {
      // Commenters can target a region without downloading an editor-only manifest.
      const w = Math.min(width, (width * 20) / bounds.width),
        h = Math.min(height, (height * 20) / bounds.height);
      const region: Box = [
        Math.max(left, Math.min(left + width - w, x - w / 2)),
        Math.max(top, Math.min(top + height - h, y - h / 2)),
        w,
        h,
      ];
      select('whole', { kind: 'region', pageId: page.page_id, bounds: region }, region);
    }
  }

  if (img)
    img.onclick = (event) => {
      const picking = clickPreview(event);
      const request = clickGeneration;
      void picking.catch((e: unknown) => {
        if (request === resolvingClick) resolvingClick = -1;
        if (!signal.aborted) toast(e instanceof Error ? e.message : '位置を選択できません。', 'error');
      });
    };

  function setOption(key: DisplayOption, value: boolean) {
    data[key] = value;
    save();
  }

  function render() {
    active.abort();
    active = new AbortController();
    ++clickGeneration;
    const request = active.signal;
    layer?.querySelectorAll('[data-pin]').forEach((el) => el.remove());
    for (const control of host.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
      control.setAttribute('aria-pressed', String(control.dataset.mode === mode));
      control.onclick = () => {
        if (!validMode(control.dataset.mode) || mode === control.dataset.mode) return;
        mode = control.dataset.mode;
        data.mode = mode;
        save();
        updateAddress();
        render();
      };
    }
    for (const link of host.querySelectorAll<HTMLAnchorElement>('.diagrams-pages a')) {
      const url = new URL(link.href);
      url.searchParams.set('mode', mode);
      link.dataset.nav = link.href = url.pathname + url.search;
    }
    if (img)
      img.title = canSelect()
        ? 'クリックして対象の図形・範囲を選択'
        : mode === 'diagram' && diagram.format === 'scene' && capabilities.can_edit && !pinned && revision?.manifest_url
          ? '図形をクリックして編集画面でフォーカス'
          : '';
    button.hidden = mode !== 'links';
    sidebar.hidden = mode === 'diagram';
    sidebar.replaceChildren();
    if (mode === 'diagram') return;
    if (canSelect() && revision) {
      sidebar.innerHTML = `<p>図をクリックして対象を選択できます。</p>
      <div class="diagrams-bar">対象：<strong data-selection>${selected === 'whole' && !pending ? '図全体' : '選択した位置'}</strong>
      <button type="button" class="btn btn-sm" data-reset>図全体に戻す</button></div>`;
      sidebar.querySelector<HTMLButtonElement>('[data-reset]')!.onclick = () => select('whole');
    }
    const panel = document.createElement('div');
    const refs = document.createElement('div');
    sidebar.append(panel, refs);
    const context: InspectorContext = {
      userId,
      pinned,
      options: data,
      setOption,
      signal: request,
      anchor: resolveSelection,
      pins(pins) {
        void drawPins(pins, request).catch(() => {
          if (!request.aborted) toast('図のピンを取得できません。右の一覧から確認できます。', 'error');
        });
      },
      compare: () => host.querySelector<HTMLButtonElement>('[data-history]')?.click(),
    };
    async function open(el: HTMLElement, kind: Exclude<Mode, 'diagram'> | 'backlinks') {
      el.textContent = '読み込み中…';
      try {
        const { mountDiagramInspector } = await import('./inspect.ts');
        if (!request.aborted && el.isConnected) await mountDiagramInspector(el, detail, kind, context);
      } catch (err) {
        if (!request.aborted && el.isConnected) el.textContent = err instanceof Error ? err.message : '図の情報を取得できません。';
      }
    }
    void open(panel, mode);
    function showSources() {
      button.setAttribute('aria-pressed', String(data.backlinks));
      refs.replaceChildren();
      if (mode !== 'links' || !data.backlinks) return;
      const content = document.createElement('section');
      refs.append(content);
      void open(content, 'backlinks');
    }
    button.onclick = () => {
      setOption('backlinks', !data.backlinks);
      showSources();
    };
    showSources();
  }
  render();
}

export function canLink(detail: DiagramDetail) {
  return detail.capabilities.can_edit && detail.diagram.kind === 'project';
}

function indexScene(scene: Scene) {
  const index = new Map<string, { shape: Shape; page: string }>();
  for (const page of scene.pages) for (const shape of page.elements) index.set(shape.id, { shape, page: page.id });
  return index;
}

export function sceneChanges(old: Scene, fresh: Scene) {
  const before = indexScene(old),
    after = indexScene(fresh);
  const changes = new Map<string, string[]>();
  const note = (id: string, reason: string) => {
    if (!changes.has(id)) changes.set(id, []);
    changes.get(id)!.push(reason);
  };
  for (const id of before.keys()) if (!after.has(id)) note(id, '削除');
  for (const [id, { shape, page }] of after) {
    const previous = before.get(id);
    if (!previous) {
      note(id, '追加');
      continue;
    }
    const prior = previous.shape;
    const placement = (e: Shape) => ('box' in e ? [e.box, e.rotation ?? 0] : e.kind === 'pen' ? e.points : [e.from, e.to, e.via, e.route]);
    const caption = (e: Shape) => (e.kind === 'image' ? e.alt : 'text' in e ? (e.text ?? '') : '');
    const style = (e: Shape) => [e.kind, e.style ?? {}, !!e.locked, !!e.hidden, e.kind === 'image' ? e.assetId : null];
    if (
      previous.page !== page ||
      prior.parentId !== shape.parentId ||
      JSON.stringify(placement(prior)) !== JSON.stringify(placement(shape))
    )
      note(id, '位置');
    if (caption(prior) !== caption(shape)) note(id, '文言');
    if (JSON.stringify(style(prior)) !== JSON.stringify(style(shape))) note(id, 'スタイル');
  }
  const summary = ['追加', '削除', '位置', '文言', 'スタイル'].map(
    (reason) => reason + ' ' + [...changes.values()].filter((labels) => labels.includes(reason)).length
  );
  return { summary: summary.join('・'), changes };
}
