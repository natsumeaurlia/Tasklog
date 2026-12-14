// Synthetic schema-1 documents only. No account data, storage or product imports.
export const width = 1280;
export const height = 720;
export const previewBounds = [-80, -40, 640, 360];

export function example() {
  return {
    schema: 1,
    pages: [
      {
        id: 'p_1',
        name: '受付',
        elements: [
          { id: 'e_1', kind: 'rect', box: [0, 0, 160, 80], text: '申込', style: { fill: '#e0f2fe' } },
          { id: 'e_2', kind: 'rect', box: [320, 0, 160, 80], text: '確認' },
          {
            id: 'e_3',
            kind: 'connector',
            from: { id: 'e_1', port: 'right' },
            to: { id: 'e_2', port: 'left' },
            route: 'orthogonal',
            via: [],
          },
        ],
      },
    ],
  };
}

function generator(seed) {
  let state = seed >>> 0;
  return (limit) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * limit);
  };
}

const sentence = Array.from('受付担当者が申込内容と添付資料を確認して通知を送信する').slice(0, 24).join('');
const kinds = ['rect', 'rect', 'rect', 'note', 'note', 'ellipse', 'rect', 'group', 'rect', 'rect'];
const colors = ['#e0f2fe', '#dcfce7', '#ede9fe', '#ffe4e6'];

export function fixture(count, { pages = 1, images = 0, complex = false } = {}) {
  if (!Number.isInteger(count) || count < 20 || count % 20) throw new RangeError('Expected a positive multiple of 20');
  const cols = count <= 100 ? 10 : count <= 1000 ? 40 : 100;
  const random = generator(42);
  return {
    schema: 1,
    pages: Array.from({ length: pages }, (_, page) => {
      const id = (index) => 'e_' + page + '_' + index;
      const nodes = Array.from({ length: count }, (_, i) => {
        const slot = i % 10;
        const kind = i < images ? 'image' : kinds[slot];
        const x = (i % cols) * 320 + 48,
          y = Math.floor(i / cols) * 144 + 24;
        if (kind === 'image') return { id: id(i), kind, box: [x, y, 224, 96], assetId: 'a_' + i, alt: '画像' + i };
        const group = kind === 'group';
        return {
          id: id(i),
          kind,
          box: group ? [x - 12, y - 12, 568, 120] : [slot >= 8 ? x - 320 : x, y, 224, 96],
          ...(slot >= 8 ? { parentId: id(i - slot + 7) } : {}),
          text: kind === 'note' ? sentence : '',
          style: { fill: group ? 'transparent' : kind === 'note' ? '#fef3c7' : colors[random(colors.length)] },
        };
      });
      const edges = Array.from({ length: count * 1.5 }, (_, i) => {
        const start = i % count;
        const end = (start + (i < count ? 1 : 1 + random(3) * cols + random(4))) % count;
        return {
          id: id(count + i),
          kind: 'connector',
          from: { id: id(start), port: 'right' },
          to: { id: id(end), port: 'left' },
          route: complex ? 'orthogonal' : 'straight',
          via: [],
        };
      });
      return { id: 'p_' + page, name: 'ページ' + (page + 1), elements: [...edges, ...nodes] };
    }),
  };
}

export function cameraFor(page, limit = false) {
  if (limit) return { zoom: 0.2, x: 0, y: 0 };
  const nodes = page.elements.filter((n) => n.box);
  const w = Math.max(...nodes.map(({ box: b }) => b[0] + b[2])) + 48;
  const h = Math.max(...nodes.map(({ box: b }) => b[1] + b[3])) + 24;
  return { zoom: Math.min(width / w, height / h), x: 0, y: 0 };
}

export function mapPreview([x, y], rect, [left, top, w, h]) {
  return [left + ((x - rect.left) / rect.width) * w, top + ((y - rect.top) / rect.height) * h];
}

export function center([x, y, w, h]) {
  return [x + w / 2, y + h / 2];
}

export function nodeData(shape, assets) {
  const [x, y, w, h] = shape.box;
  const label = shape.text ?? '';
  return {
    id: shape.id,
    kind: shape.kind === 'group' ? 'rect' : shape.kind,
    x,
    y,
    w,
    h,
    text: shape.kind === 'note' ? label.slice(0, 12) + '\n' + label.slice(12) : label,
    fill: shape.style?.fill ?? 'transparent',
    stroke: '#334155',
    strokeWidth: 2,
    fontSize: 16,
    groupId: shape.parentId,
    imageHref: assets.get(shape.assetId),
  };
}

export function summary(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const pick = (p) => Math.round(sorted[Math.ceil(sorted.length * p) - 1] * 100) / 100;
  return sorted.length ? { count: sorted.length, p50: pick(0.5), p95: pick(0.95), max: pick(1) } : null;
}
