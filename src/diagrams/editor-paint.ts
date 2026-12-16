import { angle, linkLabel } from '../../spec/diagrams/geometry.ts';
import { DEFAULT_STYLE } from '../../spec/diagrams/scene.ts';
import type { Box, Point, Shape, Style } from '../../spec/diagrams/scene.ts';
import { center, iconBoxes, PageIndex } from './editor-geometry.ts';
import { paintIcon, prepareIcons } from './icon-fonts.ts';

export type ImageLoader = (assetId: string) => Promise<Blob>;
export type Preview = { blob: Blob; bounds: Box; width: number; height: number; elements: Record<string, Box> };
export const labelFont = '"Open Sans", "Hiragino Sans", "Yu Gothic UI", sans-serif';

type Context = CanvasRenderingContext2D;

export async function readImage(blob: Blob, maxSize = 2048) {
  if (blob.size > 10 * 1024 * 1024) throw new Error('画像は1枚10 MiBまでです。');
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const magic = String.fromCharCode(...bytes);
  const type = magic.startsWith('\x89PNG\r\n\x1a\n')
    ? 'image/png'
    : magic.startsWith('\xff\xd8\xff')
      ? 'image/jpeg'
      : magic.startsWith('RIFF') && magic.slice(8) === 'WEBP'
        ? 'image/webp'
        : undefined;
  if (!type) throw new Error('PNG、JPEG、WebPの画像を選択してください。');
  const image = await createImageBitmap(blob.slice(0, blob.size, type));
  const factor = maxSize / Math.max(image.width, image.height);
  if (factor >= 1) return image;
  try {
    return await createImageBitmap(image, {
      resizeWidth: Math.max(1, Math.round(image.width * factor)),
      resizeHeight: Math.max(1, Math.round(image.height * factor)),
      resizeQuality: 'high',
    });
  } finally {
    image.close();
  }
}

// Resolve only locally authorized asset IDs. A page change retires its decodes,
// including in-flight work that finishes after the old page has been released.
export function imagePool(load: ImageLoader | undefined, invalidate: () => void, error: (message: string) => void) {
  const cache = new Map<string, { bitmap?: ImageBitmap; size: number; pending: boolean; failed?: boolean }>();
  // Divide a 16-megapixel budget across the page. Evicting visible images on
  // every repaint would otherwise cause a fetch/decode loop on a dense canvas.
  let maxSize = 2048;
  function setPage(elements: Shape[]) {
    const ids = new Set<string>();
    for (const item of elements) if (item.kind === 'image') ids.add(item.assetId);
    maxSize = Math.min(2048, Math.floor(Math.sqrt((16 * 1024 * 1024) / Math.max(1, ids.size))));
    for (const [id, entry] of cache) {
      if (!ids.has(id) || entry.size > maxSize) {
        entry.bitmap?.close();
        cache.delete(id);
      }
    }
  }
  const queue: (() => Promise<void>)[] = [];
  let active = 0;
  function pump() {
    while (queue.length && active < 4) {
      active++;
      void queue.shift()!().finally(() => {
        active--;
        pump();
      });
    }
  }

  function get(id: string, desired: number) {
    if (!load) return;
    let entry = cache.get(id);
    if (!entry) {
      entry = { size: 0, pending: false };
      cache.set(id, entry);
    }
    const size = Math.min(maxSize, Math.max(128, 2 ** Math.ceil(Math.log2(desired))));
    if (entry.pending || entry.failed || entry.size >= size) {
      return entry.bitmap;
    }
    entry.pending = true;
    const current = entry;
    queue.push(async () => {
      if (cache.get(id) !== current) return;
      try {
        const image = await readImage(await load(id), size);
        if (cache.get(id) !== current) {
          image.close();
          return;
        }
        current.bitmap?.close();
        current.bitmap = image;
        current.size = size;
        if (size > maxSize) {
          image.close();
          cache.delete(id);
        }
        invalidate();
      } catch (cause) {
        if (cache.get(id) === current) {
          current.failed = true;
          error(cause instanceof Error ? cause.message : '読み込めない画像があります。画像を確認してから再試行してください。');
        }
      } finally {
        current.pending = false;
      }
    });
    pump();
    return entry.bitmap;
  }

  return {
    get,
    setPage,
    retryFailed() {
      for (const entry of cache.values()) entry.failed = false;
    },
    clear() {
      queue.length = 0;
      for (const entry of cache.values()) entry.bitmap?.close();
      cache.clear();
    },
  };
}

export function trace(ctx: Context, path: Point[]) {
  if (!path.length) return;
  ctx.beginPath();
  ctx.moveTo(...path[0]);
  if (path.length === 1) ctx.lineTo(path[0][0] + 0.01, path[0][1]);
  for (let i = 1; i < path.length; i++) ctx.lineTo(...path[i]);
  ctx.stroke();
}

function drawText(ctx: Context, text: string, [x, y, w, h]: Box, style: Required<Style>) {
  if (!text || w < 1 || h < 1) return;
  const size = style.fontSize,
    lineHeight = size * 1.3;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.font = size + 'px ' + labelFont;
  ctx.textAlign = style.align;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = style.stroke;
  const tx = x + (style.align === 'start' ? 5 : style.align === 'end' ? w - 5 : w / 2);
  const rows: string[] = [];
  const maxRows = Math.max(1, Math.floor(h / lineHeight));
  const available = Math.max(1, w - 10);
  // Avoid quadratic remeasurement of long pasted text and avoid splitting a surrogate pair.
  for (const paragraph of text.split('\n')) {
    let line = '',
      width = 0;
    if (paragraph.length <= 256 && ctx.measureText(paragraph).width <= available) line = paragraph;
    else
      for (const character of paragraph) {
        const advance = ctx.measureText(character).width;
        if (line && width + advance > available) {
          rows.push(line);
          if (rows.length === maxRows) break;
          line = '';
          width = 0;
        }
        line += character;
        width += advance;
      }
    if (rows.length === maxRows) break;
    rows.push(line);
    if (rows.length === maxRows) break;
  }
  const start = y + h / 2 - ((rows.length - 1) * lineHeight) / 2;
  for (const [i, line] of rows.entries()) ctx.fillText(line, tx, start + i * lineHeight, available);
  ctx.restore();
}

export function textBox(shape: Shape, path?: Point[]): Box | undefined {
  if (shape.kind === 'pen' || shape.kind === 'image') return;
  if (shape.kind === 'connector') return path && linkLabel(shape, path);
  const [x, y, w, h] = shape.box;
  if (shape.kind === 'rect' && shape.icon) return iconBoxes(shape.box, true, shape.style?.fontSize ?? DEFAULT_STYLE.fontSize).caption;
  if (shape.kind === 'frame') return [x, y, w, Math.min(h, 24)];
  if (shape.kind === 'diamond') return [x + w / 5, y + h / 4, w * 0.6, h / 2];
  if (shape.kind === 'ellipse') return [x + w * 0.1, y + h * 0.15, w * 0.8, h * 0.7];
  return shape.box;
}

export function paint(ctx: Context, shape: Shape, path?: Point[], image?: ImageBitmap, showText = true) {
  const style = { ...DEFAULT_STYLE, ...shape.style };
  ctx.save();
  ctx.strokeStyle = style.stroke;
  ctx.fillStyle = style.fill;
  ctx.lineWidth = style.width || 1;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (shape.kind === 'pen') {
    if (style.width) trace(ctx, shape.points);
  } else if (shape.kind === 'connector') {
    if (style.width && path?.length) {
      trace(ctx, path);
      const tail = path[path.length - 1];
      const prev = path.at(-2);
      if (prev) {
        const angle = Math.atan2(tail[1] - prev[1], tail[0] - prev[0]);
        const radius = Math.min(10, 5 + style.width);
        const wing = (a: number): Point => [tail[0] - radius * Math.cos(a), tail[1] - radius * Math.sin(a)];
        trace(ctx, [wing(angle - 0.48), tail, wing(angle + 0.48)]);
      }
    }
    if (shape.text && showText && path) {
      const box = linkLabel(shape, path);
      ctx.fillStyle = style.fill === 'transparent' ? '#ffffff' : style.fill;
      ctx.fillRect(...box);
      drawText(ctx, shape.text, box, style);
    }
  } else {
    const [x, y, w, h] = shape.box;
    const [cx, cy] = center(shape.box);
    if (shape.rotation) {
      ctx.translate(cx, cy);
      const [cos, sin] = angle(shape.rotation);
      ctx.rotate(Math.atan2(sin, cos));
      ctx.translate(-cx, -cy);
    }
    if (shape.kind === 'image') {
      if (image) ctx.drawImage(image, x, y, w, h);
      else {
        ctx.fillStyle = '#f1f5f9';
        ctx.fillRect(x, y, w, h);
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(x, y, w, h);
        if (showText) drawText(ctx, shape.alt || '画像', shape.box, style);
      }
    } else {
      if (shape.kind !== 'group') {
        ctx.beginPath();
        switch (shape.kind) {
          case 'ellipse':
            ctx.ellipse(cx, cy, w / 2, h / 2, 0, 0, Math.PI * 2);
            break;
          case 'diamond':
            ctx.moveTo(cx, y);
            ctx.lineTo(x + w, cy);
            ctx.lineTo(cx, y + h);
            ctx.lineTo(x, cy);
            ctx.closePath();
            break;
          case 'frame':
            ctx.setLineDash([8, 4]);
            ctx.rect(x, y, w, h);
            break;
          default:
            ctx.rect(x, y, w, h);
        }
        if (style.fill !== 'transparent') ctx.fill();
        if (style.width && shape.kind !== 'text') ctx.stroke();
        if (shape.kind === 'note') {
          const fold = Math.min(14, w / 4, h / 4);
          ctx.fillStyle = '#00000016';
          ctx.beginPath();
          ctx.moveTo(x + w - fold, y + h);
          ctx.lineTo(x + w, y + h - fold);
          ctx.lineTo(x + w, y + h);
          ctx.fill();
        }
      }
      if (shape.kind === 'rect' && shape.icon) {
        paintIcon(ctx, shape.icon, iconBoxes(shape.box, !!shape.text, style.fontSize).glyph, style.stroke);
      }
      if (showText && shape.text) drawText(ctx, shape.text, textBox(shape)!, style);
    }
  }
  ctx.restore();
}

export function previewBounds(index: PageIndex) {
  const elements: Record<string, Box> = {};
  for (const shape of index.page.elements) {
    if (!index.hidden.has(shape.id)) elements[shape.id] = index.boxes.get(shape.id)!;
  }
  return { bounds: index.worldBounds, elements };
}

const maxPreviewBytes = 10 * 1024 * 1024;

// A high-entropy photo can exceed the server's PNG limit even when its
// original JPEG fits. Scale only the preview, preserving original assets and
// world coordinates. Re-encode the rendered surface, never refetch the images.
async function encodePng(canvas: HTMLCanvasElement, limit: number) {
  let output = canvas;
  try {
    for (;;) {
      const { width, height } = output;
      const blob = await new Promise<Blob>((resolve, reject) =>
        output.toBlob((result) => (result ? resolve(result) : reject(new Error('PNGの出力に失敗しました。'))), 'image/png')
      );
      if (blob.size <= limit) return { blob, width, height };
      if (width === 1 && height === 1) throw new Error('プレビュー画像のサイズを小さくできません。');
      const ratio = Math.min(0.8, Math.sqrt(limit / blob.size) * 0.94);
      const next = document.createElement('canvas');
      next.width = Math.max(1, Math.floor(width * ratio));
      next.height = Math.max(1, Math.floor(height * ratio));
      const ctx = next.getContext('2d');
      if (!ctx) throw new Error('PNGを縮小できません。');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(output, 0, 0, next.width, next.height);
      output.width = output.height = 0;
      output = next;
    }
  } finally {
    if (output !== canvas) output.width = output.height = 0;
  }
}

export async function renderPreview(index: PageIndex, load?: ImageLoader, requestedBounds?: Box, scale = 2): Promise<Preview> {
  const { bounds: all, elements } = previewBounds(index);
  const bounds = requestedBounds ?? all;
  const [left, top, w, h] = bounds;
  const factor = Math.min(scale, 4096 / w, 4096 / h, Math.sqrt(12_000_000 / (w * h)));
  const width = Math.max(1, Math.round(w * factor)),
    height = Math.max(1, Math.round(h * factor));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('PNGを作成できません。');
  try {
    await prepareIcons(index.page);
    await document.fonts.ready;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.setTransform(width / w, 0, 0, height / h, (-left * width) / w, (-top * height) / h);
    const visible = requestedBounds ? index.query(bounds) : index.page.elements;
    let last = performance.now();
    for (const shape of visible) {
      if (index.hidden.has(shape.id)) continue;
      if (shape.kind === 'image') {
        if (!load) throw new Error('画像を読み込めないため、PNGに書き出せません。');
        const image = await readImage(await load(shape.assetId), Math.max(1, Math.ceil(Math.max(shape.box[2], shape.box[3]) * factor)));
        try {
          paint(ctx, shape, undefined, image);
        } finally {
          image.close();
        }
      } else paint(ctx, shape, index.paths.get(shape.id));
      if (performance.now() - last > 12) {
        await new Promise<void>((done) => setTimeout(done, 0));
        last = performance.now();
      }
    }
    const encoded = await encodePng(canvas, requestedBounds ? Infinity : maxPreviewBytes);
    return { ...encoded, bounds, elements };
  } finally {
    canvas.width = canvas.height = 0;
  }
}
