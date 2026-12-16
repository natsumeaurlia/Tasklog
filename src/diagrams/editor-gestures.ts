import { parse } from 'valibot';
import { createId, shapeSchema } from '../../spec/diagrams/scene.ts';
import type { Box, Page, Point, Shape } from '../../spec/diagrams/scene.ts';
import type { CanvasAdapter, Handle, Overlay } from './canvas.ts';
import { createShape, editPage, insertShape, newSize, resizeCorner, transform } from './editor-commands.ts';
import { add, boxBetween, center, distance, pad, simplify, snapEnd, snapMove, subtract, translateBox, zoomAt } from './editor-geometry.ts';
import type { BoxShape, Link, Snap, Tool, View } from './editor-geometry.ts';

type Feedback = Pick<Overlay, 'motion' | 'marquee' | 'hint' | 'guides'>;
interface GestureEvents {
  tool(): Tool;
  selection(): string[];
  scope(): string | undefined;
  readOnly(): boolean;
  space(): boolean;
  trackPointer: boolean;
  flush(): boolean;
  feedback(feedback: Feedback): void;
  select(ids: string[], region?: Box): void;
  commit(page: Page, selected: string[], edit?: string): void;
  open(shape: Shape, position: Point): void;
  pointer(point: Point): void;
}

type Action =
  | { kind: 'pan'; pan: Point }
  | { kind: 'box'; region: boolean; selected: string[] }
  | { kind: 'create'; shape: BoxShape }
  | { kind: 'connect'; link: Link; second: boolean }
  | { kind: 'pen'; shape: Extract<Shape, { kind: 'pen' }> }
  | { kind: 'move'; ids: string[]; peers: Box[]; box: Box; snap: Snap }
  | { kind: 'handle'; handle: Handle; ids: string[]; box: Box; single?: Shape };

type Drag = {
  pointer: number;
  screen: Point;
  start: Point;
  action: Action;
  affected: Set<string>;
  moved: boolean;
  changes: Shape[];
};

export function clientPoint(stage: HTMLElement, e: MouseEvent): Point {
  const { left, top } = stage.getBoundingClientRect();
  return [e.clientX - left, e.clientY - top];
}

export function creationBox(kind: keyof typeof newSize, point: Point): Box {
  const [w, h] = newSize[kind];
  return [point[0] - w / 2, point[1] - h / 2, w, h];
}

export function bindGestures(stage: HTMLElement, canvas: CanvasAdapter, events: GestureEvents, signal: AbortSignal) {
  const pointers = new Map<number, Point>();
  let drag: Drag | undefined;
  let pending: Link | undefined;
  let pinch: { view: View; midpoint: Point; span: number; ids: number[] } | undefined;
  let sequence = 0;

  function cancel() {
    sequence++;
    drag = undefined;
    pending = undefined;
    pinch = undefined;
    pointers.clear();
    stage.classList.remove('tld-panning');
    events.feedback({});
  }
  function target(point: Point) {
    const shape = canvas.index.hit(point, 9 / canvas.view.zoom, undefined, true);
    return shape && 'box' in shape ? shape : undefined;
  }
  function fingers() {
    const [[first, a], [second, b]] = pointers;
    return { ids: [first, second], midpoint: center(boxBetween(a, b)), span: Math.max(1, distance(a, b)) };
  }
  function activate(e: PointerEvent, screen: Point, start: Point): Action | undefined {
    const { index, view } = canvas;
    const tool = events.tool();
    const scope = events.scope();
    const readonly = events.readOnly();
    const margin = e.pointerType === 'touch' ? 14 : 6;
    const hit = index.hit(start, margin / view.zoom, scope);
    const selected = events.selection();
    if (tool === 'hand' || events.space() || e.button === 1 || (readonly && tool !== 'region' && (!hit || e.pointerType === 'touch'))) {
      stage.classList.add('tld-panning');
      return { kind: 'pan', pan: view.pan };
    }
    if (tool === 'region') return { kind: 'box', region: true, selected: [] };
    if (tool === 'select') {
      const handle = canvas.hitHandle(screen, margin + 2);
      if (handle) {
        const single = selected.length === 1 ? index.byId.get(selected[0]) : undefined;
        const box = single && 'box' in single ? single.box : index.bounds(selected);
        return { kind: 'handle', handle, ids: selected, box, single };
      }
      if (!hit) return { kind: 'box', region: false, selected: e.shiftKey ? selected : [] };
      if (e.shiftKey) {
        events.select(selected.includes(hit.id) ? selected.filter((id) => id !== hit.id) : [...selected, hit.id]);
        return;
      }
      if (!selected.includes(hit.id)) events.select([hit.id]);
      if (readonly) return;
      const ids = events.selection(),
        active = index.descendants(ids);
      const viewport: Box = [...canvas.toWorld([0, 0]), canvas.size[0] / view.zoom, canvas.size[1] / view.zoom];
      const peers = index
        .query(pad(viewport, 128 / view.zoom))
        .filter((s) => 'box' in s && !active.has(s.id))
        .map((s) => index.boxes.get(s.id)!);
      return { kind: 'move', ids, box: index.bounds(ids), peers, snap: {} };
    }
    if (readonly) return;
    const parent = scope ? { parentId: scope } : {};
    if (tool === 'pen') return { kind: 'pen', shape: { id: createId('e'), kind: 'pen', points: [start], style: { width: 3 }, ...parent } };
    if (tool === 'connector') {
      const link = pending ?? {
        id: createId('e'),
        kind: 'connector',
        route: 'orthogonal',
        from: snapEnd(target(start), start),
        to: { point: start },
        via: [],
        ...parent,
      };
      return { kind: 'connect', link, second: !!pending };
    }
    return { kind: 'create', shape: createShape(tool, creationBox(tool, start), scope) };
  }

  function down(e: PointerEvent) {
    if (e.target !== stage || e.button > 1 || !events.flush()) return;
    e.preventDefault();
    stage.focus({ preventScroll: true });
    stage.setPointerCapture(e.pointerId);
    const screen = clientPoint(stage, e),
      start = canvas.toWorld(screen);
    pointers.set(e.pointerId, screen);
    sequence++;
    if (pointers.size >= 2) {
      pinch ??= { view: canvas.view, ...fingers() };
      drag = undefined;
      pending = undefined;
      events.feedback({});
      return;
    }
    const action = activate(e, screen, start);
    if (!action) return;
    let affected = new Set<string>();
    if ('ids' in action) affected = canvas.index.related(canvas.index.descendants(action.ids));
    if ('shape' in action) affected.add(action.shape.id);
    if ('link' in action) affected.add(action.link.id);
    drag = { pointer: e.pointerId, screen, start, action, affected, moved: false, changes: [] };
  }

  function handleChanges(action: Extract<Action, { kind: 'handle' }>, start: Point, point: Point, shift: boolean) {
    const { handle, box, ids, single } = action;
    switch (handle.kind) {
      case 'via':
        if (single?.kind !== 'connector') return [];
        return [{ ...single, via: single.via.map((p, i) => (i === handle.via ? point : p)) }];
      case 'end':
        if (single?.kind !== 'connector') return [];
        return [{ ...single, [handle.end]: snapEnd(target(point), point) }];
      case 'corner': {
        const angle = single && 'box' in single ? (single.rotation ?? 0) : 0;
        const target = resizeCorner(box, handle.corner, point, angle);
        return transform(canvas.index, ids, box, target);
      }
      case 'rotate': {
        const [cx, cy] = center(box);
        const degree = ([x, y]: Point) => (Math.atan2(y - cy, x - cx) * 180) / Math.PI;
        const diff = degree(point) - degree(start);
        return transform(canvas.index, ids, box, box, shift ? Math.round(diff / 15) * 15 : diff);
      }
    }
  }

  function sample(active: Drag, screen: Point, e: PointerEvent) {
    const point = canvas.toWorld(screen),
      { action, start } = active;
    active.moved ||= distance(active.screen, screen) >= 3;
    const feedback: Feedback = {};
    if (action.kind === 'pan') {
      canvas.setView({ zoom: canvas.view.zoom, pan: add(action.pan, subtract(screen, active.screen)) });
      return;
    }
    if (action.kind === 'box') {
      events.feedback({ marquee: boxBetween(start, point) });
      return;
    }
    if (!active.moved && (action.kind === 'move' || action.kind === 'handle')) return;
    switch (action.kind) {
      case 'move': {
        let delta = subtract(point, start);
        if (!e.altKey) {
          const snapped = snapMove(action.box, delta, action.peers, canvas.view.zoom, action.snap);
          delta = snapped.delta;
          action.snap = snapped.snap;
          feedback.guides = snapped.snap;
        } else action.snap = {};
        active.changes = transform(canvas.index, action.ids, action.box, translateBox(action.box, delta));
        break;
      }
      case 'handle':
        active.changes = handleChanges(action, start, point, e.shiftKey);
        if (action.handle.kind === 'end') feedback.hint = target(point);
        break;
      case 'connect':
        feedback.hint = target(point);
        active.changes = [{ ...action.link, to: snapEnd(feedback.hint, point) }];
        break;
      case 'pen':
        active.changes = [action.shape];
        break;
      case 'create': {
        const box = boxBetween(start, point);
        active.changes = [
          { ...action.shape, box: active.moved ? [box[0], box[1], Math.max(4, box[2]), Math.max(4, box[3])] : action.shape.box },
        ];
        break;
      }
    }
    events.feedback({ ...feedback, motion: { changes: active.changes, affected: active.affected } });
  }

  function move(e: PointerEvent) {
    if (!events.trackPointer && !drag && !pinch && events.tool() !== 'connector') return;
    if (e.target !== stage && !pointers.has(e.pointerId)) return;
    const screen = clientPoint(stage, e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, screen);
    const active = drag;
    if (active?.action.kind === 'pen' && active.pointer === e.pointerId) {
      const points = active.action.shape.points;
      const samples = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      for (const event of samples.length ? samples : [e]) {
        const p = canvas.toWorld(clientPoint(stage, event));
        if (distance(p, points[points.length - 1]) * canvas.view.zoom >= 0.5) points.push(p);
      }
    }
    const generation = sequence;
    canvas.beforeDraw(() => {
      if (generation !== sequence) return;
      if (pinch && pointers.size >= 2) {
        const { midpoint, span } = fingers();
        const next = zoomAt(pinch.view, pinch.midpoint, (pinch.view.zoom * span) / pinch.span);
        canvas.setView({ zoom: next.zoom, pan: add(next.pan, subtract(midpoint, pinch.midpoint)) });
        return;
      }
      const point = canvas.toWorld(screen);
      events.pointer(point);
      if (active && active.pointer === e.pointerId) sample(active, screen, e);
      else if (!active && events.tool() === 'connector') {
        const hint = target(point);
        events.feedback({
          hint,
          motion: pending ? { changes: [{ ...pending, to: snapEnd(hint, point) }], affected: new Set([pending.id]) } : undefined,
        });
      }
    });
  }

  function up(e: PointerEvent) {
    if (!pointers.delete(e.pointerId)) return;
    sequence++;
    if (pinch) {
      if (pinch.ids.includes(e.pointerId)) pinch = pointers.size >= 2 ? { view: canvas.view, ...fingers() } : undefined;
      stage.classList.remove('tld-panning');
      return;
    }
    if (drag?.pointer !== e.pointerId) return;
    const screen = clientPoint(stage, e),
      point = canvas.toWorld(screen);
    const active = drag,
      { action, start } = active;
    drag = undefined;
    sample(active, screen, e);
    events.feedback({});
    stage.classList.remove('tld-panning');
    const { index } = canvas;
    if (action.kind === 'pan') {
      if (events.readOnly() && events.tool() === 'select' && !active.moved) {
        const hit = index.hit(point, 14 / canvas.view.zoom, events.scope());
        events.select(hit ? [hit.id] : []);
      }
      return;
    }
    if (action.kind === 'box') {
      const area = boxBetween(start, point);
      if (action.region) {
        if (area[2] > 0 && area[3] > 0) events.select([], area);
        return;
      }
      const ids = new Set(action.selected);
      if (active.moved)
        for (const item of index.query(area)) {
          const shape = index.selectable(item, events.scope());
          if (shape) ids.add(shape.id);
        }
      events.select(Array.from(ids));
      return;
    }
    if (events.readOnly() || !active.changes.length) return;
    if (action.kind === 'connect' && !active.moved && !action.second) {
      pending = action.link;
      return;
    }
    pending = undefined;
    if (action.kind === 'pen') {
      action.shape.points.push(point);
      action.shape.points = simplify(action.shape.points, 1.35 / canvas.view.zoom);
    }
    const first = active.changes[0];
    const edit = action.kind === 'create' && (first.kind === 'text' || first.kind === 'note') ? first.id : undefined;
    const page = action.kind === 'create' ? insertShape(index, first) : editPage(index.page, active.changes);
    events.commit(page, 'ids' in action ? action.ids : [first.id], edit);
  }

  stage.addEventListener('pointerdown', down, { signal });
  stage.addEventListener('pointermove', move, { signal });
  stage.addEventListener('pointerup', up, { signal });
  stage.addEventListener('pointercancel', cancel, { signal });
  stage.addEventListener(
    'lostpointercapture',
    (e) => {
      if (pointers.has(e.pointerId)) cancel();
    },
    { signal }
  );
  stage.addEventListener(
    'dblclick',
    (e) => {
      if (e.target !== stage || events.tool() !== 'select') return;
      const p = canvas.toWorld(clientPoint(stage, e));
      const hit = canvas.index.hit(p, 6 / canvas.view.zoom, events.scope());
      if (hit) events.open(hit, p);
    },
    { signal }
  );
  stage.addEventListener(
    'wheel',
    (e) => {
      if (e.target !== stage || drag) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey || e.deltaMode !== 0 || (!e.deltaX && Math.abs(e.deltaY) >= 80 && Number.isInteger(e.deltaY))) {
        canvas.zoom(clientPoint(stage, e), Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : e.deltaMode === 0 ? 0.002 : 0.04)));
      } else {
        const { zoom, pan } = canvas.view;
        canvas.setView({ zoom, pan: subtract(pan, e.shiftKey && !e.deltaX ? [e.deltaY, 0] : [e.deltaX, e.deltaY]) });
      }
    },
    { signal, passive: false }
  );
  // A room update to an unrelated item may arrive during a long pen stroke or
  // drag. Only abort if this operation would overwrite another user's edits.
  function reconcile(next?: Page) {
    if (!drag && !pending && !pinch) return;
    if (!next || next.id !== canvas.index.page.id) return cancel();
    const latest = new Map(next.elements.map((s) => [s.id, s]));
    const watched = new Set(drag?.affected);
    const scope = events.scope();
    if (scope) watched.add(scope);
    const link = drag?.action.kind === 'connect' ? drag.action.link : pending;
    if (link && 'id' in link.from) watched.add(link.from.id);
    for (const id of watched) {
      const previous = canvas.index.byId.get(id);
      if (!previous) continue;
      if (previous.parentId) watched.add(previous.parentId);
      // Local literals and parsed network shapes can have different key order.
      if (JSON.stringify(parse(shapeSchema, previous)) !== JSON.stringify(latest.get(id))) return cancel();
    }
    // Freeze the drag target set. A child inserted into a dragged container
    // after pointer-down must not be picked up by transform() at pointer-up.
    if (drag) {
      for (const shape of next.elements) {
        if (drag.affected.has(shape.id)) continue;
        if (shape.parentId && drag.affected.has(shape.parentId)) return cancel();
        if (
          shape.kind === 'connector' &&
          'id' in shape.from &&
          'id' in shape.to &&
          drag.affected.has(shape.from.id) &&
          drag.affected.has(shape.to.id)
        )
          return cancel();
      }
    }
    // No stale hover or drag preview may read a port that no longer exists.
    events.feedback({});
  }
  return { cancel, reconcile, active: () => !!drag || !!pending || !!pinch };
}
