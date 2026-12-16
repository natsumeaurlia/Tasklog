import { angle, portPoint, screenToWorld, worldToScreen } from '../../spec/diagrams/geometry.ts';
import type { Box, Page, Point, Shape } from '../../spec/diagrams/scene.ts';
import { center, clampZoom, distance, PageIndex, ports, rotate, simplePath, zoomAt } from './editor-geometry.ts';
import type { BoxShape, Snap, View } from './editor-geometry.ts';
import { imagePool, labelFont, paint, renderPreview, trace } from './editor-paint.ts';
import { prepareIcons } from './icon-fonts.ts';
import type { ImageLoader, Preview } from './editor-paint.ts';

export interface Cursor {
  id: string;
  name: string;
  pageId: string;
  point: Point;
  selectedIds: string[];
}

export type Handle =
  { kind: 'corner'; corner: number } | { kind: 'rotate' } | { kind: 'end'; end: 'from' | 'to' } | { kind: 'via'; via: number };
interface Control {
  handle: Handle;
  point: Point;
}
export interface Overlay {
  selected: string[];
  readOnly: boolean;
  editing?: string;
  region?: Box;
  marquee?: Box;
  motion?: { changes: Shape[]; affected: Set<string> };
  hint?: BoxShape;
  guides?: Snap;
  peers: Cursor[];
}

// Browser primitives are isolated here: neither document commands nor room
// synchronization refer to a canvas implementation or an engine-specific node.
export interface CanvasAdapter {
  readonly index: PageIndex;
  readonly view: View;
  readonly size: Point;
  load(page: Page): void;
  retryImages(): void;
  patch(changed: Shape[], removed: string[]): void;
  overlay(next: Overlay): void;
  beforeDraw(task: () => void): void;
  toWorld(point: Point): Point;
  toScreen(point: Point): Point;
  setView(view: View): void;
  zoom(point: Point, factor: number): void;
  focus(bounds: Box): void;
  hitHandle(point: Point, margin: number): Handle | undefined;
  getPreview(page: Page, maxPixels?: number): Promise<Preview>;
  dispose(): void;
}

const accent = '#4655c4';
const overdraw = 128;

function controls(index: PageIndex, selected: string[], zoom: number) {
  const handles: Control[] = [];
  if (!selected.length) return handles;
  const single = selected.length === 1 ? index.byId.get(selected[0]) : undefined;
  if (single?.kind === 'connector') {
    const points = index.paths.get(single.id)!;
    handles.push(
      { handle: { kind: 'end', end: 'from' }, point: points[0] },
      { handle: { kind: 'end', end: 'to' }, point: points[points.length - 1] }
    );
    single.via.forEach((point, via) => handles.push({ handle: { kind: 'via', via }, point }));
    return handles;
  }
  const box = single && 'box' in single ? single.box : index.bounds(selected);
  const angle = single && 'box' in single ? (single.rotation ?? 0) : 0;
  const [x, y, w, h] = box;
  const points: Point[] = [
    [x, y],
    [x + w, y],
    [x + w, y + h],
    [x, y + h],
    [x + w / 2, y - 26 / zoom],
  ];
  for (const [corner, point] of points.entries())
    handles.push({
      handle: corner === 4 ? { kind: 'rotate' } : { kind: 'corner', corner },
      point: rotate(point, center(box), angle),
    });
  return handles;
}

function makeLayer(host: HTMLElement, name: string) {
  const layer = document.createElement('canvas');
  layer.className = 'tld-plane tld-' + name;
  layer.setAttribute('aria-hidden', 'true');
  host.append(layer);
  const ctx = layer.getContext('2d', { alpha: name !== 'still' });
  if (!ctx) throw new Error('このブラウザでは図を描画できません。');
  return ctx;
}

function reset(ctx: CanvasRenderingContext2D, size: Point, dpr: number, margin = 0) {
  const { canvas } = ctx;
  const width = size[0] + margin * 2,
    height = size[1] + margin * 2;
  const px = Math.round(width * dpr),
    py = Math.round(height * dpr);
  if (canvas.width !== px || canvas.height !== py) {
    canvas.width = px;
    canvas.height = py;
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
  } else {
    ctx.resetTransform();
    ctx.clearRect(0, 0, px, py);
  }
  ctx.setTransform(dpr, 0, 0, dpr, margin * dpr, margin * dpr);
}

function outline(ctx: CanvasRenderingContext2D, box: Box, rotation: number, view: View, fill = false) {
  const [x, y, w, h] = box;
  const [cx, cy] = worldToScreen(center(box), view.zoom, view.pan);
  ctx.save();
  if (rotation) {
    ctx.translate(cx, cy);
    const [cos, sin] = angle(rotation);
    ctx.rotate(Math.atan2(sin, cos));
    ctx.translate(-cx, -cy);
  }
  const screen: Box = [...worldToScreen([x, y], view.zoom, view.pan), w * view.zoom, h * view.zoom];
  ctx.strokeRect(...screen);
  if (fill) ctx.fillRect(...screen);
  ctx.restore();
}

export function mountCanvas(
  host: HTMLElement,
  initial: Page,
  options: { loadImage?: ImageLoader; onError: (message: string) => void; onView: (view: View) => void }
): CanvasAdapter {
  let index = new PageIndex(initial);
  let view: View = { zoom: 1, pan: [0, 0] };
  let state: Overlay = { selected: [], peers: [], readOnly: false };
  let size: Point = [Math.max(1, host.clientWidth), Math.max(1, host.clientHeight)];
  let previous: View | undefined;
  let pending: (() => void) | undefined;
  let disposed = false,
    dirty = true,
    frame = 0,
    settle = 0;
  let hasMotion = false,
    hasOverlay = false;
  const still = makeLayer(host, 'still'),
    motion = makeLayer(host, 'motion'),
    ui = makeLayer(host, 'ui');
  const images = imagePool(options.loadImage, invalidate, options.onError);
  const toWorld = (point: Point) => screenToWorld(point, view.zoom, view.pan);
  const toScreen = (point: Point) => worldToScreen(point, view.zoom, view.pan);
  const resize = new ResizeObserver(() => {
    const next: Point = [Math.max(1, host.clientWidth), Math.max(1, host.clientHeight)];
    const [x, y] = view.pan;
    view = { zoom: view.zoom, pan: [x + (next[0] - size[0]) / 2, y + (next[1] - size[1]) / 2] };
    size = next;
    invalidate();
    options.onView(view);
  });
  resize.observe(host);
  document.fonts.addEventListener('loadingdone', invalidate);
  void document.fonts.ready.then(invalidate);

  function schedule() {
    if (!frame && !disposed) frame = requestAnimationFrame(draw);
  }
  function invalidate() {
    dirty = true;
    schedule();
  }
  function setView(next: View) {
    view = { zoom: clampZoom(next.zoom), pan: next.pan };
    options.onView(view);
    schedule();
    clearTimeout(settle);
    settle = window.setTimeout(invalidate, 90);
  }
  function focus(box: Box) {
    const zoom = clampZoom(Math.min(1, (size[0] - 72) / box[2], (size[1] - 72) / box[3]));
    const [x, y] = center(box);
    setView({ zoom, pan: [size[0] / 2 - x * zoom, size[1] / 2 - y * zoom] });
    invalidate();
  }

  function draw() {
    const task = pending;
    pending = undefined;
    task?.();
    frame = 0;
    const [width, height] = size;
    const dpr = Math.min(2, window.devicePixelRatio, Math.sqrt(12_000_000 / ((width + 256) * (height + 256))));
    const { zoom, pan } = view;
    // Reuse the overdrawn static bitmap while panning. Repaint when its edges
    // would be exposed, zoom changes materially, or the gesture settles.
    if (previous && !dirty) {
      const k = zoom / previous.zoom;
      const dx = pan[0] - (previous.pan[0] + overdraw) * k,
        dy = pan[1] - (previous.pan[1] + overdraw) * k;
      if (k < 0.75 || k > 1.5 || dx > 0 || dy > 0 || dx + (width + 2 * overdraw) * k < width || dy + (height + 2 * overdraw) * k < height)
        dirty = true;
      else still.canvas.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' + k + ')';
    }
    const chosen = new Set(state.selected);
    function paintShape(ctx: CanvasRenderingContext2D, shape: Shape, path?: Point[]) {
      const bitmap = shape.kind === 'image' ? images.get(shape.assetId, Math.max(shape.box[2], shape.box[3]) * zoom * dpr) : undefined;
      const show = (shape.style?.fontSize ?? 16) * zoom >= (index.page.elements.length <= 50 ? 5 : 8) || chosen.has(shape.id);
      paint(ctx, shape, path, bitmap, show && shape.id !== state.editing);
    }

    if (dirty) {
      previous = view;
      dirty = false;
      const visible: Box = [...toWorld([-overdraw, -overdraw]), (width + 2 * overdraw) / zoom, (height + 2 * overdraw) / zoom];
      reset(still, size, dpr, overdraw);
      // Raster the grid with the static plane. During a gesture it shares
      // the plane's transform instead of repainting the whole stage per event.
      const step = 20 * zoom * 2 ** Math.ceil(Math.log2(0.65 / zoom));
      still.fillStyle = '#fff';
      still.fillRect(-overdraw, -overdraw, width + 2 * overdraw, height + 2 * overdraw);
      still.fillStyle = '#d5dbea';
      still.beginPath();
      const offset = (position: number) => ((position + overdraw) % step) - overdraw;
      for (let y = offset(pan[1]); y <= height + overdraw; y += step) {
        for (let x = offset(pan[0]); x <= width + overdraw; x += step) {
          still.moveTo(x + 1, y);
          still.arc(x, y, 1, 0, 2 * Math.PI);
        }
      }
      still.fill();
      still.canvas.style.transform = 'translate(-128px,-128px)';
      still.translate(...pan);
      still.scale(zoom, zoom);
      for (const shape of index.query(visible)) {
        if (!state.motion?.affected.has(shape.id)) paintShape(still, shape, index.paths.get(shape.id));
      }
    }

    if (state.motion || hasMotion) reset(motion, size, dpr);
    hasMotion = !!state.motion;
    if (state.motion) {
      motion.translate(...pan);
      motion.scale(zoom, zoom);
      const changed = new Map(state.motion.changes.map((s) => [s.id, s]));
      const active: Shape[] = [];
      for (const id of state.motion.affected) {
        const item = changed.get(id) ?? index.byId.get(id);
        if (item && !index.hidden.has(item.id)) active.push(item);
      }
      for (const item of active) {
        if (item.kind === 'connector') {
          for (const end of [item.from, item.to]) if ('id' in end && !changed.has(end.id)) changed.set(end.id, index.byId.get(end.id)!);
          paintShape(motion, item, simplePath(item, changed));
        } else paintShape(motion, item);
      }
    }

    const showOverlay = !!(state.region || state.marquee || state.hint || state.guides || state.peers.length || state.selected.length);
    if (showOverlay || hasOverlay) reset(ui, size, dpr);
    hasOverlay = showOverlay;
    if (!showOverlay) return;
    ui.lineWidth = 1.5;
    ui.strokeStyle = accent;
    ui.fillStyle = '#4655c41a';
    if (state.region) outline(ui, state.region, 0, view, true);
    if (state.marquee) {
      ui.setLineDash([4, 3]);
      outline(ui, state.marquee, 0, view, true);
      ui.setLineDash([]);
    }
    const changed = new Map(state.motion?.changes.map((s) => [s.id, s]));
    const activeIds = state.selected.length > 256 ? [] : state.selected;
    for (const id of activeIds) {
      const item = changed.get(id) ?? index.byId.get(id);
      if (!item) continue;
      if ('box' in item) outline(ui, item.box, item.rotation ?? 0, view);
      else if (!state.motion) outline(ui, index.boxes.get(id)!, 0, view);
    }
    if (!state.motion && !state.readOnly && !state.editing) {
      if (state.selected.length > 1) outline(ui, index.bounds(state.selected), 0, view);
      ui.fillStyle = '#fff';
      for (const { handle, point } of controls(index, state.selected, zoom)) {
        const [x, y] = toScreen(point);
        ui.beginPath();
        if (handle.kind === 'corner') ui.rect(x - 4, y - 4, 8, 8);
        else ui.arc(x, y, 5, 0, 2 * Math.PI);
        ui.fill();
        ui.stroke();
      }
    }
    if (state.hint)
      for (const port of ports) {
        ui.beginPath();
        ui.fillStyle = accent;
        ui.arc(...toScreen(portPoint(state.hint, port)), 4, 0, 2 * Math.PI);
        ui.fill();
      }
    if (state.guides) {
      ui.strokeStyle = '#b453a7';
      ui.lineWidth = 1;
      for (const axis of [0, 1] as const) {
        const guide = axis === 0 ? state.guides.x : state.guides.y;
        if (!guide) continue;
        const cross = axis === 0 ? 1 : 0;
        const point = (value: number, across: number): Point => (axis === 0 ? [value, across] : [across, value]);
        if ('line' in guide) {
          const line = guide.line * zoom + pan[axis];
          ui.setLineDash([4, 3]);
          trace(ui, [point(line, 0), point(line, size[cross])]);
          ui.setLineDash([]);
        } else {
          const across = guide.cross * zoom + pan[cross];
          for (const [a, b] of guide.gaps) {
            const start = a * zoom + pan[axis],
              end = b * zoom + pan[axis];
            trace(ui, [point(start, across), point(end, across)]);
            for (const x of [start, end]) trace(ui, [point(x, across - 4), point(x, across + 4)]);
          }
        }
      }
    }
    for (const peer of state.peers) {
      if (peer.pageId !== index.page.id) continue;
      const [x, y] = toScreen(peer.point);
      ui.strokeStyle = ui.fillStyle = '#0f766e';
      for (const id of peer.selectedIds.slice(0, 64)) {
        const box = index.boxes.get(id);
        if (box && !index.hidden.has(id)) outline(ui, box, 0, view);
      }
      ui.beginPath();
      ui.moveTo(x, y);
      ui.lineTo(x + 5, y + 17);
      ui.lineTo(x + 15, y + 10);
      ui.closePath();
      ui.fill();
      ui.font = '12px ' + labelFont;
      ui.fillText(peer.name.slice(0, 32), x + 13, y + 23, 140);
    }
  }

  function loadIcons(page: Page) {
    if (!page.elements.some((e) => e.kind === 'rect' && e.icon)) return;
    void prepareIcons(page)
      .then(() => {
        if (!disposed && index.page === page) invalidate();
      })
      .catch(() => {
        if (!disposed && index.page === page) options.onError('アイコンを読み込めませんでした。通信状況を確認してください。');
      });
  }
  function load(page: Page) {
    if (index.page.id !== page.id) images.clear();
    images.setPage(page.elements);
    index = new PageIndex(page);
    loadIcons(page);
    invalidate();
  }
  images.setPage(initial.elements);
  loadIcons(initial);
  schedule();
  return {
    get index() {
      return index;
    },
    get view() {
      return view;
    },
    get size() {
      return size;
    },
    toWorld,
    toScreen,
    setView,
    focus,
    load,
    retryImages() {
      images.retryFailed();
      invalidate();
    },
    patch(changed, removed) {
      const shapes = new Map(index.byId);
      for (const id of removed) shapes.delete(id);
      for (const shape of changed) shapes.set(shape.id, shape);
      load({ ...index.page, elements: Array.from(shapes.values()) });
    },
    zoom(point, factor) {
      setView(zoomAt(view, point, view.zoom * factor));
    },
    beforeDraw(task) {
      pending = task;
      schedule();
    },
    overlay(next) {
      if (
        next.motion?.affected !== state.motion?.affected ||
        next.editing !== state.editing ||
        (view.zoom < 0.5 && next.selected !== state.selected)
      )
        invalidate();
      state = next;
      schedule();
    },
    hitHandle(point, margin) {
      if (state.readOnly) return;
      return controls(index, state.selected, view.zoom).find((handle) => distance(toScreen(handle.point), point) <= margin)?.handle;
    },
    getPreview(page, maxPixels) {
      return renderPreview(page === index.page ? index : new PageIndex(page), options.loadImage, undefined, 2, maxPixels);
    },
    dispose() {
      disposed = true;
      resize.disconnect();
      document.fonts.removeEventListener('loadingdone', invalidate);
      clearTimeout(settle);
      cancelAnimationFrame(frame);
      images.clear();
      for (const layer of [still, motion, ui]) {
        layer.canvas.width = layer.canvas.height = 0;
        layer.canvas.remove();
      }
    },
  };
}
