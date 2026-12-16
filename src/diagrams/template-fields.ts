import type { Page } from '../../spec/diagrams/scene.ts';
import { templateFields } from '../../spec/diagrams/templates.ts';
import { drawTemplate } from './template-previews.ts';

/** Edits affect the preview's own scene only, until the user chooses to use it. */
export function mountTemplateFields(root: HTMLElement, page: Page) {
  const canvas = root.querySelector('canvas')!;
  const toggle = root.querySelector<HTMLButtonElement>('[data-edit-fields]')!;
  const panel = root.querySelector<HTMLElement>('.template-fields')!;
  const list = panel.querySelector<HTMLElement>('[data-fields]')!;
  const fields = templateFields(page);
  const reset = panel.querySelector<HTMLButtonElement>('[data-restore-fields]')!;
  let index = drawTemplate(canvas, page);
  const inputs = fields.map(({ key, element, original }, i) => {
    const label = document.createElement('label');
    const caption = document.createElement('span');
    caption.textContent = i + 1 + '　' + original.replaceAll('\n', ' ');
    const input = document.createElement('textarea');
    input.className = 'form-control';
    input.name = key;
    input.rows = original.includes('\n') || original.length > 14 ? 2 : 1;
    input.value = original;
    input.onfocus = () => {
      index = drawTemplate(canvas, page, element);
    };
    input.oninput = () => {
      element.text = input.value;
      reset.disabled = fields.every((f) => f.original === f.element.text);
      index = drawTemplate(canvas, page, element);
    };
    label.append(caption, input);
    list.append(label);
    return input;
  });
  function setOpen(open: boolean, selected = 0) {
    toggle.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    if (!open) {
      index = drawTemplate(canvas, page);
      toggle.focus();
      return;
    }
    const input = inputs[selected];
    input.focus();
    input.select();
    input.scrollIntoView({ block: 'nearest' });
  }
  toggle.onclick = () => setOpen(!!panel.hidden);
  panel.querySelector<HTMLButtonElement>('[data-close-fields]')!.onclick = () => setOpen(false);
  reset.onclick = () => {
    fields.forEach(({ original, element }, i) => {
      element.text = inputs[i].value = original;
    });
    reset.disabled = true;
    index = drawTemplate(canvas, page);
  };
  // The bitmap is centered by object-fit: contain, also when zoomed or scrolled.
  function fieldAt(event: MouseEvent) {
    if (!index) return -1;
    const { width, height, left, top } = canvas.getBoundingClientRect();
    const ratio = Math.min(width / canvas.width, height / canvas.height);
    if (!ratio) return -1;
    const x = (event.clientX - left - width / 2) / ratio + canvas.width / 2;
    const y = (event.clientY - top - height / 2) / ratio + canvas.height / 2;
    const transform = canvas.getContext('2d')!.getTransform();
    const shape = index.hit([(x - transform.e) / transform.a, (y - transform.f) / transform.d], 2 / ratio / transform.a);
    return fields.findIndex((f) => f.element === shape);
  }
  canvas.onmousemove = (event) => {
    canvas.style.cursor = fieldAt(event) >= 0 ? 'text' : '';
  };
  canvas.onclick = (event) => {
    const pos = fieldAt(event);
    if (pos >= 0) setOpen(true, pos);
  };
}
