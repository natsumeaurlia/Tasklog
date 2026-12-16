import { copySelection, moveSelection } from '../../spec/diagrams/commands.ts';
import { createId, isScene, parseScene } from '../../spec/diagrams/scene.ts';
import type { AnchorTarget, Box, Page, Point, Scene, Shape } from '../../spec/diagrams/scene.ts';
import { attachImeGuard, isImeComposing } from '../ime.ts';
import { mountCanvas } from './canvas.ts';
import type { Cursor, Overlay } from './canvas.ts';
import {
  align,
  arrangeSelection,
  createShape,
  duplicatePage,
  editPage,
  iconPlacement,
  insertShape,
  makeGroup,
  noteGrid,
  removeFrom,
  reorder,
  shapeName,
  splitGroup,
  topLevel,
  transform,
  updatePage,
} from './editor-commands.ts';
import { midpoint } from '../../spec/diagrams/geometry.ts';
import type { Tool, View } from './editor-geometry.ts';
import { bindGestures, clientPoint, creationBox } from './editor-gestures.ts';
import { editLabel } from './editor-input.ts';
import type { InlineEdit } from './editor-input.ts';
import { readImage } from './editor-paint.ts';
import type { ImageLoader, Preview } from './editor-paint.ts';
import { mountPanel, shortcuts } from './editor-panel.ts';
import type { LayoutAction, PanelEvents } from './editor-panel.ts';
import { editorHistory } from './history.ts';
import type { EditorState } from './history.ts';
import { openIconPicker } from './icon-picker.ts';
import { openTemplateLibrary } from './template-library.ts';
import './editor.css';

export interface EditorOptions {
  onChange(scene: Scene): void;
  readOnly?: boolean;
  loadImage?: ImageLoader;
  saveImage?: (file: File) => Promise<string>;
  onTargetChange?: (target: AnchorTarget) => void;
  onSelectionCount?: (count: number) => void;
  onExit?: () => void;
  onPresence?: (pageId: string, point: Point, selectedIds: string[]) => void;
  history?: { undo(): void; redo(): void };
}

export interface DiagramEditor {
  getScene(): Scene;
  getTarget(): AnchorTarget;
  getSelection(): { pageId: string; ids: string[] };
  getPreview(pageId: string, source?: Scene, maxPixels?: number): Promise<Preview>;
  focus(target: AnchorTarget): void;
  setReadOnly(value: boolean): void;
  applyRemote(scene: Scene): void;
  retryImages(): void;
  setPresence(peers: Cursor[]): void;
  updatePresence(peer: { actor: number; pageId: string; point: Point; selectedIds: string[] }): void;
  flush(): boolean;
  dispose(): void;
}

export function mountDiagramEditor(host: HTMLElement, initial: Scene, opts: EditorOptions): DiagramEditor {
  const local = editorHistory();
  const controller = new AbortController();
  const { signal } = controller;
  const pageViews = new Map<string, View>();
  const remote = new Map<string, { cursor: Cursor; timer: number }>();
  let scene = parseScene(initial);
  let selected: string[] = [],
    region: Box | undefined,
    scope: string | undefined;
  let tool: Tool = 'select',
    readOnly = !!opts.readOnly,
    space = false;
  let inline: InlineEdit | undefined;
  let pointerAt = -Infinity;
  let peers: Cursor[] = [];
  let feedback: Pick<Overlay, 'motion' | 'marquee' | 'hint' | 'guides'> = {};
  let clipboard: { token: string; page: Page; ids: string[] } | undefined;
  let epoch = 0;

  const panel = mountPanel(
    host,
    {
      action,
      tool: choose,
      page(id) {
        if (!goToPage(id)) render();
      },
      rename(name, pageId) {
        if (readOnly || pageId !== canvas.index.page.id) return;
        if (!name || name === canvas.index.page.name) {
          render();
          return;
        }
        commitPage({ ...canvas.index.page, name });
      },
      select(id, extend) {
        const box = canvas.index.boxes.get(id);
        if (!box) return;
        const item = canvas.index.byId.get(id)!;
        scope = item.parentId;
        select(extend ? (selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]) : [id]);
        canvas.focus(box);
        stage.focus({ preventScroll: true });
        panel.setSheet(false);
      },
      update(changes) {
        commitPage(editPage(canvas.index.page, changes));
      },
      style(style) {
        const changes = selected.map((id) => {
          const shape = canvas.index.byId.get(id)!;
          return { ...shape, style: { ...shape.style, ...style } };
        });
        commitPage(editPage(canvas.index.page, changes));
      },
      geometry(box, angle) {
        const shape = canvas.index.byId.get(selected[0]);
        if (shape && 'box' in shape) {
          const changes = transform(canvas.index, selected, shape.box, box, angle - (shape.rotation ?? 0));
          commitPage(editPage(canvas.index.page, changes));
        }
      },
      align(axis, factor) {
        try {
          const next = align(canvas.index, selected, axis, factor);
          if (next !== canvas.index.page) commitPage(next);
        } catch (err) {
          if (!(err instanceof Error)) throw err;
          panel.notify(err.message);
        }
        stage.focus({ preventScroll: true });
      },
    },
    !!opts.saveImage && !!opts.loadImage
  );
  const { stage, root } = panel;
  const detachIme = attachImeGuard(root);
  const canvas = mountCanvas(stage, scene.pages[0], {
    loadImage: opts.loadImage,
    onError: panel.notify,
    onView(view) {
      panel.updateZoom(view.zoom);
      inline?.position();
    },
  });
  const gestures = bindGestures(
    stage,
    canvas,
    {
      tool: () => tool,
      selection: () => selected,
      scope: () => scope,
      readOnly: () => readOnly,
      space: () => space,
      trackPointer: !!opts.onPresence,
      flush: () => inline?.finish(true) ?? true,
      feedback(next) {
        feedback = next;
        overlay();
      },
      select(ids, box) {
        if (box) tool = 'select';
        if (!ids.length && !box && scope) scope = undefined;
        select(ids, box);
      },
      commit(page, ids, edit) {
        tool = 'select';
        if (commitPage(page, ids) && edit) beginEdit(edit);
      },
      open(shape, point) {
        if (shape.kind === 'group') {
          scope = shape.id;
          const child = canvas.index.hit(point, 6 / canvas.view.zoom, scope);
          select(child ? [child.id] : []);
        } else beginEdit(shape.id);
      },
      pointer(point) {
        if (opts.onPresence && performance.now() - pointerAt >= 100) {
          pointerAt = performance.now();
          opts.onPresence(canvas.index.page.id, point, selected.slice(0, 64));
        }
      },
    },
    signal
  );

  function target(): AnchorTarget {
    const pageId = canvas.index.page.id;
    if (region) return { kind: 'region', pageId, bounds: [...region] };
    if (selected.length === 1) return { kind: 'element', pageId, elementId: selected[0] };
    if (selected.length > 1) return { kind: 'region', pageId, bounds: canvas.index.bounds(selected) };
    return { kind: 'page', pageId };
  }
  function overlay() {
    canvas.overlay({ ...feedback, selected, readOnly, region, editing: inline?.id, peers });
  }
  function render() {
    opts.onSelectionCount?.(readOnly ? 0 : selected.length);
    panel.render({
      index: canvas.index,
      scene,
      selected,
      scope,
      tool,
      readOnly,
      canUndo: !!opts.history || local.canUndo,
      canRedo: !!opts.history || local.canRedo,
      hasRegion: !!region,
    });
    overlay();
  }
  function select(ids: string[], bounds?: Box) {
    const { index } = canvas;
    selected = Array.from(new Set(ids)).filter((id) => index.byId.has(id) && !index.hidden.has(id) && !index.locked.has(id));
    region = bounds;
    if (scope && (!index.byId.has(scope) || index.locked.has(scope) || index.hidden.has(scope))) scope = undefined;
    render();
    opts.onTargetChange?.(target());
  }
  function choose(next: Tool) {
    if (readOnly && next !== 'hand' && next !== 'select' && next !== 'region') return;
    gestures.cancel();
    tool = next;
    if (tool !== 'select' && tool !== 'hand') select([]);
    else render();
    stage.focus({ preventScroll: true });
    panel.setSheet(false);
  }
  function viewportCenter(): Point {
    return [canvas.size[0] / 2, canvas.size[1] / 2];
  }
  function fit() {
    if (!canvas.index.page.elements.length) canvas.setView({ zoom: 1, pan: viewportCenter() });
    else canvas.focus(canvas.index.bounds());
  }
  function snapshot(): EditorState {
    return { scene, pageId: canvas.index.page.id, selected };
  }
  function display(next: EditorState, keepRegion?: Box) {
    const previous = canvas.index.page;
    const page = next.scene.pages.find((p) => p.id === next.pageId) ?? next.scene.pages[0];
    const changePage = previous.id !== page.id;
    if (changePage) {
      pageViews.set(previous.id, canvas.view);
      scope = undefined;
    }
    scene = next.scene;
    if (page !== previous) canvas.load(page);
    if (changePage) {
      const view = pageViews.get(page.id);
      if (view) canvas.setView(view);
      else fit();
    }
    select(next.selected, changePage ? undefined : keepRegion);
  }
  function commit(next: EditorState) {
    if (readOnly || signal.aborted) return false;
    if (!isScene(next.scene)) {
      render();
      panel.notify('変更を反映できません。図のサイズや要素の参照を確認してください。');
      return false;
    }
    if (!opts.history) local.record(snapshot());
    display(next);
    opts.onChange(structuredClone(scene));
    return true;
  }
  function commitPage(page: Page, ids = selected) {
    return commit({ scene: updatePage(scene, page), pageId: page.id, selected: ids });
  }
  function goToPage(id: string) {
    if (panel.isComposing() || (inline && !inline.finish(true))) return false;
    if (!scene.pages.some((page) => page.id === id)) return false;
    gestures.cancel();
    display({ scene, pageId: id, selected: [] });
    return canvas.index.page.id === id;
  }
  function history(direction: 'undo' | 'redo') {
    if (readOnly) return;
    gestures.cancel();
    if (opts.history) {
      opts.history[direction]();
      return;
    }
    const next = local[direction](snapshot());
    if (!next) return;
    display(next);
    opts.onChange(structuredClone(scene));
  }
  function beginEdit(id: string) {
    if (readOnly || (inline && !inline.finish(true))) return;
    const shape = canvas.index.byId.get(id);
    if (!shape || canvas.index.hidden.has(id) || canvas.index.locked.has(id)) return;
    select([id]);
    inline = editLabel(stage, canvas, shape, (value, originalText) => {
      inline = undefined;
      overlay();
      const current = canvas.index.byId.get(id);
      if (!current || value === undefined || current.kind === 'image' || current.kind === 'pen' || value === (current.text ?? '')) return;
      // Do not let a stale local control overwrite a remote text change.
      if (canvas.index.locked.has(id) || canvas.index.hidden.has(id)) return;
      if (
        (current.text ?? '') !== originalText &&
        !window.confirm('編集中に別の人が文字を変更しました。自分が入力した文字で上書きしますか？')
      )
        return;
      commitPage(editPage(canvas.index.page, [{ ...current, text: value }]));
    });
    overlay();
  }
  function report(cause: unknown) {
    if (!signal.aborted) panel.notify(cause instanceof Error ? cause.message : '図を処理できませんでした。');
  }
  async function insertImage(file: File, point: Point) {
    const id = canvas.index.page.id;
    const current = epoch;
    if (!opts.saveImage || !opts.loadImage || readOnly) return;
    const image = await readImage(file);
    const ratio = Math.min(1, 480 / Math.max(image.width, image.height));
    const w = image.width * ratio,
      h = image.height * ratio;
    image.close();
    if (signal.aborted || current !== epoch || !scene.pages.some((page) => page.id === id)) return;
    panel.notify('画像を保存しています');
    const assetId = await opts.saveImage(file);
    const page = scene.pages.find((page) => page.id === id);
    if (!page || current !== epoch) return;
    const shape: Shape = { id: createId('e'), kind: 'image', box: [point[0] - w / 2, point[1] - h / 2, w, h], assetId, alt: file.name };
    const updated = page === canvas.index.page ? insertShape(canvas.index, shape) : editPage(page, [shape]);
    commit({
      scene: updatePage(scene, updated),
      pageId: canvas.index.page.id,
      selected: id === canvas.index.page.id ? [shape.id] : selected,
    });
  }
  function appendCopies(page: Page, ids: string[]) {
    const copies = copySelection(page, ids);
    scope = undefined;
    commitPage(editPage(canvas.index.page, copies), topLevel(copies));
  }

  let command = 0;
  async function arrange(name: LayoutAction) {
    const request = command,
      generation = epoch,
      ids = selected,
      { index } = canvas;
    const plan = name === 'mindMap' ? (await import('./layout-mindmap.ts')).mindMap : (await import('./layout.ts'))[name];
    // A lazy chunk can arrive after a page switch, a remote edit, a new
    // selection or a permission change. Never apply a command to a new target.
    if (
      signal.aborted ||
      request !== command ||
      generation !== epoch ||
      index !== canvas.index ||
      ids !== selected ||
      readOnly ||
      gestures.active() ||
      inline ||
      panel.isComposing()
    )
      return;
    const next = arrangeSelection(index, ids, plan);
    if (next === index.page) {
      panel.notify('配置の変更はありません。グループ内のロック・非表示も確認してください。');
      return;
    }
    if (commitPage(next)) {
      if (name !== 'distributeX' && name !== 'distributeY') canvas.focus(canvas.index.bounds(ids));
      panel.setSheet(false);
    }
  }

  function action(name: Parameters<PanelEvents['action']>[0]) {
    command++;
    if (inline && !inline.finish(true)) return;
    const { index } = canvas;
    const { page } = index;
    const item = index.byId.get(selected[0]);
    if (readOnly && !['fit', 'zoomOut', 'zoomIn', 'resetZoom', 'exitGroup'].includes(name)) return;
    gestures.cancel();
    switch (name) {
      case 'fit':
        fit();
        break;
      case 'zoomOut':
        canvas.zoom(viewportCenter(), 0.8);
        break;
      case 'zoomIn':
        canvas.zoom(viewportCenter(), 1.25);
        break;
      case 'resetZoom':
        canvas.zoom(viewportCenter(), 1 / canvas.view.zoom);
        break;
      case 'templates': {
        if (!flush()) return panel.notify('文字の変換を確定してからテンプレートを選んでください。');
        const empty = !page.elements.length;
        openTemplateLibrary(host, {
          signal,
          useLabel: empty ? 'このページに追加' : '新しいページに追加',
          onUse(template) {
            if (readOnly || signal.aborted) return;
            const current = canvas.index.page;
            if (current.id !== page.id || (empty && current.elements.length)) {
              panel.notify('編集中のページが変わりました。テンプレートを選び直してください。');
              return;
            }
            const next = template.pages[0];
            // Preserve the blank page's identity so links and other room participants stay on it.
            if (empty) {
              if (commitPage({ ...current, elements: next.elements }, [])) fit();
            } else {
              const pages = scene.pages.slice();
              pages.splice(pages.indexOf(current) + 1, 0, next);
              commit({ scene: { ...scene, pages }, pageId: next.id, selected: [] });
            }
            choose('select');
          },
        });
        break;
      }
      case 'removeIcon': {
        if (item?.kind !== 'rect' || !item.icon || selected.length !== 1) return;
        const next = { ...item };
        delete next.icon;
        if (!next.text && !next.style?.width && next.style?.fill === 'transparent') next.style = { ...next.style, width: 2 };
        commitPage(editPage(page, [next]));
        break;
      }
      case 'icon':
      case 'changeIcon': {
        if (!flush()) return panel.notify('文字の変換を確定してからアイコンを選んでください。');
        const replace = name === 'changeIcon';
        const pageId = page.id;
        openIconPicker(signal, replace, (icon, text, color) => {
          if (readOnly || signal.aborted) return;
          const current = canvas.index;
          if (current.page.id !== pageId) return panel.notify('ページが変わりました。アイコンを選び直してください。');
          if (replace) {
            const target = item && current.byId.get(item.id);
            if (
              target?.kind !== 'rect' ||
              selected.length !== 1 ||
              selected[0] !== target.id ||
              current.locked.has(target.id) ||
              current.hidden.has(target.id)
            )
              return panel.notify('図形が変わりました。対象を選び直してください。');
            commitPage(editPage(current.page, [{ ...target, icon }]));
          } else {
            const box = iconPlacement(current, canvas.toWorld(viewportCenter()), text);
            const shape: Shape = {
              id: createId('e'),
              kind: 'rect',
              icon,
              box,
              text,
              style: { width: 0, fill: 'transparent', stroke: color ?? '#364b70', fontSize: 14 },
            };
            if (commitPage(insertShape(current, shape), [shape.id])) {
              const [left, top] = canvas.toScreen([box[0], box[1]]);
              if (
                left < 0 ||
                top < 0 ||
                left + box[2] * canvas.view.zoom > canvas.size[0] ||
                top + box[3] * canvas.view.zoom > canvas.size[1]
              )
                canvas.focus(box);
            }
          }
          choose('select');
        });
        break;
      }
      case 'image':
        panel.inputs.click();
        break;
      case 'undo':
      case 'redo':
        history(name);
        break;
      case 'addPage':
      case 'duplicatePage': {
        const next =
          name === 'addPage' ? { id: createId('p'), name: 'ページ ' + (scene.pages.length + 1), elements: [] } : duplicatePage(page);
        const pages = scene.pages.slice();
        pages.splice(pages.indexOf(page) + 1, 0, next);
        commit({ scene: { ...scene, pages }, pageId: next.id, selected: [] });
        break;
      }
      case 'deletePage': {
        if (scene.pages.length <= 1 || !window.confirm('「' + page.name + '」を削除しますか？')) return;
        const pages = scene.pages.filter((p) => p.id !== page.id);
        commit({ scene: { ...scene, pages }, pageId: pages[Math.max(0, scene.pages.indexOf(page) - 1)].id, selected: [] });
        break;
      }
      case 'selectAll': {
        const ids = new Set<string>();
        for (const shape of page.elements) {
          const hit = index.selectable(shape, scope);
          if (hit) ids.add(hit.id);
        }
        select(Array.from(ids));
        break;
      }
      case 'exitGroup':
        if (scope) {
          const id = scope;
          scope = index.byId.get(id)?.parentId;
          select([id]);
        }
        break;
      case 'distributeX':
      case 'distributeY':
      case 'layoutGrid':
      case 'flowRight':
      case 'flowDown':
      case 'mindMap':
        void arrange(name).catch(report);
        break;
      case 'group':
      case 'ungroup': {
        const next = name === 'group' ? makeGroup(index, selected) : item && splitGroup(index, item);
        if (next) commitPage(next.page, next.selected);
        else panel.notify('同じ階層にある要素を選んでください。');
        break;
      }
      case 'copy':
        if (selected.length) appendCopies(page, selected);
        break;
      case 'delete':
        if (selected.length) commitPage(removeFrom(page, selected), []);
        break;
      case 'toFront':
      case 'toBack':
        if (selected.length) commitPage(reorder(index, selected, name === 'toFront'));
        break;
      case 'text':
        if (item) {
          panel.setSheet(false);
          beginEdit(item.id);
        }
        return;
      case 'waypoint':
      case 'removeWaypoint': {
        if (item?.kind !== 'connector') return;
        const via = item.via.slice();
        if (name === 'waypoint') via.push(midpoint(index.paths.get(item.id)!));
        else via.pop();
        commitPage(editPage(page, [{ ...item, via }]));
        break;
      }
    }
    stage.focus({ preventScroll: true });
  }

  function key(e: KeyboardEvent) {
    if (e.target !== stage || isImeComposing(e)) return;
    const mod = e.metaKey || e.ctrlKey,
      letter = e.key.toLowerCase();
    const { index } = canvas;
    const delta = e.shiftKey ? 10 : 1;
    const arrows: Record<string, Point> = { arrowup: [0, -delta], arrowdown: [0, delta], arrowleft: [-delta, 0], arrowright: [delta, 0] };
    if (letter === 'escape') {
      if (gestures.active()) gestures.cancel();
      else if (selected.length || region) select([]);
      else if (scope) action('exitGroup');
      else if (tool !== 'select') choose('select');
      else opts.onExit?.();
    } else if (letter === ' ') {
      space = true;
      stage.classList.add('tld-space');
    } else if (mod && letter === 'z') action(e.shiftKey ? 'redo' : 'undo');
    else if (mod && letter === 'y') action('redo');
    else if (mod && letter === 'a') action('selectAll');
    else if (mod && letter === 'd') action('copy');
    else if (mod && letter === 'g') action(e.shiftKey ? 'ungroup' : 'group');
    else if (mod) return;
    else if (letter === 'backspace' || letter === 'delete') action('delete');
    else if (letter === 'enter' && selected.length === 1) action('text');
    else if (letter === 'enter' && !readOnly && tool !== 'select' && tool !== 'hand' && tool !== 'region' && tool !== 'pen') {
      const p = canvas.toWorld(viewportCenter());
      const shape: Shape =
        tool === 'connector'
          ? {
              id: createId('e'),
              kind: 'connector',
              route: 'orthogonal',
              from: { point: [p[0] - 80, p[1]] },
              to: { point: [p[0] + 80, p[1]] },
              via: [],
            }
          : createShape(tool, creationBox(tool, p), scope);
      gestures.cancel();
      tool = 'select';
      if (commitPage(insertShape(index, shape), [shape.id]) && (shape.kind === 'text' || shape.kind === 'note')) beginEdit(shape.id);
    } else if (letter === '+' || letter === '=') action('zoomIn');
    else if (letter === '-') action('zoomOut');
    else if (letter === '0') action('fit');
    else if (Object.hasOwn(arrows, letter)) {
      if (selected.length && !readOnly) commitPage(editPage(index.page, moveSelection(index.page, selected, arrows[letter])));
      else {
        const [x, y] = arrows[letter],
          { zoom, pan } = canvas.view;
        canvas.setView({ zoom, pan: [pan[0] - x * 24, pan[1] - y * 24] });
      }
    } else if (Object.hasOwn(shortcuts, letter)) choose(shortcuts[letter as keyof typeof shortcuts]);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  function releaseSpace() {
    space = false;
    stage.classList.remove('tld-space');
  }
  function writeClipboard(e: ClipboardEvent) {
    if (!selected.length || !e.clipboardData || e.target !== stage || readOnly) return;
    e.preventDefault();
    clipboard = { token: crypto.randomUUID(), page: canvas.index.page, ids: selected };
    e.clipboardData.setData('application/x-tasklog-selection', clipboard.token);
    e.clipboardData.setData('text/plain', selected.map((id) => shapeName(canvas.index.byId.get(id)!)).join('\n'));
    if (e.type === 'cut') action('delete');
  }
  function paste(e: ClipboardEvent) {
    const data = e.clipboardData;
    if (!data || e.target !== stage || readOnly) return;
    e.preventDefault();
    if (clipboard && data.getData('application/x-tasklog-selection') === clipboard.token) {
      appendCopies(clipboard.page, clipboard.ids);
      return;
    }
    const position = canvas.toWorld(viewportCenter());
    const image = Array.from(data.files).find((file) => file.type.startsWith('image/'));
    if (image) {
      void insertImage(image, position).catch(report);
      return;
    }
    const text = data.getData('text/plain');
    if (!text) return;
    try {
      const items: Shape[] =
        text.includes('\t') && window.confirm('表の各セルを付箋として貼り付けますか？')
          ? noteGrid(text, position)
          : [{ ...createShape('text', [position[0] - 120, position[1] - 36, 240, 72]), text }];
      if (items.length) commitPage(editPage(canvas.index.page, items), topLevel(items));
    } catch (cause) {
      report(cause);
    }
  }
  stage.addEventListener('keydown', key, { signal });
  root.addEventListener(
    'keyup',
    (e) => {
      if (e.key === ' ') releaseSpace();
    },
    { signal }
  );
  window.addEventListener('blur', releaseSpace, { signal });
  stage.addEventListener('copy', writeClipboard, { signal });
  stage.addEventListener('cut', writeClipboard, { signal });
  stage.addEventListener('paste', paste, { signal });
  stage.addEventListener(
    'dragover',
    (e) => {
      if (!readOnly && opts.saveImage) e.preventDefault();
    },
    { signal }
  );
  stage.addEventListener(
    'drop',
    (e) => {
      e.preventDefault();
      const file = e.dataTransfer?.files[0];
      if (file) void insertImage(file, canvas.toWorld(clientPoint(stage, e))).catch(report);
    },
    { signal }
  );
  panel.inputs.addEventListener(
    'change',
    () => {
      const file = panel.inputs.files?.[0];
      panel.inputs.value = '';
      if (file) void insertImage(file, canvas.toWorld(viewportCenter())).catch(report);
    },
    { signal }
  );

  function updatePeers() {
    peers = Array.from(remote.values(), (entry) => entry.cursor);
    overlay();
  }
  function clearPeers() {
    for (const entry of remote.values()) clearTimeout(entry.timer);
    remote.clear();
  }

  function flush(): boolean {
    return !panel.isComposing() && (inline?.finish(true) ?? true);
  }

  fit();
  render();
  return {
    getScene: () => structuredClone(scene),
    getTarget: target,
    getSelection: () => ({ pageId: canvas.index.page.id, ids: readOnly ? [] : selected.slice() }),
    getPreview(pageId, source = scene, maxPixels) {
      const page = source.pages.find((p) => p.id === pageId);
      if (!page) return Promise.reject(new Error('ページが見つかりません。'));
      return canvas.getPreview(page, maxPixels);
    },
    flush,
    focus(anchor) {
      const pageId = anchor.kind === 'whole' ? scene.pages[0].id : anchor.pageId;
      const page = scene.pages.find((p) => p.id === pageId);
      if (!page || (anchor.kind === 'element' && !page.elements.some((s) => s.id === anchor.elementId))) {
        panel.notify('この版では参照先が見つかりません。');
        return;
      }
      if (!goToPage(pageId)) return;
      if (anchor.kind === 'region') {
        select([], anchor.bounds);
        canvas.focus(anchor.bounds);
      } else if (anchor.kind === 'element') {
        const box = canvas.index.boxes.get(anchor.elementId);
        if (!box) return;
        select([anchor.elementId]);
        canvas.focus(box);
      } else fit();
    },
    setReadOnly(value) {
      if (readOnly === value) return;
      epoch++;
      readOnly = value;
      if (readOnly) {
        inline?.finish(false);
        clipboard = undefined;
      }
      gestures.cancel();
      tool = 'select';
      render();
    },
    retryImages: () => canvas.retryImages(),
    applyRemote(next) {
      const parsed = parseScene(next);
      const pageId = canvas.index.page.id;
      gestures.reconcile(parsed.pages.find((p) => p.id === pageId));
      local.clear();
      display({ scene: parsed, pageId, selected }, region);
      if (inline) {
        if (!selected.includes(inline.id)) inline.finish(false);
        else inline.position();
      }
    },
    setPresence(cursors) {
      clearPeers();
      peers = cursors;
      overlay();
    },
    updatePresence(p) {
      const id = String(p.actor);
      clearTimeout(remote.get(id)?.timer);
      const cursor = { id, name: '共同編集中 ' + id, pageId: p.pageId, point: p.point, selectedIds: p.selectedIds };
      const timer = window.setTimeout(() => {
        remote.delete(id);
        updatePeers();
      }, 10000);
      remote.set(id, { cursor, timer });
      updatePeers();
    },
    dispose() {
      if (signal.aborted) return;
      epoch++;
      controller.abort();
      gestures.cancel();
      inline?.finish(false);
      detachIme();
      clearPeers();
      canvas.dispose();
      local.clear();
      root.remove();
    },
  };
}
