import { icon } from '../icons.ts';
import { diagramTemplates, type DiagramTemplate, type TemplateName } from './templates.ts';
import { paintTemplates } from './template-previews.ts';
import './template-library.css';

type LibraryOptions = {
  start?: TemplateName;
  useLabel: string;
  onUse: (key: TemplateName) => void;
  onBlank?: () => void;
};

export function templateCard([key, title]: DiagramTemplate) {
  return `<button class="diagram-template" type="button" data-template="${key}" aria-label="${title}をプレビュー">
    <canvas aria-hidden="true" width="480" height="288"></canvas>
    <span>${title}${icon('chevronRight', 14)}</span></button>`;
}

export function openTemplateLibrary(host: HTMLElement, options: LibraryOptions) {
  if (!host.isConnected || host.querySelector('dialog.template-library')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'template-library';
  dialog.setAttribute('aria-label', 'テンプレート一覧');
  dialog.setAttribute('closedby', 'any');
  const categories = ['すべて', ...new Set(diagramTemplates.map(([, , category]) => category))];
  dialog.innerHTML = `<button class="template-close" type="button" aria-label="閉じる">${icon('close', 19)}</button>
    <div class="template-browse">
      <aside><h2>テンプレート一覧</h2>
        <label class="diagram-search">${icon('search')}<input autofocus type="search" class="form-control" aria-label="テンプレートを検索" placeholder="テンプレートを検索"></label>
        <nav aria-label="テンプレートのカテゴリ">${categories.map((label, index) => `<button type="button" data-category="${index}" aria-pressed="${!index}">${label}</button>`).join('')}</nav>
        ${options.onBlank ? `<button type="button" class="btn" data-blank>${icon('plus')}白紙から作成</button>` : ''}
      </aside>
      <div class="template-results">
        <h2 aria-live="polite"></h2>
        <div class="template-grid">${diagramTemplates.map(templateCard).join('')}</div>
        <p hidden>一致するテンプレートがありません。別の言葉やカテゴリでお試しください。</p>
      </div>
    </div><div class="template-preview" hidden></div>`;
  const browse = dialog.querySelector<HTMLElement>('.template-browse')!;
  const preview = dialog.querySelector<HTMLElement>('.template-preview')!;
  const search = dialog.querySelector('input')!;
  const results = dialog.querySelector<HTMLElement>('.template-results')!;
  const cards = Array.from(results.querySelectorAll<HTMLButtonElement>('[data-template]'));
  const filters = Array.from(browse.querySelectorAll<HTMLButtonElement>('[data-category]'));
  let category = 0;
  let selected: HTMLButtonElement | undefined;
  function filter() {
    const term = search.value.trim().normalize('NFKC').toLowerCase();
    let count = 0;
    for (const [i, template] of diagramTemplates.entries()) {
      const matches =
        (!category || template[2] === categories[category]) && template.join(' ').normalize('NFKC').toLowerCase().includes(term);
      cards[i].hidden = !matches;
      if (matches) count++;
    }
    results.querySelector('p')!.hidden = !!count;
    results.querySelector('h2')!.textContent =
      (term ? '検索結果' : category ? categories[category] : 'すべてのテンプレート') + '（' + count + '）';
    results.scrollTop = 0;
  }
  function back() {
    preview.hidden = true;
    preview.replaceChildren();
    browse.hidden = false;
    selected?.focus({ preventScroll: true });
  }
  function show(template: DiagramTemplate, trigger: HTMLButtonElement) {
    const [key, title, group, description] = template;
    selected = trigger;
    browse.hidden = true;
    preview.hidden = false;
    preview.innerHTML = `<button class="diagram-back" type="button">${icon('chevronLeft')}一覧へ戻る</button>
      <div class="template-preview-heading"><div><small>${group}</small><h2>${title}</h2></div>
        <button class="btn btn-primary" type="button" data-use>${icon('plus')}${options.useLabel}</button></div>
      <div class="template-figure">
        <div data-template="${key}" tabindex="0"><canvas width="1920" height="960" aria-label="${title}の配置例"></canvas></div>
        <div class="template-zoom" role="group" aria-label="配置例のズーム">
          <button type="button" aria-label="縮小" data-out disabled>−</button>
          <button type="button" aria-label="全体表示に戻す" title="全体表示に戻す" data-reset-zoom>100%</button>
          <button type="button" aria-label="拡大" data-in>＋</button>
        </div>
      </div>
      <p>${description}　図形や文字はあとから編集できます。</p>`;
    paintTemplates(preview);
    const viewport = preview.querySelector<HTMLElement>('[data-template]')!;
    const zoomIn = preview.querySelector<HTMLButtonElement>('[data-in]')!;
    const zoomOut = preview.querySelector<HTMLButtonElement>('[data-out]')!;
    const reset = preview.querySelector<HTMLButtonElement>('[data-reset-zoom]')!;
    let scale = 1;
    function zoom(next: number) {
      const ratio = next / scale;
      const x = (viewport.scrollLeft + viewport.clientWidth / 2) * ratio;
      const y = (viewport.scrollTop + viewport.clientHeight / 2) * ratio;
      scale = next;
      viewport.style.setProperty('--template-size', scale * 100 + '%');
      viewport.scrollLeft = x - viewport.clientWidth / 2;
      viewport.scrollTop = y - viewport.clientHeight / 2;
      reset.textContent = scale * 100 + '%';
      zoomIn.disabled = scale >= 3;
      zoomOut.disabled = scale <= 1;
    }
    zoomIn.onclick = () => zoom(scale + 0.5);
    zoomOut.onclick = () => zoom(scale - 0.5);
    reset.onclick = () => zoom(1);
    preview.querySelector<HTMLButtonElement>('.diagram-back')!.onclick = back;
    const use = preview.querySelector<HTMLButtonElement>('[data-use]')!;
    use.onclick = () => {
      dialog.close();
      options.onUse(key);
    };
    use.focus();
  }
  search.oninput = (event) => {
    if (!event.isComposing) filter();
  };
  search.addEventListener('compositionend', filter);
  filters.forEach((button, i) => {
    button.onclick = () => {
      category = i;
      filters.forEach((item, j) => item.setAttribute('aria-pressed', String(i === j)));
      filter();
    };
  });
  cards.forEach((card, i) => {
    card.onclick = () => show(diagramTemplates[i], card);
  });
  dialog.querySelector<HTMLButtonElement>('.template-close')!.onclick = () => dialog.close();
  const blank = dialog.querySelector<HTMLButtonElement>('[data-blank]');
  if (blank)
    blank.onclick = () => {
      dialog.close();
      options.onBlank?.();
    };
  dialog.onclose = () => dialog.remove();
  dialog.addEventListener('cancel', (event) => {
    if (!preview.hidden && !options.start) {
      event.preventDefault();
      back();
    }
  });
  host.append(dialog);
  filter();
  paintTemplates(results);
  const index = diagramTemplates.findIndex(([key]) => key === options.start);
  if (index >= 0) show(diagramTemplates[index], cards[index]);
  dialog.showModal();
}
