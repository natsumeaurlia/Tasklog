import { angle } from '../../spec/diagrams/geometry.ts';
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
  complete: (value: string | undefined, original: string) => void
): InlineEdit | undefined {
  if (shape.kind === 'image' || shape.kind === 'pen' || shape.kind === 'group') return;
  const input = document.createElement('textarea');
  input.className = 'tld-edit';
  input.setAttribute('aria-label', '図形の文字を編集');
  input.value = shape.text ?? '';
  let original = input.value;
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
    // A remote edit arrives through position(). If the local control is still
    // untouched, mirror it; never replace text the user has started editing.
    if (!composing && input.value === original && 'text' in item) {
      original = item.text ?? '';
      if (input.value !== original) input.value = original;
    }
    let centerX = x + w / 2,
      centerY = y + h / 2;
    if ('box' in item && item.rotation) {
      const [cos, sin] = angle(item.rotation);
      const cx = item.box[0] + item.box[2] / 2,
        cy = item.box[1] + item.box[3] / 2;
      const dx = centerX - cx,
        dy = centerY - cy;
      centerX = cx + dx * cos - dy * sin;
      centerY = cy + dx * sin + dy * cos;
    }
    const [left, top] = canvas.toScreen([centerX, centerY]);
    const z = canvas.view.zoom;
    const font = Math.max(12, Math.min(256, (item.style?.fontSize ?? 16) * z));
    const width = Math.max(88, w * z),
      height = Math.max(32, h * z);
    input.style.left = left - width / 2 + 'px';
    input.style.top = top - height / 2 + 'px';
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
    complete(save && input.value !== original ? input.value : undefined, original);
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
