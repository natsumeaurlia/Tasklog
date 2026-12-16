import type { Arrowhead, Point, Style } from '../../spec/diagrams/scene.ts';

type Context = CanvasRenderingContext2D;

function toward(a: Point, b: Point, distance: number): Point {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  const fraction = Math.min(0.5, distance / Math.hypot(dx, dy));
  return [a[0] + dx * fraction, a[1] + dy * fraction];
}

/** Limit each bend to half of either adjacent segment, including on short zigzags. */
export function outline(ctx: Context, points: Point[], radius: number, closed = false) {
  const n = points.length;
  if (!closed) ctx.moveTo(...points[0]);
  for (let i = closed ? 0 : 1; i < (closed ? n : n - 1); i++) {
    const p = points[i];
    if (radius) {
      const before = toward(p, points[(i + n - 1) % n], radius);
      if (i === 0) ctx.moveTo(...before);
      else ctx.lineTo(...before);
      ctx.quadraticCurveTo(...p, ...toward(p, points[(i + 1) % n], radius));
    } else if (i === 0) ctx.moveTo(...p);
    else ctx.lineTo(...p);
  }
  if (closed) ctx.closePath();
  else ctx.lineTo(...points[n - 1]);
}

/** Return the shaft endpoint so the line doesn't run through hollow markers. */
function arrow(ctx: Context, tip: Point, adjacent: Point, kind: Arrowhead, filled: boolean, width: number, shared: boolean): Point {
  if (kind === 'none') return tip;
  const dx = adjacent[0] - tip[0],
    dy = adjacent[1] - tip[1];
  const distance = Math.hypot(dx, dy);
  if (!distance) return tip;
  const open = kind === 'open' || kind === 'openThin';
  const classic = kind === 'classic' || kind === 'classicThin';
  const length = Math.min(shared ? distance / 2 : distance, open ? Math.min(10, 5 + width) * Math.cos(0.48) : Math.min(10, 8 + width));
  const half = length * (kind.endsWith('Thin') ? 0.3 : open ? Math.tan(0.48) : 0.5);
  const base = classic ? length * 0.72 : length;
  ctx.save();
  ctx.translate(...tip);
  ctx.rotate(Math.atan2(dy, dx));
  ctx.beginPath();
  if (kind === 'oval') {
    ctx.ellipse(length / 2, 0, length / 2, half, 0, 0, Math.PI * 2);
  } else {
    const wing = kind === 'diamond' || kind === 'diamondThin' ? length / 2 : length;
    ctx.moveTo(wing, -half);
    ctx.lineTo(0, 0);
    ctx.lineTo(wing, half);
    if (!open) {
      if (wing !== length || classic) ctx.lineTo(base, 0);
      ctx.closePath();
    }
  }
  if (filled && !open) {
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fill();
  }
  ctx.stroke();
  ctx.restore();
  return open ? tip : [tip[0] + (dx / distance) * base, tip[1] + (dy / distance) * base];
}

export function paintConnector(ctx: Context, path: Point[], style: Required<Style>, curved: boolean) {
  // Routes can contain coincident ports or waypoints. Never mutate the cached geometry.
  const points = path.filter(([x, y], i) => i === 0 || x !== path[i - 1][0] || y !== path[i - 1][1]);
  if (curved && points.length > 2) {
    // A curve is sampled into tiny segments. Leave room for both markers at the ends.
    const [x, y] = points[0],
      [tx, ty] = points[points.length - 1];
    let a = 1,
      b = points.length - 2;
    if (style.startArrow !== 'none') while (a <= b && Math.hypot(points[a][0] - x, points[a][1] - y) < 10) a++;
    if (style.endArrow !== 'none') while (b >= a && Math.hypot(points[b][0] - tx, points[b][1] - ty) < 10) b--;
    points.splice(b + 1, points.length - 2 - b);
    points.splice(1, a - 1);
  }
  const last = points.length - 1;
  if (last < 1) return;
  const shared = last === 1 && style.startArrow !== 'none' && style.endArrow !== 'none';
  const start = arrow(ctx, points[0], points[1], style.startArrow, style.startFill, style.width, shared);
  points[last] = arrow(ctx, points[last], points[last - 1], style.endArrow, style.endFill, style.width, shared);
  points[0] = start;
  ctx.beginPath();
  outline(ctx, points, curved ? 0 : style.cornerRadius);
  ctx.stroke();
}
