/**
 * The Tasklog Brain graph: the points and lines the server returned, laid out in three dimensions and drawn on a canvas
 * as glowing points. Nothing is added on the client, so what a reader cannot see never appears as a shape.
 */

export interface BrainNode {
  id: string;
  type: 'memory' | 'issue' | 'wiki' | 'document' | 'skill' | 'project';
  label: string;
  project_key?: string | null;
  kind?: string;
  status?: string;
  origin?: string;
  created_at?: string;
  updated_at?: string;
  ref?: number;
  counts?: Partial<Record<string, number>>;
}

export interface BrainEdge {
  source: string;
  target: string;
  relation: string;
}

export const NODE_COLORS: Record<string, string> = {
  memory: '#5ad8ff',
  proposed: '#ffd166',
  superseded: '#7d8da1',
  issue: '#ff9f6b',
  wiki: '#7ee787',
  document: '#c3a6ff',
  skill: '#ff6bd6',
  project: '#f5f7ff',
};

const BASE_RADIUS: Record<string, number> = { memory: 3.2, issue: 2.4, wiki: 2.4, document: 2.4, skill: 4, project: 5 };

export const colorOf = (n: BrainNode) =>
  n.type === 'memory' && n.status !== 'approved' ? NODE_COLORS[n.status === 'proposed' ? 'proposed' : 'superseded'] : NODE_COLORS[n.type];

export const weightOf = (n: BrainNode) => {
  const c = n.counts ?? {};
  return (c.used ?? 0) * 3 + (c.viewed ?? 0) + (c.retrieved ?? 0) + (c.fetched ?? 0) + (c.success ?? 0) * 2;
};

interface Point {
  node: BrainNode;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  sx: number;
  sy: number;
  depth: number;
  r: number;
}

/** A stable pseudo-random number from a string, so the same data always takes the same shape. */
function seeded(text: string, salt: number) {
  let h = 2166136261 ^ salt;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return ((h >>> 0) % 10000) / 10000;
}

function push(a: Point, b: Point, dx: number, dy: number, dz: number, f: number) {
  a.vx += dx * f;
  a.vy += dy * f;
  a.vz += dz * f;
  b.vx -= dx * f;
  b.vy -= dy * f;
  b.vz -= dz * f;
}

function layout(nodes: BrainNode[], edges: BrainEdge[]): Map<string, Point> {
  const points = new Map<string, Point>();
  for (const node of nodes) {
    const u = seeded(node.id, 1) * Math.PI * 2;
    const v = Math.acos(2 * seeded(node.id, 2) - 1);
    const r = node.type === 'project' ? 0.3 : 0.6 + seeded(node.id, 3) * 0.4;
    points.set(node.id, {
      node,
      x: r * Math.sin(v) * Math.cos(u),
      y: r * Math.cos(v),
      z: r * Math.sin(v) * Math.sin(u),
      vx: 0,
      vy: 0,
      vz: 0,
      sx: 0,
      sy: 0,
      depth: 0,
      r: 0,
    });
  }
  const list = [...points.values()];
  const links = edges.flatMap((e) => {
    const a = points.get(e.source);
    const b = points.get(e.target);
    return a && b ? [[a, b] as const] : [];
  });
  const rounds = list.length > 300 ? 70 : 140;
  for (let round = 0; round < rounds; round++) {
    const cool = 1 - round / rounds;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dz = a.z - b.z;
        push(a, b, dx, dy, dz, 0.0016 / (dx * dx + dy * dy + dz * dz + 0.01));
      }
    }
    for (const [a, b] of links) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dz = b.z - a.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-6;
      push(a, b, dx, dy, dz, ((d - 0.28) / d) * 0.06);
    }
    for (const p of list) {
      p.vx -= p.x * 0.01;
      p.vy -= p.y * 0.01;
      p.vz -= p.z * 0.01;
      p.x += p.vx * cool;
      p.y += p.vy * cool;
      p.z += p.vz * cool;
      p.vx *= 0.5;
      p.vy *= 0.5;
      p.vz *= 0.5;
    }
  }
  const extent = Math.max(0.001, ...list.map((p) => Math.hypot(p.x, p.y, p.z)));
  for (const p of list) {
    p.x /= extent;
    p.y /= extent;
    p.z /= extent;
  }
  return points;
}

export interface GraphHandle {
  select(id: string | null): void;
  destroy(): void;
}

/**
 * Draws the graph and answers pointer, wheel and keyboard input: drag to rotate, shift or two fingers to move, wheel or
 * pinch to zoom, click or `[` `]` to select, arrows to turn, `0` to reset. Motion stops for readers who ask for less.
 */
export function mountBrainGraph(
  canvas: HTMLCanvasElement,
  nodes: BrainNode[],
  edges: BrainEdge[],
  onSelect: (node: BrainNode | null) => void
): GraphHandle {
  const ctx = canvas.getContext('2d');
  const points = layout(nodes, edges);
  const list = [...points.values()];
  const lines = edges.flatMap((e) => {
    const a = points.get(e.source);
    const b = points.get(e.target);
    return a && b ? [{ a, b, edge: e }] : [];
  });
  const order = [...list].sort((p, q) => weightOf(q.node) - weightOf(p.node));
  const labelled = new Set(
    order
      .slice(0, 8)
      .filter((p) => weightOf(p.node) > 0)
      .map((p) => p.node.id)
  );
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const view = { yaw: 0.6, pitch: -0.25, zoom: 1, panX: 0, panY: 0 };
  let selected: string | null = null;
  let hovered: string | null = null;
  let lastInput = 0;
  let frame = 0;
  let alive = true;
  let width = 0;
  let height = 0;

  const neighbors = (id: string) =>
    new Set(lines.flatMap(({ a, b }) => (a.node.id === id ? [b.node.id] : b.node.id === id ? [a.node.id] : [])));

  function resize() {
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  function project() {
    const cy = Math.cos(view.yaw);
    const sy = Math.sin(view.yaw);
    const cp = Math.cos(view.pitch);
    const sp = Math.sin(view.pitch);
    const focal = Math.min(width, height) * 0.42 * view.zoom;
    for (const p of list) {
      const x = p.x * cy - p.z * sy;
      const z1 = p.x * sy + p.z * cy;
      const y = p.y * cp - z1 * sp;
      const z = p.y * sp + z1 * cp;
      const scale = 2.6 / (2.6 + z);
      p.sx = width / 2 + view.panX + x * focal * scale;
      p.sy = height / 2 + view.panY + y * focal * scale;
      p.depth = z;
      p.r = BASE_RADIUS[p.node.type] * (1 + Math.log1p(weightOf(p.node)) * 0.35) * scale * Math.sqrt(view.zoom);
    }
  }

  function draw(time: number) {
    if (!ctx) return;
    project();
    const focus = selected ?? hovered;
    const near = focus ? neighbors(focus) : null;
    const lit = (id: string) => !focus || id === focus || near!.has(id);
    ctx.clearRect(0, 0, width, height);
    ctx.globalCompositeOperation = 'lighter';
    for (const { a, b } of lines) {
      const on = focus ? a.node.id === focus || b.node.id === focus : true;
      const alpha = (on ? (focus ? 0.75 : 0.22) : 0.04) * (1.2 - (a.depth + b.depth) / 4);
      const gradient = ctx.createLinearGradient(a.sx, a.sy, b.sx, b.sy);
      gradient.addColorStop(0, withAlpha(colorOf(a.node), alpha));
      gradient.addColorStop(1, withAlpha(colorOf(b.node), alpha));
      ctx.strokeStyle = gradient;
      ctx.lineWidth = on && focus ? 1.4 : 0.8;
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      ctx.stroke();
      const busy = Math.max(weightOf(a.node), weightOf(b.node));
      if (!reduced && busy > 0 && on) {
        const t = (((time / (2600 - Math.min(1800, busy * 60)) + seeded(a.node.id + b.node.id, 4)) % 1) + 1) % 1;
        ctx.fillStyle = withAlpha('#ffffff', 0.7 * alpha + 0.15);
        ctx.beginPath();
        ctx.arc(a.sx + (b.sx - a.sx) * t, a.sy + (b.sy - a.sy) * t, 1.3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    for (const p of [...list].sort((x, y) => y.depth - x.depth)) {
      const color = colorOf(p.node);
      const dim = lit(p.node.id) ? 1 : 0.18;
      const glow = ctx.createRadialGradient(p.sx, p.sy, 0, p.sx, p.sy, p.r * 4);
      glow.addColorStop(0, withAlpha(color, 0.55 * dim));
      glow.addColorStop(1, withAlpha(color, 0));
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, p.r * 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = withAlpha(color, 0.95 * dim);
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
    for (const p of list) {
      const id = p.node.id;
      if (id === selected) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.r + 5, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (id === selected || id === hovered || (!focus && labelled.has(id) && view.zoom >= 0.9)) label(p);
    }
  }

  function label(p: Point) {
    if (!ctx) return;
    const text = p.node.label.length > 28 ? `${p.node.label.slice(0, 28)}...` : p.node.label;
    ctx.font = '12px system-ui, sans-serif';
    const w = ctx.measureText(text).width + 10;
    const x = Math.min(width - w - 4, Math.max(4, p.sx + p.r + 6));
    const y = Math.max(4, p.sy - 10);
    ctx.fillStyle = 'rgba(8, 12, 28, 0.82)';
    ctx.fillRect(x, y, w, 20);
    ctx.fillStyle = '#e9f1ff';
    ctx.fillText(text, x + 5, y + 14);
  }

  function loop(time: number) {
    if (!alive || !canvas.isConnected) return;
    if (!reduced && time - lastInput > 3000 && !selected) view.yaw += 0.0012;
    draw(time);
    frame = requestAnimationFrame(loop);
  }

  function pick(x: number, y: number) {
    let best: Point | null = null;
    let bestDistance = 16;
    for (const p of list) {
      const d = Math.hypot(p.sx - x, p.sy - y) - p.r;
      if (d < bestDistance) [best, bestDistance] = [p, d];
    }
    return best;
  }

  function choose(id: string | null) {
    selected = id;
    onSelect(id ? (points.get(id)?.node ?? null) : null);
    if (reduced) draw(0);
  }

  const pointers = new Map<number, { x: number; y: number }>();
  let moved = 0;
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    moved = 0;
    lastInput = performance.now();
  };
  canvas.onpointermove = (e) => {
    const before = pointers.get(e.pointerId);
    if (!before) {
      const hit = pick(e.offsetX, e.offsetY);
      hovered = hit?.node.id ?? null;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      if (reduced) draw(0);
      return;
    }
    const dx = e.offsetX - before.x;
    const dy = e.offsetY - before.y;
    moved += Math.abs(dx) + Math.abs(dy);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const other = a === before ? b : a;
      const was = Math.hypot(before.x - other.x, before.y - other.y);
      const now = Math.hypot(e.offsetX - other.x, e.offsetY - other.y);
      if (was > 0) view.zoom = clamp(view.zoom * (now / was), 0.4, 4);
      view.panX += dx / 2;
      view.panY += dy / 2;
    } else if (e.shiftKey || e.buttons === 2) {
      view.panX += dx;
      view.panY += dy;
    } else {
      view.yaw += dx * 0.008;
      view.pitch = clamp(view.pitch + dy * 0.008, -1.4, 1.4);
    }
    pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    lastInput = performance.now();
    if (reduced) draw(0);
  };
  canvas.onpointerup = (e) => {
    pointers.delete(e.pointerId);
    if (moved < 6) choose(pick(e.offsetX, e.offsetY)?.node.id ?? null);
  };
  canvas.onpointercancel = (e) => pointers.delete(e.pointerId);
  canvas.oncontextmenu = (e) => e.preventDefault();
  canvas.onwheel = (e) => {
    e.preventDefault();
    view.zoom = clamp(view.zoom * Math.exp(-e.deltaY * 0.0015), 0.4, 4);
    lastInput = performance.now();
    if (reduced) draw(0);
  };
  canvas.onkeydown = (e) => {
    const step = 0.12;
    const keys: Record<string, () => void> = {
      ArrowLeft: () => (view.yaw -= step),
      ArrowRight: () => (view.yaw += step),
      ArrowUp: () => (view.pitch = clamp(view.pitch - step, -1.4, 1.4)),
      ArrowDown: () => (view.pitch = clamp(view.pitch + step, -1.4, 1.4)),
      '+': () => (view.zoom = clamp(view.zoom * 1.15, 0.4, 4)),
      '=': () => (view.zoom = clamp(view.zoom * 1.15, 0.4, 4)),
      '-': () => (view.zoom = clamp(view.zoom / 1.15, 0.4, 4)),
      '0': () => Object.assign(view, { yaw: 0.6, pitch: -0.25, zoom: 1, panX: 0, panY: 0 }),
      ']': () => choose(order[(order.findIndex((p) => p.node.id === selected) + 1) % order.length]?.node.id ?? null),
      '[': () => choose(order.at((order.findIndex((p) => p.node.id === selected) - 1) % order.length)?.node.id ?? null),
      Escape: () => choose(null),
    };
    if (!Object.hasOwn(keys, e.key)) return;
    e.preventDefault();
    keys[e.key]();
    lastInput = performance.now();
    if (reduced) draw(0);
  };

  const observer = new ResizeObserver(() => {
    resize();
    draw(performance.now());
  });
  observer.observe(canvas);
  resize();
  if (reduced) draw(0);
  else frame = requestAnimationFrame(loop);

  return {
    select(id) {
      selected = id;
      if (reduced) draw(0);
    },
    destroy() {
      alive = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
    },
  };
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function withAlpha(hex: string, alpha: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${clamp(alpha, 0, 1).toFixed(3)})`;
}
