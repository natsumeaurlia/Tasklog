import { attachImeGuard, isImeComposing } from '../ime.ts';
import { icon } from '../icons.ts';
import {
  diagramTemplates,
  diagramFromTemplate,
  templateCategories,
  premiumTemplates,
  searchTemplates,
  type DiagramTemplate,
  type TemplateName,
} from '../../spec/diagrams/templates.ts';
import type { Scene } from '../../spec/diagrams/scene.ts';
import { mountTemplateFields } from './template-fields.ts';
import { paintTemplates } from './template-previews.ts';
import './template-library.css';

type LibraryOptions = {
  signal: AbortSignal;
  start?: TemplateName;
  useLabel: string;
  onUse: (scene: Scene, title?: string, projectId?: number) => void;
  premiumOnly?: boolean;
  destinations?: HTMLSelectElement | null;
  destination?: string;
  onBlank?: () => void;
};

const recent: TemplateName[] = [];

export function templateCard([key, title]: DiagramTemplate) {
  return `<button class="diagram-template" type="button" data-template="${key}" aria-label="${title}をプレビュー">
    <canvas aria-hidden="true" width="480" height="288"></canvas>
    ${premiumTemplates.has(key) ? '<small class="template-badge">' + icon('sparkle', 12) + 'プレミアム</small>' : ''}
    <span>${title}${icon('chevronRight', 14)}</span></button>`;
}

export function openTemplateLibrary(host: HTMLElement, options: LibraryOptions) {
  if (options.signal.aborted || !host.isConnected || host.querySelector('dialog.template-library')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'template-library';
  dialog.setAttribute('aria-label', 'テンプレート一覧');
  dialog.setAttribute('closedby', 'any');
  const categories = ['すべて', 'プレミアム', '最近使った', ...templateCategories];
  dialog.innerHTML = `<button class="template-close" type="button" aria-label="閉じる">${icon('close', 19)}</button>
    <div class="template-browse">
      <aside><h2>テンプレート一覧</h2>
        <label class="diagram-search">${icon('search')}<input autofocus type="search" class="form-control" aria-label="テンプレートを検索" placeholder="テンプレートを検索"></label>
        <nav aria-label="テンプレートのカテゴリ">${categories.map((label, index) => `<button type="button" data-category="${index}" aria-pressed="${!index}">${index === 1 ? icon('sparkle', 15) : index === 2 ? icon('clock', 15) : ''}${label}</button>`).join('')}</nav>
        ${options.onBlank ? `<button type="button" class="btn" data-blank>${icon('plus')}白紙から作成</button>` : ''}
      </aside>
      <div class="template-results">
        <h2 aria-live="polite"></h2>
        <small data-premium-note hidden>すべて追加料金なしで使えます。</small>
        <div class="template-grid">${diagramTemplates.map(templateCard).join('')}</div>
        <p hidden></p><button type="button" class="btn" data-clear hidden>絞り込みを解除</button>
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
  const clear = results.querySelector<HTMLButtonElement>('[data-clear]')!;
  const empty = results.querySelector('p')!;
  const heading = results.querySelector('h2')!;
  const grid = results.querySelector<HTMLElement>('.template-grid')!;
  function filter() {
    const term = search.value.trim();
    const matches = searchTemplates(term, category > 2 ? categories[category] : '', category === 1);
    const visible = new Set(matches.filter(([id]) => category !== 2 || recent.includes(id)));
    for (const [i, template] of diagramTemplates.entries()) cards[i].hidden = !visible.has(template);
    const count = visible.size;
    empty.hidden = clear.hidden = !!count;
    if (!count)
      empty.textContent =
        category === 2 && !recent.length
          ? 'このタブで使ったテンプレートがここに表示されます。'
          : '一致するテンプレートがありません。別の言葉やカテゴリでお試しください。';
    const title = category ? categories[category] : term ? '検索結果' : 'すべてのテンプレート';
    heading.textContent = title + '（' + count + '）';
    results.querySelector<HTMLElement>('[data-premium-note]')!.hidden = category !== 1;
    results.scrollTop = 0;
  }
  function setFilter(index: number) {
    if (category === 2 || index === 2) {
      const order = index === 2 ? recent.map((key) => cards[diagramTemplates.findIndex((t) => t[0] === key)]) : cards;
      grid.append(...order);
    }
    category = index;
    filters.forEach((item, j) => item.setAttribute('aria-pressed', String(j === index)));
    filter();
  }
  clear.onclick = () => {
    search.value = '';
    setFilter(0);
    search.focus();
  };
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
      <div class="template-preview-heading"><div><small>${group}${premiumTemplates.has(key) ? '　·　プレミアム' : ''}</small><h2>${title}</h2></div>
        <div class="template-preview-actions"><button type="button" class="btn" data-edit-fields aria-expanded="false">${icon('edit')}見本の文字を編集</button>
        <button class="btn btn-primary" type="button" data-use>${icon('plus')}${options.useLabel}</button></div></div>
      ${options.destination ? '<div class="template-creation"><label>図の名前<input type="text" class="form-control" name="template-title" maxlength="200" autocomplete="off"></label><small data-destination></small></div>' : ''}
      <div class="template-stage"><div class="template-figure">
        <div data-template="${key}" tabindex="0"><canvas width="1920" height="960" aria-label="${title}の配置例"></canvas></div>
        <div class="template-zoom" role="group" aria-label="配置例のズーム">
          <button type="button" aria-label="縮小" data-out disabled>−</button>
          <button type="button" aria-label="全体表示に戻す" title="全体表示に戻す" data-reset-zoom>100%</button>
          <button type="button" aria-label="拡大" data-in>＋</button>
        </div>
      </div><section class="template-fields" aria-label="見本の文字を編集" hidden>
        <header><strong>見本の文字</strong><button type="button" class="btn" data-restore-fields disabled>元に戻す</button>
        <button type="button" aria-label="文字の編集を閉じる" class="icon-btn" data-close-fields>${icon('close', 16)}</button></header>
        <div data-fields></div>
      </section></div>
      <p>${description}　図の中の文字を選ぶと、作成前に書き換えられます。</p>`;
    const scene = diagramFromTemplate(key);
    mountTemplateFields(preview, scene.pages[0]);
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
    let destination: HTMLSelectElement | undefined;
    const input = preview.querySelector<HTMLInputElement>('[name=template-title]');
    if (input) {
      input.value = title;
      input.onfocus = () => input.select();
      input.onkeydown = (event) => {
        if (event.key === 'Enter' && !event.defaultPrevented && !isImeComposing(event)) use.click();
      };
      const output = preview.querySelector<HTMLElement>('[data-destination]')!;
      if (options.destinations) {
        destination = options.destinations.cloneNode(true) as HTMLSelectElement;
        destination.name = 'template-destination';
        destination.value = options.destinations.value;
        const label = document.createElement('label');
        label.append('保存先', destination);
        output.replaceWith(label);
      } else output.textContent = '保存先　' + options.destination;
    }
    use.onclick = () => {
      const previous = recent.indexOf(key);
      if (previous !== -1) recent.splice(previous, 1);
      recent.unshift(key);
      recent.length = Math.min(recent.length, 12);
      dialog.close();
      options.onUse(scene, input?.value.trim() || undefined, destination?.value ? Number(destination.value) : undefined);
    };
    use.focus();
  }
  search.oninput = (event) => {
    if (!event.isComposing) filter();
  };
  search.addEventListener('compositionend', filter);
  filters.forEach((button, i) => {
    button.onclick = () => setFilter(i);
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
  const releaseIme = attachImeGuard(dialog);
  const stopPaint = paintTemplates(results, true);
  const cleanup = () => {
    options.signal.removeEventListener('abort', cleanup);
    dialog.onclose = null;
    releaseIme();
    stopPaint?.();
    dialog.remove();
  };
  dialog.onclose = cleanup;
  options.signal.addEventListener('abort', cleanup, { once: true });
  dialog.addEventListener('cancel', (event) => {
    if (!preview.hidden && !options.start) {
      event.preventDefault();
      back();
    }
  });
  host.append(dialog);
  setFilter(options.premiumOnly ? 1 : 0);

  const index = diagramTemplates.findIndex(([key]) => key === options.start);
  if (index >= 0) show(diagramTemplates[index], cards[index]);
  dialog.showModal();
}
