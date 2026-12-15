import { PageIndex } from './editor-geometry.ts';
import { paint } from './editor-paint.ts';
import { diagramFromTemplate, diagramTemplates } from './templates.ts';

export function paintTemplates(host: HTMLElement): void {
  for (const [key] of diagramTemplates) {
    const canvas = host.querySelector<HTMLCanvasElement>(`[data-template="${key}"] canvas`);
    if (!canvas) continue;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;
    const large = canvas.width > 600;
    const page = diagramFromTemplate(key).pages[0];
    const index = new PageIndex(page);
    const [x, y, w, h] = index.bounds();
    const scale = Math.min((canvas.width * 0.83) / w, (canvas.height * 0.78) / h);
    ctx.setTransform(scale, 0, 0, scale, (canvas.width - w * scale) / 2 - x * scale, (canvas.height - h * scale) / 2 - y * scale);
    for (const shape of page.elements) {
      // Keep the small cards legible at a glance. The enlarged preview uses the actual editor styles.
      if (!large) shape.style = { ...shape.style, width: shape.kind === 'connector' ? 4 : 2 };
      paint(ctx, shape, index.paths.get(shape.id), undefined, large);
    }
  }
}
