import './icon-fonts.css';
import type { Box, Page } from '../../spec/diagrams/scene.ts';

export const iconPacks = { mdi: 'Material Design Icons', tabler: 'Tabler Icons', bi: 'Bootstrap Icons', simple: 'Simple Icons' };
export type IconPack = keyof typeof iconPacks;
export interface DiagramIcon {
  key: string;
  pack: IconPack;
  glyph: string;
  name: string;
  alias?: string;
}
const icons = new Map<string, DiagramIcon>();
let pending: Promise<void> | undefined;
export async function iconCatalog() {
  pending ??= import('virtual:tasklog-diagram-icons')
    .then(({ default: rows }) => {
      for (const [key, glyph, title, alias] of rows) {
        const [pack, slug] = key.split(':');
        icons.set(key, { key, pack: pack as IconPack, glyph, alias, name: title || slug.replaceAll('-', ' ') });
      }
    })
    .catch((error) => {
      pending = undefined;
      throw error;
    });
  await pending;
  return icons;
}

export function iconFamily(pack: IconPack) {
  return 'Tasklog-' + pack;
}

const loaded = new Set<IconPack>();
export async function loadIconFont(pack: IconPack) {
  if (loaded.has(pack)) return;
  const faces = await document.fonts.load('32px ' + iconFamily(pack));
  if (!faces.length) throw new Error(iconPacks[pack] + 'のアイコンを読み込めませんでした。');
  loaded.add(pack);
}

// The canvas and exports use the same local fonts. Never paint a missing-glyph box into a saved PNG.
export async function prepareIcons(page: Page) {
  const keys = new Set(page.elements.flatMap((e) => (e.kind === 'rect' && e.icon ? [e.icon] : [])));
  if (!keys.size) return;
  const catalog = await iconCatalog();
  const packs = new Set<IconPack>();
  for (const key of keys) {
    const entry = catalog.get(key);
    if (!entry) throw new Error('図に未対応のアイコンが含まれています。アイコンを変更してください。');
    packs.add(entry.pack);
  }
  await Promise.all([...packs].map(loadIconFont));
}

export function paintIcon(ctx: CanvasRenderingContext2D, key: string, [x, y, w, h]: Box, color: string) {
  const entry = icons.get(key);
  if (!entry || !loaded.has(entry.pack) || w < 1 || h < 1) return;
  const size = Math.min(w, h) * 0.76;
  ctx.save();
  ctx.font = size + 'px ' + iconFamily(entry.pack);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
  ctx.fillStyle = color;
  const metrics = ctx.measureText(entry.glyph);
  ctx.fillText(entry.glyph, x + w / 2, y + h / 2 + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2, w);
  ctx.restore();
}
