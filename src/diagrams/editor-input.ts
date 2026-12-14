import type { Shape } from '../../spec/diagrams/scene.ts';
import { isImeComposing } from '../ime.ts';
import type { CanvasAdapter } from './canvas.ts';
import { labelFont, textBox } from './editor-paint.ts';

export interface InlineEdit {
  id: string;
  position(): void;
  finish(save: boolean): boolean;
}

// Composition updates only the native control. There is one terminal write
// (blur or non-IME Enter), even if compositionend is followed by an input event.
export function editLabel(
  stage: HTMLElement,
  canvas: CanvasAdapter,
  shape: Shape,
  complete: (value?: string) => void
): InlineEdit | undefined {
  if (shape.kind === 'image' || shape.kind === 'pen' || shape.kind === 'group') return;
  const input = document.createElement('textarea');
  input.className = 'tld-edit';
  input.setAttribute('aria-label', '図形の文字を編集');
  input.value = shape.text ?? '';
  input.spellcheck = false;
  input.style.fontFamily = labelFont;
  let composing = false,
    ended = false,
    blurred = false;
  const position = () => {
    const item = canvas.index.byId.get(shape.id);
    if (!item) return;
    const box = textBox(item, canvas.index.paths.get(item.id));
    if (!box) return;
    const [x, y, w, h] = box;
    const [left, top] = canvas.toScreen([x, y]);
    const z = canvas.view.zoom;
    const font = Math.max(12, Math.min(256, (item.style?.fontSize ?? 16) * z));
    const width = Math.max(88, w * z),
      height = Math.max(32, h * z);
    input.style.left = left + (w * z - width) / 2 + 'px';
    input.style.top = top + (h * z - height) / 2 + 'px';
    input.style.width = width + 'px';
    input.style.height = height + 'px';
    input.style.fontSize = font + 'px';
    input.style.paddingTop = Math.max(2, (height - input.value.split('\n').length * font * 1.3) / 2 - 2) + 'px';
    input.style.transform = 'rotate(' + ('box' in item ? (item.rotation ?? 0) : 0) + 'deg)';
    input.style.color = item.style?.stroke ?? '#334155';
    input.style.textAlign = item.style?.align ?? 'center';
  };
  function finish(save: boolean) {
    if (ended) return true;
    if (save && composing) return false;
    ended = true;
    input.remove();
    complete(save ? input.value : undefined);
    return true;
  }
  input.onfocus = () => {
    blurred = false;
  };
  input.onblur = () => {
    blurred = true;
    if (!composing) finish(true);
  };
  input.oninput = position;
  input.addEventListener('compositionstart', () => {
    composing = true;
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    if (blurred)
      queueMicrotask(() => {
        if (blurred) finish(true);
      });
  });
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (composing || isImeComposing(e)) return;
    if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault();
      finish(e.key !== 'Escape');
      stage.focus({ preventScroll: true });
    }
  };
  stage.append(input);
  position();
  input.focus({ preventScroll: true });
  input.select();
  return { id: shape.id, position, finish };
}
