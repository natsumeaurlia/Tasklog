/**
 * Interactive 3D knowledge constellation renderer.
 * Draws only the nodes and edges returned by the server, with three spatial layouts
 * (constellation, clusters, timeline), curved relation-coded arcs, heat-gradient luminosity,
 * depth reticle, live query highlighting, and smooth camera focus easing.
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

export type GraphLayout = 'constellation' | 'clusters' | 'timeline';

export const NODE_COLORS: Record<string, string> = {
  memory: '#38bdf8',
  proposed: '#fbbf24',
  superseded: '#94a3b8',
  issue: '#fb923c',
  wiki: '#34d399',
  document: '#a78bfa',
  skill: '#f472b6',
  project: '#e2e8f0',
};

export const EDGE_COLORS: Record<string, string> = {
  derived_from: '#34d399',
  evidenced_by: '#2dd4bf',
  cites: '#38bdf8',
  implements: '#60a5fa',
  supersedes: '#a78bfa',
  contradicts: '#fb7185',
  promoted_from: '#fbbf24',
  in_project: '#818cf8',
  uses: '#f472b6',
};

const BASE_RADIUS: Record<string, number> = {
  memory: 4.2,
  issue: 3.4,
  wiki: 3.7,
  document: 3.4,
  skill: 5.0,
  project: 6.2,
};

export const colorOf = (n: BrainNode) =>
  n.type === 'memory' && n.status !== 'approved'
    ? NODE_COLORS[n.status === 'proposed' ? 'proposed' : 'superseded']
    : (NODE_COLORS[n.type] ?? '#38bdf8');

export const edgeColorOf = (relation: string) => EDGE_COLORS[relation] ?? '#64748b';

export const weightOf = (n: BrainNode) => {
  const c = n.counts ?? {};
  return (c.used ?? 0) * 3 + (c.viewed ?? 0) + (c.retrieved ?? 0) + (c.fetched ?? 0) + (c.success ?? 0) * 2;
};

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface Point {
  node: BrainNode;
  x: number;
  y: number;
  z: number;
  tx: number;
  ty: number;
  tz: number;
  vx: number;
  vy: number;
  vz: number;
  sx: number;
  sy: number;
  depth: number;
  scale: number;
  r: number;
  degree: number;
  heat: number;
}

/** Stable FNV-1a pseudo-random in [0, 1), so identical data produces an identical constellation. */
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

function computeConstellation(nodes: BrainNode[], edges: BrainEdge[]): Map<string, Vec3> {
  const points = new Map<string, Point>();
  for (const node of nodes) {
    const u = seeded(node.id, 1) * Math.PI * 2;
    const v = Math.acos(2 * seeded(node.id, 2) - 1);
    const r = node.type === 'project' ? 0.25 : node.type === 'wiki' || node.type === 'skill' ? 0.52 : 0.65 + seeded(node.id, 3) * 0.35;
    points.set(node.id, {
      node,
      x: r * Math.sin(v) * Math.cos(u),
      y: r * Math.cos(v) * 0.82,
      z: r * Math.sin(v) * Math.sin(u),
      tx: 0,
      ty: 0,
      tz: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      sx: 0,
      sy: 0,
      depth: 0,
      scale: 1,
      r: 0,
      degree: 0,
      heat: 0,
    });
  }
  const list = [...points.values()];
  const links = edges.flatMap((e) => {
    const a = points.get(e.source);
    const b = points.get(e.target);
    return a && b ? [[a, b] as const] : [];
  });
  const rounds = list.length > 260 ? 75 : 150;
  for (let round = 0; round < rounds; round++) {
    const cool = 1 - round / rounds;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dz = a.z - b.z;
        push(a, b, dx, dy, dz, 0.002 / (dx * dx + dy * dy + dz * dz + 0.012));
      }
    }
    for (const [a, b] of links) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dz = b.z - a.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-6;
      push(a, b, dx, dy, dz, ((d - 0.32) / d) * 0.055);
    }
    for (const p of list) {
      p.vx -= p.x * 0.012;
      p.vy -= p.y * 0.014;
      p.vz -= p.z * 0.012;
      p.x += p.vx * cool;
      p.y += p.vy * cool;
      p.z += p.vz * cool;
      p.vx *= 0.5;
      p.vy *= 0.5;
      p.vz *= 0.5;
    }
  }
  const extent = Math.max(0.001, ...list.map((p) => Math.hypot(p.x, p.y, p.z)));
  const out = new Map<string, Vec3>();
  for (const p of list) {
    out.set(p.node.id, { x: p.x / extent, y: p.y / extent, z: p.z / extent });
  }
  return out;
}

function computeClusters(nodes: BrainNode[]): Map<string, Vec3> {
  const out = new Map<string, Vec3>();
  const ringOrder: Record<BrainNode['type'], { r: number; y: number }> = {
    project: { r: 0.16, y: -0.04 },
    wiki: { r: 0.48, y: -0.28 },
    issue: { r: 0.52, y: 0.28 },
    document: { r: 0.56, y: 0.0 },
    memory: { r: 0.86, y: 0.04 },
    skill: { r: 0.72, y: -0.44 },
  };
  const groups = new Map<string, BrainNode[]>();
  for (const n of nodes) {
    const arr = groups.get(n.type) ?? [];
    arr.push(n);
    groups.set(n.type, arr);
  }
  for (const [type, list] of groups) {
    const cfg = ringOrder[type as BrainNode['type']];
    list.sort((a, b) => (a.project_key ?? '').localeCompare(b.project_key ?? '') || a.id.localeCompare(b.id));
    list.forEach((n, i) => {
      const angle = (i / Math.max(1, list.length)) * Math.PI * 2 + seeded(type, 9) * 1.4;
      const radial = list.length === 1 && type === 'project' ? 0 : cfg.r * (0.9 + seeded(n.id, 5) * 0.2);
      const yJitter = (seeded(n.id, 6) - 0.5) * 0.24;
      out.set(n.id, {
        x: Math.cos(angle) * radial,
        y: cfg.y + yJitter,
        z: Math.sin(angle) * radial,
      });
    });
  }
  return out;
}

function computeTimeline(nodes: BrainNode[]): Map<string, Vec3> {
  const out = new Map<string, Vec3>();
  const parsed = nodes.map((n) => {
    const ms = n.created_at ? Date.parse(n.created_at.replace(' ', 'T') + (n.created_at.includes('T') ? '' : 'Z')) : NaN;
    return { n, ms };
  });
  const valid = parsed.filter((p) => Number.isFinite(p.ms)).map((p) => p.ms);
  const minMs = valid.length ? Math.min(...valid) : 0;
  const maxMs = valid.length ? Math.max(...valid) : 1;
  const span = Math.max(1, maxMs - minMs);
  const strata: Record<BrainNode['type'], number> = {
    skill: -0.58,
    memory: -0.18,
    wiki: 0.22,
    issue: 0.44,
    document: 0.58,
    project: -0.72,
  };
  parsed.forEach(({ n, ms }, idx) => {
    const t = Number.isFinite(ms) ? (ms - minMs) / span : (idx / Math.max(1, nodes.length - 1)) * 0.6;
    const x = -0.92 + t * 1.84;
    const y = strata[n.type] + (seeded(n.id, 11) - 0.5) * 0.2;
    const z = (seeded(n.id, 12) - 0.5) * 0.55;
    out.set(n.id, { x, y, z });
  });
  return out;
}

interface Star {
  x: number;
  y: number;
  r: number;
  alpha: number;
  phase: number;
}

export interface GraphHandle {
  select(id: string | null): void;
  focus(id: string): void;
  setLayout(mode: GraphLayout): void;
  setQuery(q: string): void;
  zoomBy(factor: number): void;
  resetView(): void;
  setAutoRotate(on: boolean): void;
  destroy(): void;
}

/**
 * Mounts the Hindsight-inspired 3D constellation canvas.
 * Supports drag to orbit, Shift+drag / two-finger pan, wheel / pinch zoom,
 * live query highlight, layout morphing, smooth focus easing, and full keyboard navigation.
 */
export function mountBrainGraph(
  canvas: HTMLCanvasElement,
  nodes: BrainNode[],
  edges: BrainEdge[],
  onSelect: (node: BrainNode | null) => void,
  initialLayout: GraphLayout = 'constellation'
): GraphHandle {
  const ctx = canvas.getContext('2d');
  const degreeMap = new Map<string, number>();
  for (const e of edges) {
    degreeMap.set(e.source, (degreeMap.get(e.source) ?? 0) + 1);
    degreeMap.set(e.target, (degreeMap.get(e.target) ?? 0) + 1);
  }
  const layouts: Record<GraphLayout, Map<string, Vec3>> = {
    constellation: computeConstellation(nodes, edges),
    clusters: computeClusters(nodes),
    timeline: computeTimeline(nodes),
  };

  let layoutMode: GraphLayout = initialLayout;
  const maxHeat = Math.max(1, ...nodes.map((n) => (degreeMap.get(n.id) ?? 0) * 2 + weightOf(n)));
  const points = new Map<string, Point>();
  for (const node of nodes) {
    const pos = layouts[layoutMode].get(node.id) ?? { x: 0, y: 0, z: 0 };
    const degree = degreeMap.get(node.id) ?? 0;
    const heat = clamp(((degree * 2 + weightOf(node)) / maxHeat) * 0.95, 0, 1);
    points.set(node.id, {
      node,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      tx: pos.x,
      ty: pos.y,
      tz: pos.z,
      vx: 0,
      vy: 0,
      vz: 0,
      sx: 0,
      sy: 0,
      depth: 0,
      scale: 1,
      r: 0,
      degree,
      heat,
    });
  }

  const list = [...points.values()];
  const lines = edges.flatMap((e) => {
    const a = points.get(e.source);
    const b = points.get(e.target);
    return a && b ? [{ a, b, edge: e }] : [];
  });
  const order = [...list].sort((p, q) => q.degree * 2 + weightOf(q.node) - (p.degree * 2 + weightOf(p.node)));
  const hubs = new Set(order.slice(0, Math.min(8, Math.max(4, Math.ceil(list.length * 0.16)))).map((p) => p.node.id));
  const stars: Star[] = Array.from({ length: 72 }, (_, i) => ({
    x: seeded(`star-${i}`, 21),
    y: seeded(`star-${i}`, 22),
    r: 0.55 + seeded(`star-${i}`, 23) * 1.15,
    alpha: 0.14 + seeded(`star-${i}`, 24) * 0.32,
    phase: seeded(`star-${i}`, 25) * Math.PI * 2,
  }));

  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const defaultView = () =>
    layoutMode === 'timeline'
      ? { yaw: 0.08, pitch: -0.1, zoom: 1.05, panX: 0, panY: 0 }
      : { yaw: 0.55, pitch: -0.26, zoom: 1.05, panX: 0, panY: 0 };
  const view = defaultView();
  let targetView: { yaw: number; pitch: number; zoom: number; panX: number; panY: number } | null = null;
  let autoRotate = !reduced;
  let selected: string | null = null;
  let hovered: string | null = null;
  let searchTerm = '';
  let lastInput = 0;
  let frame = 0;
  let alive = true;
  let width = 0;
  let height = 0;

  const neighbors = (id: string) =>
    new Set(lines.flatMap(({ a, b }) => (a.node.id === id ? [b.node.id] : b.node.id === id ? [a.node.id] : [])));

  const matchesQuery = (p: Point) => {
    if (!searchTerm) return true;
    const hay = `${p.node.label} ${p.node.project_key ?? ''} ${p.node.kind ?? ''}`.toLowerCase();
    return hay.includes(searchTerm);
  };

  function resize() {
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx?.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  function projectPoint(x0: number, y0: number, z0: number) {
    const cy = Math.cos(view.yaw);
    const sy = Math.sin(view.yaw);
    const cp = Math.cos(view.pitch);
    const sp = Math.sin(view.pitch);
    const focal = Math.min(width, height) * 0.43 * view.zoom;
    const x = x0 * cy - z0 * sy;
    const z1 = x0 * sy + z0 * cy;
    const y = y0 * cp - z1 * sp;
    const z = y0 * sp + z1 * cp;
    const scale = 2.75 / (2.75 + z);
    return {
      sx: width / 2 + view.panX + x * focal * scale,
      sy: height / 2 + view.panY + y * focal * scale,
      depth: z,
      scale,
    };
  }

  function drawReticle(time: number) {
    if (!ctx) return;
    // Ambient starfield dust
    for (const s of stars) {
      const twinkle = reduced ? 1 : 0.72 + 0.28 * Math.sin(time * 0.0014 + s.phase);
      ctx.fillStyle = `rgba(186, 214, 255, ${(s.alpha * twinkle).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(s.x * width, s.y * height, s.r, 0, Math.PI * 2);
      ctx.fill();
    }

    if (layoutMode === 'timeline') {
      // Subtle horizontal timeline axis & vertical stratum guides
      const left = projectPoint(-0.98, 0.74, 0);
      const right = projectPoint(0.98, 0.74, 0);
      ctx.strokeStyle = 'rgba(129, 162, 232, 0.16)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(left.sx, left.sy);
      ctx.lineTo(right.sx, right.sy);
      ctx.stroke();
      return;
    }

    // 3D celestial equatorial and orbital depth rings
    const rings: { radius: number; tiltX: number; tiltZ: number; alpha: number; dash?: number[] }[] = [
      { radius: 1.06, tiltX: 0, tiltZ: 0, alpha: 0.12 },
      { radius: 0.68, tiltX: 0, tiltZ: 0, alpha: 0.08, dash: [3, 6] },
      { radius: 1.04, tiltX: Math.PI / 2, tiltZ: 0.35, alpha: 0.06 },
      { radius: 1.04, tiltX: Math.PI / 2, tiltZ: -0.95, alpha: 0.05 },
    ];
    for (const ring of rings) {
      ctx.save();
      ctx.strokeStyle = `rgba(125, 165, 255, ${ring.alpha})`;
      ctx.lineWidth = 1;
      if (ring.dash) ctx.setLineDash(ring.dash);
      ctx.beginPath();
      const segs = 64;
      for (let i = 0; i <= segs; i++) {
        const t = (i / segs) * Math.PI * 2;
        let rx = Math.cos(t) * ring.radius;
        let ry = 0;
        let rz = Math.sin(t) * ring.radius;
        if (ring.tiltX) {
          const cy = Math.cos(ring.tiltX);
          const sy = Math.sin(ring.tiltX);
          const ny = ry * cy - rz * sy;
          const nz = ry * sy + rz * cy;
          ry = ny;
          rz = nz;
        }
        if (ring.tiltZ) {
          const cz = Math.cos(ring.tiltZ);
          const sz = Math.sin(ring.tiltZ);
          const nx = rx * cz - ry * sz;
          const ny = rx * sz + ry * cz;
          rx = nx;
          ry = ny;
        }
        const pr = projectPoint(rx, ry, rz);
        if (i === 0) ctx.moveTo(pr.sx, pr.sy);
        else ctx.lineTo(pr.sx, pr.sy);
      }
      ctx.stroke();
      ctx.restore();
    }
  }

  function stepPositions() {
    let moving = false;
    const ease = reduced ? 1 : 0.11;
    for (const p of list) {
      const dx = p.tx - p.x;
      const dy = p.ty - p.y;
      const dz = p.tz - p.z;
      if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) > 0.0008) {
        p.x += dx * ease;
        p.y += dy * ease;
        p.z += dz * ease;
        moving = true;
      } else {
        p.x = p.tx;
        p.y = p.ty;
        p.z = p.tz;
      }
    }
    if (targetView) {
      const k = reduced ? 1 : 0.12;
      view.yaw += shortestAngle(view.yaw, targetView.yaw) * k;
      view.pitch += (targetView.pitch - view.pitch) * k;
      view.zoom += (targetView.zoom - view.zoom) * k;
      view.panX += (targetView.panX - view.panX) * k;
      view.panY += (targetView.panY - view.panY) * k;
      const dist =
        Math.abs(shortestAngle(view.yaw, targetView.yaw)) +
        Math.abs(targetView.pitch - view.pitch) +
        Math.abs(targetView.zoom - view.zoom) +
        Math.abs(targetView.panX - view.panX) * 0.01 +
        Math.abs(targetView.panY - view.panY) * 0.01;
      if (dist < 0.004) {
        Object.assign(view, targetView);
        targetView = null;
      } else {
        moving = true;
      }
    }
    return moving;
  }

  function projectAll() {
    for (const p of list) {
      const pr = projectPoint(p.x, p.y, p.z);
      p.sx = pr.sx;
      p.sy = pr.sy;
      p.depth = pr.depth;
      p.scale = pr.scale;
      const weightBoost = 1 + Math.log1p(weightOf(p.node) + p.degree * 1.4) * 0.34;
      p.r = clamp((BASE_RADIUS[p.node.type] ?? 3.8) * weightBoost * pr.scale * Math.sqrt(view.zoom), 2.4, 20);
    }
  }

  function draw(time: number) {
    if (!ctx || width <= 0 || height <= 0) return;
    stepPositions();
    projectAll();
    const focus = selected ?? hovered;
    const near = focus ? neighbors(focus) : null;
    const queryActive = searchTerm.length > 0;
    const isLit = (p: Point) => {
      if (focus) return p.node.id === focus || near!.has(p.node.id);
      if (queryActive) return matchesQuery(p);
      return true;
    };

    ctx.clearRect(0, 0, width, height);
    drawReticle(time);

    // Curved synaptic arcs (additive luminosity)
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const cxCenter = width / 2 + view.panX;
    const cyCenter = height / 2 + view.panY;

    for (const { a, b, edge } of lines) {
      const aLit = isLit(a);
      const bLit = isLit(b);
      const on = focus ? a.node.id === focus || b.node.id === focus : queryActive ? aLit && bLit : true;
      const depthFade = clamp(1.15 - (a.depth + b.depth) / 4.2, 0.35, 1.1);
      const baseAlpha = on ? (focus ? 0.82 : queryActive ? 0.56 : 0.28) : 0.045;
      const alpha = baseAlpha * depthFade;

      // Quadratic Bezier control point bowed gently outward for clean separation
      const mx = (a.sx + b.sx) / 2;
      const my = (a.sy + b.sy) / 2;
      const dx = b.sx - a.sx;
      const dy = b.sy - a.sy;
      const len = Math.hypot(dx, dy) || 1;
      const bowDir = seeded(a.node.id + b.node.id, 17) > 0.5 ? 1 : -1;
      const bow = Math.min(34, len * 0.14) * bowDir;
      const ox = (-dy / len) * bow + (mx - cxCenter) * 0.04;
      const oy = (dx / len) * bow + (my - cyCenter) * 0.04;
      const cpx = mx + ox;
      const cpy = my + oy;

      const relColor = edgeColorOf(edge.relation);
      const grad = ctx.createLinearGradient(a.sx, a.sy, b.sx, b.sy);
      grad.addColorStop(0, withAlpha(colorOf(a.node), alpha * 0.85));
      grad.addColorStop(0.5, withAlpha(relColor, alpha));
      grad.addColorStop(1, withAlpha(colorOf(b.node), alpha * 0.85));

      ctx.save();
      ctx.strokeStyle = grad;
      ctx.lineWidth = on && focus ? 1.7 : on ? 1.05 : 0.65;
      if (edge.relation === 'contradicts') ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.quadraticCurveTo(cpx, cpy, b.sx, b.sy);
      ctx.stroke();
      ctx.restore();

      // Travelling directional pulse along curved arc
      const busy = Math.max(weightOf(a.node), weightOf(b.node), a.degree, b.degree);
      if (!reduced && on && (focus || busy >= 2)) {
        const period = Math.max(1500, 3400 - Math.min(1800, busy * 120));
        const t = (((time / period + seeded(a.node.id + b.node.id, 4)) % 1) + 1) % 1;
        const u = 1 - t;
        const px = u * u * a.sx + 2 * u * t * cpx + t * t * b.sx;
        const py = u * u * a.sy + 2 * u * t * cpy + t * t * b.sy;
        const pulseGlow = ctx.createRadialGradient(px, py, 0, px, py, 5.5);
        pulseGlow.addColorStop(0, withAlpha('#ffffff', Math.min(0.95, alpha + 0.3)));
        pulseGlow.addColorStop(0.5, withAlpha(relColor, alpha * 0.7));
        pulseGlow.addColorStop(1, withAlpha(relColor, 0));
        ctx.fillStyle = pulseGlow;
        ctx.beginPath();
        ctx.arc(px, py, 5.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Layered 3D orbs sorted back-to-front
    const sorted = [...list].sort((x, y) => y.depth - x.depth);
    for (const p of sorted) {
      const color = colorOf(p.node);
      const lit = isLit(p);
      const depthAlpha = clamp(1.08 - p.depth * 0.24, 0.42, 1);
      const dim = (lit ? 1 : 0.16) * depthAlpha;
      const haloScale = 3.2 + p.heat * 2.4 + (p.node.id === selected ? 1.4 : 0);

      // Outer atmospheric bloom
      const halo = ctx.createRadialGradient(p.sx, p.sy, 0, p.sx, p.sy, p.r * haloScale);
      halo.addColorStop(0, withAlpha(color, 0.58 * dim));
      halo.addColorStop(0.45, withAlpha(color, 0.16 * dim));
      halo.addColorStop(1, withAlpha(color, 0));
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, p.r * haloScale, 0, Math.PI * 2);
      ctx.fill();

      // Core orb with subtle 3D spherical lighting
      const orb = ctx.createRadialGradient(p.sx - p.r * 0.3, p.sy - p.r * 0.3, p.r * 0.1, p.sx, p.sy, p.r);
      orb.addColorStop(0, withAlpha('#ffffff', 0.96 * dim));
      orb.addColorStop(0.38, withAlpha(color, 0.98 * dim));
      orb.addColorStop(1, withAlpha(color, 0.65 * dim));
      ctx.fillStyle = orb;
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Crisp rings & glass pill labels in source-over
    const placed: { x: number; y: number; w: number; h: number }[] = [];
    for (const p of [...sorted].reverse()) {
      const id = p.node.id;
      const isSelected = id === selected;
      const isHovered = id === hovered;
      const isHub = hubs.has(id) && p.degree >= 2;
      const isMatch = queryActive && matchesQuery(p);

      if (isHub && isLit(p) && !isSelected) {
        ctx.strokeStyle = withAlpha(colorOf(p.node), 0.36);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.r + 3.5, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (isSelected) {
        const pulse = reduced ? 0 : Math.sin(time * 0.004) * 1.8;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.r + 5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = withAlpha(colorOf(p.node), 0.48);
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.r + 9 + pulse, 0, Math.PI * 2);
        ctx.stroke();
      } else if (isHovered || isMatch) {
        ctx.strokeStyle = withAlpha('#ffffff', isHovered ? 0.85 : 0.6);
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.r + 4, 0, Math.PI * 2);
        ctx.stroke();
      }

      const showLabel =
        isSelected ||
        isHovered ||
        isMatch ||
        (focus && near!.has(id)) ||
        (!focus && !queryActive && (hubs.has(id) || p.node.type === 'project') && view.zoom >= 0.78);
      if (showLabel) drawPillLabel(p, isSelected || isHovered, placed);
    }
  }

  function drawPillLabel(p: Point, priority: boolean, placed: { x: number; y: number; w: number; h: number }[]) {
    if (!ctx) return;
    const raw = p.node.label;
    const text = raw.length > 26 ? `${raw.slice(0, 26)}...` : raw;
    ctx.font = priority ? '600 12px "Open Sans", system-ui, sans-serif' : '500 11px "Open Sans", system-ui, sans-serif';
    const textW = ctx.measureText(text).width;
    const h = priority ? 23 : 20;
    const w = textW + 22;
    const x = clamp(p.sx + p.r + 8, 8, Math.max(8, width - w - 8));
    const y = clamp(p.sy - h / 2, 8, Math.max(8, height - h - 8));

    if (!priority && placed.some((b) => x < b.x + b.w + 4 && x + w + 4 > b.x && y < b.y + b.h + 3 && y + h + 3 > b.y)) {
      return;
    }
    placed.push({ x, y, w, h });

    const color = colorOf(p.node);
    ctx.save();
    ctx.fillStyle = priority ? 'rgba(9, 15, 29, 0.94)' : 'rgba(9, 15, 29, 0.78)';
    ctx.strokeStyle = priority ? withAlpha(color, 0.82) : 'rgba(148, 163, 184, 0.24)';
    ctx.lineWidth = 1;
    roundRect(ctx, x, y, w, h, 6);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x + 8, y + h / 2, 2.8, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = priority ? '#f8fafc' : '#cbd5e1';
    ctx.fillText(text, x + 15, y + h / 2 + 4);
    ctx.restore();
  }

  function loop(time: number) {
    if (!alive || !canvas.isConnected) return;
    if (autoRotate && !reduced && !targetView && time - lastInput > 2800 && !selected && layoutMode !== 'timeline') {
      view.yaw += 0.0014;
    }
    draw(time);
    frame = requestAnimationFrame(loop);
  }

  function pick(x: number, y: number) {
    let best: Point | null = null;
    let bestDistance = 18;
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

  function focusNode(id: string) {
    const p = points.get(id);
    if (!p) return;
    selected = id;
    if (layoutMode === 'timeline') {
      targetView = { yaw: 0.05, pitch: -0.08, zoom: Math.max(view.zoom, 1.3), panX: -p.x * Math.min(width, height) * 0.28, panY: 0 };
    } else {
      const targetYaw = Math.atan2(p.x, -p.z);
      const horiz = Math.hypot(p.x, p.z);
      const targetPitch = clamp(-Math.atan2(p.y, Math.max(0.15, horiz)) * 0.65, -1.1, 1.1);
      targetView = { yaw: targetYaw, pitch: targetPitch, zoom: Math.max(view.zoom, 1.28), panX: 0, panY: 0 };
    }
    lastInput = performance.now();
    if (reduced) draw(0);
  }

  const pointers = new Map<number, { x: number; y: number }>();
  let moved = 0;
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    moved = 0;
    targetView = null;
    lastInput = performance.now();
  };
  canvas.onpointermove = (e) => {
    const before = pointers.get(e.pointerId);
    if (!before) {
      const hit = pick(e.offsetX, e.offsetY);
      const next = hit?.node.id ?? null;
      if (next !== hovered) {
        hovered = next;
        canvas.style.cursor = hit ? 'pointer' : 'grab';
        if (reduced) draw(0);
      }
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
      if (was > 0) view.zoom = clamp(view.zoom * (now / was), 0.45, 4);
      view.panX += dx / 2;
      view.panY += dy / 2;
    } else if (e.shiftKey || e.buttons === 2) {
      view.panX += dx;
      view.panY += dy;
    } else {
      view.yaw += dx * 0.008;
      view.pitch = clamp(view.pitch + dy * 0.008, -1.35, 1.35);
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
    targetView = null;
    view.zoom = clamp(view.zoom * Math.exp(-e.deltaY * 0.0015), 0.45, 4);
    lastInput = performance.now();
    if (reduced) draw(0);
  };
  canvas.onkeydown = (e) => {
    const step = 0.14;
    const keys: Record<string, () => void> = {
      ArrowLeft: () => {
        targetView = null;
        view.yaw -= step;
      },
      ArrowRight: () => {
        targetView = null;
        view.yaw += step;
      },
      ArrowUp: () => {
        targetView = null;
        view.pitch = clamp(view.pitch - step, -1.35, 1.35);
      },
      ArrowDown: () => {
        targetView = null;
        view.pitch = clamp(view.pitch + step, -1.35, 1.35);
      },
      '+': () => {
        targetView = null;
        view.zoom = clamp(view.zoom * 1.16, 0.45, 4);
      },
      '=': () => {
        targetView = null;
        view.zoom = clamp(view.zoom * 1.16, 0.45, 4);
      },
      '-': () => {
        targetView = null;
        view.zoom = clamp(view.zoom / 1.16, 0.45, 4);
      },
      '0': () => {
        targetView = defaultView();
      },
      ']': () => {
        const nextId = order[(order.findIndex((p) => p.node.id === selected) + 1) % order.length]?.node.id ?? null;
        if (nextId) focusNode(nextId);
        choose(nextId);
      },
      '[': () => {
        const prevId = order.at((order.findIndex((p) => p.node.id === selected) - 1) % order.length)?.node.id ?? null;
        if (prevId) focusNode(prevId);
        choose(prevId);
      },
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
    focus(id) {
      focusNode(id);
    },
    setLayout(mode) {
      layoutMode = mode;
      const target = layouts[mode];
      for (const p of list) {
        const pos = target.get(p.node.id);
        if (pos) {
          p.tx = pos.x;
          p.ty = pos.y;
          p.tz = pos.z;
        }
      }
      targetView = defaultView();
      lastInput = performance.now();
      if (reduced) draw(0);
    },
    setQuery(q) {
      searchTerm = q.trim().toLowerCase();
      if (reduced) draw(0);
    },
    zoomBy(factor) {
      targetView = { ...view, zoom: clamp(view.zoom * factor, 0.45, 4) };
      lastInput = performance.now();
      if (reduced) draw(0);
    },
    resetView() {
      targetView = defaultView();
      lastInput = performance.now();
      if (reduced) draw(0);
    },
    setAutoRotate(on) {
      autoRotate = on && !reduced;
    },
    destroy() {
      alive = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
    },
  };
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function shortestAngle(from: number, to: number) {
  let diff = (to - from) % (Math.PI * 2);
  if (diff > Math.PI) diff -= Math.PI * 2;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function withAlpha(hex: string, alpha: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${clamp(alpha, 0, 1).toFixed(3)})`;
}
