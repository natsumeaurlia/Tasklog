import { linkLabel } from '../../spec/diagrams/geometry.ts';
import type { DiagramPlan } from '../../spec/diagrams/ai-plan.ts';
import { createBlankScene, createId, parseScene, type Box, type Connector, type Shape, type Page } from '../../spec/diagrams/scene.ts';
import { arrangeSelection } from './editor-commands.ts';
import { overlaps, pad, PageIndex } from './editor-geometry.ts';
import { mindMap } from './layout-mindmap.ts';
import { architectureIcon } from './icon-presets.ts';
import { flow, flowDown } from './layout.ts';

const shades = {
  box: { fill: '#eaf3ff', stroke: '#26568a' },
  root: { fill: '#eeebff', stroke: '#5444ab' },
  leaf: { fill: '#f1f5f9', stroke: '#3c536c' },
  decision: { fill: '#fff4d8', stroke: '#895016' },
  terminal: { fill: '#dcf8ef', stroke: '#126656' },
};

// Leave space for the narrower text area inside a diamond or ellipse.
function nodeBox(kind: 'rect' | 'diamond' | 'ellipse', label: string): Box {
  const length = Array.from(label).length;
  const [widthRatio, heightRatio] = kind === 'diamond' ? [0.6, 0.5] : kind === 'ellipse' ? [0.8, 0.7] : [1, 1];
  const columns = Math.max(8, Math.min(12, length));
  const w = Math.ceil((columns * 16 + 18) / widthRatio);
  const h = Math.ceil((Math.ceil(length / columns) * 21 + 12) / heightRatio);
  return [0, 0, w, Math.max(h, kind === 'diamond' ? 108 : kind === 'ellipse' ? 76 : 64)];
}

// The center of a trunk often belongs to several outgoing connectors. Pick a clear
// point on the actual routed line, then keep that fraction when either endpoint moves.
function placeLabels(page: Page, lines: Connector[]) {
  const index = new PageIndex(page);
  const occupied = page.elements.flatMap((node) => ('box' in node ? [pad(node.box, 5)] : []));
  const paths = lines.map((line) => {
    const points = index.paths.get(line.id)!;
    return points.slice(1).map(([x, y], i): Box => {
      const [a, b] = points[i];
      return pad([Math.min(x, a), Math.min(y, b), Math.abs(x - a), Math.abs(y - b)], 3);
    });
  });
  for (const [i, line] of lines.entries()) {
    if (!line.text) continue;
    const points = index.paths.get(line.id)!;
    let best = Infinity;
    let chosen = 0.5;
    for (let step = 0; step <= 18; step++) {
      const labelAt = 0.5 + (step % 2 === 1 ? 1 : -1) * Math.ceil(step / 2) * 0.05;
      const label = linkLabel({ ...line, labelAt }, points);
      const collisions = occupied.filter((box) => overlaps(box, label)).length;
      const crossings = paths.filter((segments, j) => j !== i && segments.some((box) => overlaps(box, label))).length;
      const penalty = collisions * (lines.length + 1) + crossings;
      if (penalty < best) {
        chosen = labelAt;
        best = penalty;
        if (!penalty) break;
      }
    }
    if (chosen !== 0.5) line.labelAt = chosen;
    occupied.push(pad(linkLabel(line, points), 5));
  }
}

/** Only Tasklog creates elements, styles, endpoints and coordinates. */
export function sceneFromPlan(plan: DiagramPlan, withIcons = true) {
  const scene = createBlankScene(plan.title);
  const page = scene.pages[0];
  const ids = new Map(plan.nodes.map((node) => [node.id, createId('e')]));
  const children = new Set(plan.edges.map((edge) => edge.to));
  const parents = new Set(plan.edges.map((edge) => edge.from));
  const map = plan.kind === 'mindmap';
  const horizontal = map || plan.kind === 'architecture';
  const nodes = plan.nodes.map(({ id, label, shape }): Shape => {
    const root = !children.has(id);
    const type = plan.kind === 'flow' ? (shape ?? 'box') : root ? 'root' : parents.has(id) ? 'box' : 'leaf';
    const kind = type === 'decision' ? 'diamond' : type === 'terminal' || (map && root) ? 'ellipse' : 'rect';
    const text = label.replace(/\s+/g, ' ');
    const preset = withIcons && plan.kind === 'architecture' ? architectureIcon(text) : undefined;
    if (preset) {
      const length = Array.from(text).reduce((width, char) => width + (/^[\x20-\x7e]$/.test(char) ? 10 : 16), 0);
      const w = Math.min(198, Math.max(116, length + 18));
      const h = 86 + Math.max(0, Math.ceil(length / (w - 16)) - 1) * 21;
      return {
        id: ids.get(id)!,
        kind: 'rect',
        text,
        icon: preset.key,
        box: [0, 0, w, h],
        style: { fill: '#ffffff', stroke: preset.color ?? shades[type].stroke, width: 1.5, fontSize: 16 },
      };
    }
    return { id: ids.get(id)!, kind, text, box: nodeBox(kind, text), style: { ...shades[type], fontSize: 16 } };
  });
  const lines = plan.edges.map(({ from, to, label }): Connector => ({
    id: createId('e'),
    kind: 'connector',
    from: { id: ids.get(from)!, port: horizontal ? 'right' : 'bottom' },
    to: { id: ids.get(to)!, port: horizontal ? 'left' : 'top' },
    route: map ? 'curve' : 'orthogonal',
    via: [],
    ...(label ? { text: label.replace(/\s+/g, ' ') } : {}),
    style: { stroke: '#516683', fontSize: 14 },
  }));
  page.elements = [...lines, ...nodes];
  const spacing = Math.max(60, ...lines.map((line) => (line.text ? linkLabel(line, [])[2] + 42 : 0)));
  const layout = map ? mindMap : horizontal ? flow(0, spacing, 52) : flowDown;
  const arranged = arrangeSelection(new PageIndex(page), [...ids.values()], layout);
  const boxes = new Map(arranged.elements.filter((n) => 'box' in n).map((n) => [n.id, n.box]));
  for (const line of lines) {
    if (!('id' in line.from && 'id' in line.to)) continue;
    const [x, y] = boxes.get(line.from.id)!;
    const [tx, ty] = boxes.get(line.to.id)!;
    if (map && tx < x) {
      line.from.port = 'left';
      line.to.port = 'right';
    } else if (plan.kind === 'architecture' && tx > x && Math.abs(ty - y) > 64) {
      line.from.port = ty < y ? 'top' : 'bottom';
    } else if (!map && (horizontal ? tx <= x : ty <= y)) {
      // Return paths run outside the forward flow.
      line.from.port = line.to.port = horizontal ? (y <= ty ? 'top' : 'bottom') : tx > x ? 'left' : 'right';
    }
  }
  if (plan.kind === 'architecture' && lines.some((line) => line.text)) placeLabels(arranged, lines);
  scene.pages[0] = arranged;
  return parseScene(scene);
}

/** A local, literal flow for spaces without an AI backend. */
export function planFromSteps(prompt: string): DiagramPlan {
  const steps = prompt
    .split(/(?:\r?\n|→|->|⇒)/)
    .map((step) => step.trim())
    .filter(Boolean);
  if (steps.length < 2 || steps.length > 24) throw new Error('矢印（→）または改行で、2〜24個の手順に区切ってください。');
  if (steps.some((step) => step.length > 48)) throw new Error('各手順を48文字以内に短くしてください。');
  return {
    title: steps[0] + 'の流れ',
    kind: 'flow',
    nodes: steps.map((label, i) => ({ id: String(i), label, shape: !i || i === steps.length - 1 ? 'terminal' : 'box' })),
    edges: steps.slice(1).map((_, i) => ({ from: String(i), to: String(i + 1) })),
  };
}
