import { api, esc, navigate, state, toast } from '../api.ts';
import type { AnchorTarget, Box, Scene, Shape } from '../../spec/diagrams/scene.ts';
import { diagramsPath, type DiagramDetail, type PreviewPage } from './client.ts';
import { icon } from '../icons.ts';
import { openDiagramPanel } from './dialog.ts';
// Load the inspector with the diagram route so its assets use the router's single reload on deployment.
import { mountDiagramInspector } from './inspect.ts';
import './view-modes.css';

const modes = {
  diagram: ['eye', '図のみ', '図を広く表示'],
  links: ['link', '関連課題', '図と課題のつながり'],
  progress: ['gantt', '課題の進捗', '担当者・期限・状態'],
  review: ['comment', 'レビュー', '指摘を追加・解決'],
} as const;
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
  caption?: string;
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
  showLinks(): void;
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

export function modeControls({ diagram, capabilities, revision }: DiagramDetail, params: URLSearchParams) {
  const project = diagram.kind === 'project';
  return `<div role="group" class="diagram-modes" aria-label="図の表示モード">
    ${Object.entries(modes)
      .map(([mode, info]) => {
        if (!project && mode === 'progress') return '';
        const [symbol, label, hint] =
          capabilities.can_edit && mode === 'links' && revision?.rev === diagram.head && !params.has('rev')
            ? ['link' as const, '関連課題', '検索・紐付け']
            : mode === 'review' && !capabilities.can_comment
              ? ['comment' as const, 'レビュー', '指摘と返信を読む']
              : info;
        return `<button type="button" data-mode="${mode}" data-${mode} aria-pressed="false" aria-label="${label}" aria-describedby="diagram-mode-${mode}">
        ${icon(symbol, 18)}<strong>${label}</strong><small id="diagram-mode-${mode}">${hint}</small></button>`;
      })
      .join('')}</div>`;
}

function showHelp(host: HTMLElement, detail: DiagramDetail, signal: AbortSignal) {
  const { diagram, capabilities } = detail;
  const project = diagram.kind === 'project';
  const edit = host.querySelector('a[href$="/edit"]');
  const help = host.querySelector<HTMLButtonElement>('[data-view-help]')!;
  help.onclick = () =>
    openDiagramPanel('図の見方と操作', signal, (panel) => {
      const explanations = [
        [edit, edit?.textContent || '図を編集', '最新版の図形・線・文字を変更します。'],
        [
          true,
          '変更履歴',
          '保存した版を開き、最新版と比較します。' + (capabilities.can_manage ? '復元すると新しい版が増え、現在の版も残ります。' : ''),
        ],
        [
          host.querySelector('[data-subscription]'),
          '更新を購読',
          '作図ボードの「購読中の更新」で、新しく保存された版を確認できます。もう一度押すと解除できます。',
        ],
        [
          host.querySelector('[data-public-crops]'),
          '範囲を外部共有',
          'この版の一部を画像にして、課題またはプロジェクトの共有リンクに追加します。',
        ],
        [
          true,
          '関連課題',
          capabilities.can_edit
            ? '最新版の図全体や選んだ場所に、件名や課題キーで検索した課題を紐付けます。' +
              (project ? 'このプロジェクトに新しく課題を作ることもできます。' : '')
            : 'この図に紐付いた課題を確認できます。',
        ],
        [project, '課題の進捗', '関連課題の現在の担当者・期限・状態を、図の上と一覧で確認します。'],
        [true, '参照元', 'この図が貼られた課題、コメント、Wiki、ドキュメントを確認します。'],
        [
          true,
          'レビュー',
          capabilities.can_comment
            ? '図全体や選んだ場所に修正点を書き込みます。返信で相談し、対応が終わったら解決済みにします。'
            : 'この版までに寄せられた指摘と返信を確認できます。',
        ],
        [host.querySelector('[data-diagram-settings]'), '図の設定', 'この図で投票を使うかどうかを管理者が設定できます。'],
        [
          host.querySelector('[data-votes]:not([hidden])'),
          '投票',
          '表示中の版に集まった票を確認します。編集権限があれば自分の票を追加・取り消しできます。',
        ],
      ] as const;
      panel.innerHTML = `<dl class="diagram-help">${explanations
        .filter(([show]) => show)
        .map(([, label, body]) => `<dt>${esc(label)}</dt><dd>${esc(body)}</dd>`)
        .join('')}</dl>`;
    });
}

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
  signal: AbortSignal,
  compare: () => void
) {
  const { diagram, capabilities, revision } = detail;
  if (diagram.archived_at) return;
  showHelp(host, detail, signal);
  const projectDiagram = diagram.kind === 'project';
  const userId = Number(state.user?.id);
  const { data, save } = preferences(userId, diagram.id);
  const explicit = params.getAll('mode');
  const pinned = !!revision && (revision.rev !== diagram.head || params.has('rev'));
  // A fixed image never inherits a live progress overlay, even for the current head.
  let mode = explicit.length === 1 && validMode(explicit[0]) ? explicit[0] : pinned && data.mode === 'progress' ? 'diagram' : data.mode;
  if (!projectDiagram && mode === 'progress') mode = 'links';
  const sidebar = host.querySelector<HTMLElement>('[data-inspector]')!;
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
    showSelection();
    for (const key of sidebar.querySelectorAll<HTMLElement>('.diagram-pin-key'))
      key.toggleAttribute('data-active', !pending && selected === key.dataset.anchor);
    if (page && layer) {
      focusRect(layer, page, bounds ?? cache.get(selected)?.focus);
      for (const pin of layer.querySelectorAll<HTMLElement>('[data-pin]'))
        pin.setAttribute('aria-pressed', String(!pending && pin.dataset.pin === selected));
    }
  }

  function showSelection() {
    const label = sidebar.querySelector('[data-selection]');
    const reset = sidebar.querySelector<HTMLButtonElement>('[data-reset]');
    const hint = sidebar.querySelector('[data-selection-hint]');
    if (!label || !reset || !hint) return;
    const whole = !pending && selected === 'whole';
    label.textContent = whole ? '図全体' : pending?.kind === 'element' ? '選択した図形' : '選択した位置';
    reset.hidden = whole;
    hint.textContent = !whole
      ? '青い枠が対象です。図の別の場所を選ぶと変更できます。'
      : mode === 'review'
        ? '図の中をクリックすると、その場所に指摘を付けられます。'
        : '図の中をクリックして場所を変更できます。';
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
    sidebar.querySelectorAll('.diagram-pin-key').forEach((key) => key.remove());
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
    let marker = 0;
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
      const number = String(++marker);
      el.dataset.marker = number;
      el.title = pin.label;
      el.setAttribute('aria-label', (pin.anchor === 'whole' ? '図全体' : '位置' + number) + '、' + pin.label);
      const caption = document.createElement('span');
      caption.textContent = pin.caption ?? pin.label;
      el.append(caption);
      for (const row of new Set(pin.relatedRows ?? [pin.row])) {
        const key = document.createElement('span');
        key.className = 'diagram-pin-key';
        key.textContent = number;
        key.dataset.anchor = pin.anchor;
        key.toggleAttribute('data-active', !pending && selected === pin.anchor);
        key.title = pin.anchor === 'whole' ? '図全体' : '図の位置 ' + number;
        const first = row.querySelector('header') ?? row;
        first.prepend(key);
      }
      el.setAttribute('aria-pressed', String(!pending && selected === pin.anchor));
      if (pos?.focus) {
        const { x, y, w } = project(pos.focus, page);
        el.style.left = Math.min(100, Math.max(0, x + w)) + '%';
        el.style.top = Math.min(100, Math.max(0, y)) + '%';
        el.style.setProperty('--pin-x', x + w > 50 ? '-100%' : '0');
        el.style.setProperty('--pin-y', y > 50 ? '-100%' : '0');
        el.style.setProperty('--marker-x', x + w > 94 ? '-100%' : x + w < 6 ? '0' : '-50%');
        el.style.setProperty('--marker-y', y > 84 ? '-100%' : y < 16 ? '0' : '-50%');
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
    return mode === 'review' ? capabilities.can_comment : mode === 'links' && !pinned && capabilities.can_edit;
  }

  async function clickPreview(event: Pick<MouseEvent, 'clientX' | 'clientY'>) {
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

  const cursor = document.createElement('span');
  cursor.dataset.previewCursor = '';
  cursor.setAttribute('aria-hidden', 'true');
  let cursorX = 0.5,
    cursorY = 0.5;
  function resetCursor() {
    cursor.remove();
    cursorX = cursorY = 0.5;
    showSelection();
  }
  function pick(event: Pick<MouseEvent, 'clientX' | 'clientY'>) {
    resetCursor();
    const picking = clickPreview(event);
    const request = clickGeneration;
    void picking.catch((e: unknown) => {
      if (request === resolvingClick) resolvingClick = -1;
      if (!signal.aborted && request === clickGeneration) toast(e instanceof Error ? e.message : '位置を選択できません。', 'error');
    });
  }
  if (img) {
    img.onclick = pick;
    img.onblur = resetCursor;
    img.onkeydown = (event) => {
      if (img.tabIndex < 0 || !layer || event.altKey || event.ctrlKey || event.metaKey) return;
      const box = img.getBoundingClientRect();
      if (!box.width || !box.height) return;
      if (event.key === 'Escape') return resetCursor();
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (!event.repeat) pick({ clientX: box.left + cursorX * box.width, clientY: box.top + cursorY * box.height });
        return;
      }
      const dx = Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft');
      const dy = Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp');
      if (!dx && !dy) return;
      event.preventDefault();
      ++clickGeneration;
      const step = event.shiftKey ? 1 : 10;
      cursorX = Math.max(0, Math.min(1, cursorX + (dx * step) / box.width));
      cursorY = Math.max(0, Math.min(1, cursorY + (dy * step) / box.height));
      cursor.style.left = cursorX * 100 + '%';
      cursor.style.top = cursorY * 100 + '%';
      if (!cursor.isConnected) layer.append(cursor);
      const hint = sidebar.querySelector('[data-selection-hint]');
      if (hint)
        hint.textContent = `左から${Math.round(cursorX * 100)}%、上から${Math.round(cursorY * 100)}%。Enterで選択、Shift＋矢印で微調整できます。`;
    };
  }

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
    if (img) {
      resetCursor();
      img.title = canSelect()
        ? 'クリックして対象の図形・範囲を選択'
        : mode === 'diagram' && diagram.format === 'scene' && capabilities.can_edit && !pinned && revision?.manifest_url
          ? '図形をクリックして編集画面でフォーカス'
          : '';
      if (img.title) {
        img.tabIndex = 0;
        img.setAttribute('role', 'button');
        img.setAttribute('aria-label', img.alt + '。矢印キーで位置を移動、Enterで' + (canSelect() ? '選択' : '編集'));
      } else {
        img.removeAttribute('tabindex');
        img.removeAttribute('role');
        img.removeAttribute('aria-label');
      }
    }
    sidebar.hidden = mode === 'diagram';
    sidebar.setAttribute('aria-label', modes[mode][1]);
    sidebar.replaceChildren();
    if (mode === 'diagram') return;
    sidebar.scrollTop = 0;
    if (mode === 'review' && revision) {
      sidebar.innerHTML = `<div class="diagram-panel-heading"><h2>第${revision.rev}版のレビュー</h2>
        ${diagram.head > 1 ? `<button type="button" class="btn btn-sm" data-changes aria-haspopup="dialog" title="${pinned && revision.rev < diagram.head ? '表示中の版と最新版を比較します' : '前の版と最新版を比較します'}">${icon('clock', 14)}版を比較</button>` : ''}</div>`;
      const changes = sidebar.querySelector<HTMLButtonElement>('[data-changes]');
      if (changes) changes.onclick = compare;
    }
    if (mode === 'links')
      sidebar.innerHTML = `<div class="diagram-panel-heading"><h2>関連課題</h2>
      <button type="button" class="btn btn-sm" data-backlinks aria-pressed="false" title="この図が貼られた課題や資料を表示します">参照元</button></div>`;
    if (canSelect() && revision && img) {
      sidebar.insertAdjacentHTML(
        'beforeend',
        `<div class="diagram-selection">
        <div><span>${mode === 'review' ? '指摘する場所' : '紐付ける場所'}</span><strong data-selection aria-live="polite"></strong>
        <button type="button" data-reset>図全体に戻す</button></div><p data-selection-hint aria-live="polite"></p></div>`
      );
      showSelection();
      sidebar.querySelector<HTMLButtonElement>('[data-reset]')!.onclick = () => select('whole');
    }
    const panel = document.createElement('div');
    const refs = document.createElement('div');
    panel.className = 'diagram-inspector-content';
    sidebar.append(refs, panel);
    const context: InspectorContext = {
      userId,
      pinned,
      options: data,
      setOption,
      signal: request,
      anchor: resolveSelection,
      pins(pins) {
        void drawPins(pins, request).catch(() => {
          if (!request.aborted) toast('図のピンを取得できません。一覧から確認できます。', 'error');
        });
      },
      showLinks: () => host.querySelector<HTMLButtonElement>('[data-mode=links]')?.click(),
    };
    async function open(el: HTMLElement, kind: Exclude<Mode, 'diagram'> | 'backlinks') {
      el.textContent = '読み込み中…';
      try {
        await mountDiagramInspector(el, detail, kind, context);
      } catch (err) {
        if (!request.aborted && el.isConnected) el.textContent = err instanceof Error ? err.message : '図の情報を取得できません。';
      }
    }
    void open(panel, mode);
    if (mode !== 'links') return;
    const button = sidebar.querySelector<HTMLButtonElement>('[data-backlinks]')!;
    function showSources() {
      button.setAttribute('aria-pressed', String(data.backlinks));
      refs.replaceChildren();
      if (!data.backlinks) return;
      sidebar.scrollTop = 0;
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

function indexScene(scene: Scene) {
  const index = new Map<string, { shape: Shape; page: string }>();
  for (const page of scene.pages) for (const shape of page.elements) index.set(shape.id, { shape, page: page.id });
  return index;
}

export function sceneChanges(old: Scene, fresh: Scene) {
  const before = indexScene(old),
    after = indexScene(fresh);
  // Rank only shapes present on this page in both versions. Inserting one shape
  // must not mark every shape above it as moved.
  const order = (scene: Scene, other: ReturnType<typeof indexScene>) => {
    const ranks = new Map<string, number>();
    for (const page of scene.pages) {
      let rank = 0;
      for (const shape of page.elements) if (other.get(shape.id)?.page === page.id) ranks.set(shape.id, rank++);
    }
    return ranks;
  };
  const previousOrder = order(old, after),
    nextOrder = order(fresh, before);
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
    const placement = (e: Shape) =>
      'box' in e ? [e.box, e.rotation ?? 0] : e.kind === 'pen' ? e.points : [e.from, e.to, e.via, e.route, e.labelAt ?? 0.5];
    const caption = (e: Shape) => (e.kind === 'image' ? e.alt : 'text' in e ? (e.text ?? '') : '');
    const style = (e: Shape) => [
      e.kind,
      e.style ?? {},
      !!e.locked,
      !!e.hidden,
      e.kind === 'image' ? e.assetId : e.kind === 'rect' ? e.icon : null,
    ];
    if (
      previous.page !== page ||
      previousOrder.get(id) !== nextOrder.get(id) ||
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
