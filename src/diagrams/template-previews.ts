import { PageIndex } from './editor-geometry.ts';
import { paint, textBox } from './editor-paint.ts';
import type { Page, Shape } from '../../spec/diagrams/scene.ts';
import { diagramFromTemplate, templateById } from '../../spec/diagrams/templates.ts';

function paintTemplate(canvas: HTMLCanvasElement) {
  const template = templateById(canvas.closest<HTMLElement>('[data-template]')?.dataset.template ?? '');
  if (!template || canvas.dataset.ready) return;
  if (canvas.width === 1) {
    canvas.width = 480;
    canvas.height = 288;
  }
  drawTemplate(canvas, diagramFromTemplate(template[0]).pages[0]);
  canvas.dataset.ready = 'true';
}

type PreviewFrame = { width: number; height: number; zoom: boolean };

export function drawTemplate(canvas: HTMLCanvasElement, page: Page, active?: Shape, frame?: PreviewFrame) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const index = new PageIndex(page);
  const [x, y, w, h] = index.bounds();
  if (frame) {
    const width = Math.max(frame.width, frame.zoom ? Math.ceil(w * 1.25) : 1);
    const height = Math.max(frame.height, frame.zoom ? Math.ceil(h * 1.25) : 1);
    // A long flow can be taller than the canvas backing-store limit.
    const density = Math.min(2, 4096 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * density));
    canvas.height = Math.max(1, Math.round(height * density));
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
  }
  ctx.resetTransform();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const large = !!frame || canvas.width > 600;
  const badge = !large && canvas.parentElement?.querySelector('.template-badge') ? canvas.height * 0.17 : 0;
  const scale = frame
    ? Math.min((canvas.width * 0.93) / w, (canvas.height * 0.91) / h)
    : Math.min((canvas.width * 0.86) / w, (canvas.height * 0.81 - badge) / h);
  ctx.setTransform(scale, 0, 0, scale, (canvas.width - w * scale) / 2 - x * scale, (canvas.height + badge - h * scale) / 2 - y * scale);
  for (const shape of page.elements) {
    const visible =
      large || shape.style?.width === 0 ? shape : { ...shape, style: { ...shape.style, width: shape.kind === 'connector' ? 3 : 1.6 } };
    paint(ctx, visible, index.paths.get(shape.id));
  }
  const focus = active && textBox(active, index.paths.get(active.id));
  if (focus) {
    ctx.strokeStyle = '#4351cf';
    ctx.lineWidth = 4 / scale;
    ctx.strokeRect(focus[0] - 3, focus[1] - 3, focus[2] + 6, focus[3] + 6);
  }
  return index;
}

// Keep canvas backing stores only for the rows in or immediately beside the scrollport.
export function paintTemplates(host: HTMLElement, lazy = false) {
  const canvases = host.querySelectorAll<HTMLCanvasElement>('[data-template] canvas');
  if (!lazy || typeof IntersectionObserver === 'undefined') {
    canvases.forEach(paintTemplate);
    return;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const item of entries) {
        const canvas = item.target as HTMLCanvasElement;
        if (item.isIntersecting) paintTemplate(canvas);
        else if (canvas.dataset.ready) {
          canvas.width = canvas.height = 1;
          delete canvas.dataset.ready;
        }
      }
    },
    { root: host, rootMargin: '260px 0px' }
  );
  canvases.forEach((canvas) => observer.observe(canvas));
  return () => observer.disconnect();
}
