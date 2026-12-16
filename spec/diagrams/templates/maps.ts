import { blue, gold, ink, lilac, mint, mist, paper, rose, tone, type Layout } from './drawing.ts';
import type { Port } from '../scene.ts';

export function chain(...steps: string[]): Layout {
  return ({ box, arrow }) => {
    let previous = '';
    steps.forEach((step, i) => {
      const next = box(step, [i * 210, 0, 161, 86], tone(i), i === 0 || i === steps.length - 1 ? 'ellipse' : 'rect');
      if (previous) arrow(previous, next);
      previous = next;
    });
  };
}

export function decision(first: string, condition: string, yes: string, no: string, end: string): Layout {
  return ({ box, arrow }) => {
    const start = box(first, [0, 128, 155, 80], blue, 'ellipse');
    const check = box(condition, [228, 90, 194, 156], gold, 'diamond');
    const pass = box(yes, [510, 24, 160, 70], mint);
    const retry = box(no, [510, 240, 160, 70], rose);
    const final = box(end, [756, 128, 155, 80], lilac, 'ellipse');
    arrow(start, check);
    arrow(check, pass, 'top', 'left', 'はい');
    arrow(check, retry, 'bottom', 'left', 'いいえ');
    arrow(pass, final, 'right', 'top');
    arrow(retry, final, 'right', 'bottom');
  };
}

export function swimlanes(lanes: string[], ...steps: [number, string][]): Layout {
  return ({ box, arrow }) => {
    lanes.forEach((name, i) => {
      box(name, [0, i * 124, 122, 120], tone(i));
      box('', [126, i * 124, steps.length * 176, 120], i % 2 ? mist : paper, 'rect', { stroke: '#92a6c2' });
    });
    let prev = '';
    steps.forEach(([lane, name], i) => {
      const id = box(name, [145 + i * 176, lane * 124 + 28, 138, 64], tone(lane));
      if (prev) arrow(prev, id);
      prev = id;
    });
  };
}

export function tree(root: string, ...groups: [string, ...string[]][]): Layout {
  return ({ box, arrow }) => {
    const cell = 158;
    const width = groups.reduce((n, g) => n + Math.max(1, g.length - 1) * cell + 18, 0) - 18;
    const parent = box(root, [(width - 212) / 2, 0, 212, 66], lilac);
    let x = 0;
    groups.forEach(([heading, ...children], i) => {
      const w = cell * Math.max(children.length, 1);
      const node = box(heading, [x + (w - 148) / 2, 140, 148, 62], tone(i));
      arrow(parent, node, 'bottom', 'top');
      children.forEach((name, j) => arrow(node, box(name, [x + j * cell + 7, 275, cell - 14, 60], mist), 'bottom', 'top'));
      x += w + 18;
    });
  };
}

export function radial(center: string, items: string[], style: 'bubble' | 'note' | 'rect' = 'rect'): Layout {
  return ({ box, arrow }) => {
    const hub = box(center, [306, 210, 196, 98], lilac, 'ellipse', { fontSize: 18 });
    items.forEach((name, i) => {
      const a = (i * 2 * Math.PI) / items.length - Math.PI / 2;
      const x = Math.cos(a),
        y = Math.sin(a);
      const node = box(name, [318 + 314 * x, 216 + 210 * y, 172, 86], tone(i), style === 'bubble' ? 'ellipse' : style);
      const side: [Port, Port] =
        Math.abs(x) > 0.55 ? (x > 0 ? ['right', 'left'] : ['left', 'right']) : y > 0 ? ['bottom', 'top'] : ['top', 'bottom'];
      arrow(hub, node, ...side, undefined, 'straight');
    });
  };
}

export function cycle(center: string, items: string[]): Layout {
  return ({ box, arrow, label }) => {
    label(center, [238, 195, 238, 80], 23);
    const angles = items.map((_, i) => (2 * Math.PI * i) / items.length - Math.PI / 2);
    const ids = angles.map((a, i) => box(items[i], [276 + 274 * Math.cos(a), 197 + 194 * Math.sin(a), 162, 76], tone(i), 'ellipse'));
    for (const [i, id] of ids.entries()) {
      const j = (i + 1) % ids.length;
      const x = Math.cos(angles[j]) - Math.cos(angles[i]),
        y = Math.sin(angles[j]) - Math.sin(angles[i]);
      const ports: [Port, Port] =
        Math.abs(x) > Math.abs(y) ? (x > 0 ? ['right', 'left'] : ['left', 'right']) : y > 0 ? ['bottom', 'top'] : ['top', 'bottom'];
      arrow(id, ids[j], ...ports, undefined, 'straight');
    }
  };
}

export function fork(start: string, first: [string, string], second: [string, string], finish: string): Layout {
  return ({ box, arrow }) => {
    const origin = box(start, [0, 125, 156, 78], blue, 'ellipse');
    const end = box(finish, [747, 125, 156, 78], mint, 'ellipse');
    [first, second].forEach(([a, b], i) => {
      const left = box(a, [236, 26 + i * 200, 166, 76], tone(i + 2));
      const right = box(b, [504, 26 + i * 200, 166, 76], tone(i + 3));
      arrow(origin, left);
      arrow(left, right);
      arrow(right, end);
    });
  };
}

export function timeline(...milestones: [string, string][]): Layout {
  return ({ box, path }) => {
    path(
      [
        [28, 154],
        [milestones.length * 185 - 34, 154],
      ],
      ink,
      4
    );
    milestones.forEach(([label, event], i) => {
      const x = i * 185;
      const upper = i % 2 === 0;
      path([
        [x + 82, upper ? 100 : 207],
        [x + 82, 154],
      ]);
      box(label, [x + 38, 129, 88, 50], tone(i), 'ellipse');
      box(event, [x, upper ? 0 : 207, 164, 100], tone(i), 'note');
    });
  };
}
export function journey(stages: [string, string, string, number][]): Layout {
  return ({ box, path }) => {
    const dots: [number, number][] = [];
    stages.forEach(([stage, action, need, mood], i) => {
      const x = i * 188;
      box(stage, [x, 0, 180, 57], tone(i));
      box(action, [x, 70, 180, 78], mist);
      box(need, [x, 312, 180, 94], tone(i), 'note');
      dots.push([x + 90, 232 - mood * 46]);
    });
    path(dots, ink, 3);
    dots.forEach(([x, y], i) =>
      box(['困惑', '普通', '満足'][stages[i][3] + 1], [x - 38, y - 24, 76, 48], tone(i), 'ellipse', { fontSize: 14 })
    );
  };
}
export function fishbone(result: string, branches: [string, string][]): Layout {
  return ({ box, path }) => {
    path(
      [
        [20, 228],
        [806, 228],
      ],
      ink,
      4
    );
    box(result, [806, 173, 190, 110], rose, 'ellipse');
    branches.forEach(([area, cause], i) => {
      const x = Math.floor(i / 2) * 244,
        above = i % 2 === 0;
      const y = above ? 0 : 400;
      box(area, [x, y, 172, 56], tone(i));
      path(
        [
          [x + 86, above ? 56 : 400],
          [x + 213, 228],
        ],
        ink,
        2
      );
      box(cause, [x - 8, above ? 104 : 290, 164, 60], mist, 'note', { fontSize: 15 });
    });
  };
}

export function venn(labels: string[], shared: string): Layout {
  return ({ box, label }) => {
    const circles = labels.length;
    const centers =
      circles === 2
        ? [
            [209, 193],
            [427, 193],
          ]
        : circles === 3
          ? [
              [328, 163],
              [220, 351],
              [436, 351],
            ]
          : [
              [224, 157],
              [420, 157],
              [224, 354],
              [420, 354],
            ];
    centers.forEach(([x, y], i) => box('', [x - 164, y - 155, 328, 310], tone(i) + '91', 'ellipse'));
    const middle = circles === 2 ? 193 : circles === 3 ? 288 : 256;
    centers.forEach(([x, y], i) =>
      label(labels[i], [x + (x < 300 ? -60 : x > 350 ? 60 : 0) - 86, y + (circles === 2 ? 0 : y < 200 ? -38 : 40) - 28, 172, 56], 18)
    );
    label(shared, [258, middle - 22, 128, 44], 15);
  };
}
export function funnel(stages: [string, string][]): Layout {
  return ({ box, arrow }) => {
    let prev = '';
    stages.forEach(([stage, metric], i) => {
      const node = box(stage, [i * 57, i * 110, 620 - i * 114, 76], tone(i), 'rect', { fontSize: 21 });
      box(metric, [672, i * 110, 177, 76], mist);
      if (prev) arrow(prev, node, 'bottom', 'top');
      prev = node;
    });
  };
}
