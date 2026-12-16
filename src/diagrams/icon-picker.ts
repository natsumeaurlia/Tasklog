import { esc } from '../api.ts';
import { openDiagramPanel } from './dialog.ts';
import { iconCatalog, iconPacks, iconFamily, loadIconFont, type DiagramIcon } from './icon-fonts.ts';
import { iconGroups, iconPresets, normalizeIconSearch, iconSearchMatcher } from './icon-presets.ts';
import './icon-picker.css';

const presets = new Map(iconPresets.map(([key, name, aliases, group, color]) => [key, { name, aliases, group, color }]));
const batch = 80;

function indexIcons(icons: Map<string, DiagramIcon>) {
  return [...icons.values()].map((icon) => {
    const preset = presets.get(icon.key);
    const search = [icon.key, icon.name, icon.alias, preset?.name, preset?.aliases, preset?.group].join(' ');
    return { icon, preset, search: normalizeIconSearch(search) };
  });
}
let searchIndex: ReturnType<typeof indexIcons> | undefined;

export function openIconPicker(signal: AbortSignal, editing: boolean, use: (icon: string, name: string, color?: string) => void) {
  openDiagramPanel(editing ? '図形のアイコンを選択' : 'アイコンを追加', signal, async (panel, close, dialog) => {
    dialog.classList.add('diagram-icon-picker');
    const icons = await iconCatalog();
    if (!dialog.open || signal.aborted) return;
    const entries = (searchIndex ??= indexIcons(icons));
    const featured = iconPresets.flatMap(([key]) => {
      const item = icons.get(key);
      return item ? [item] : [];
    });

    panel.innerHTML = `<div class="icon-search">
      <input type="search" class="form-control" aria-label="アイコンを検索" placeholder="ECS、Docker、データベースなど" autocomplete="off" />
      <select class="form-control" aria-label="アイコンセット">
        <option value="">すべてのセット</option>
        ${Object.entries(iconPacks)
          .map(([key, name]) => `<option value="${key}">${name}</option>`)
          .join('')}
      </select>
    </div>
    <div class="icon-filters" role="group" aria-label="カテゴリ">
      ${['おすすめ', ...iconGroups, 'すべて'].map((name) => `<button type="button" data-group="${name}">${name}</button>`).join('')}
    </div>
    <div class="icon-options">
      <span role="status" aria-live="polite"></span>
      ${editing ? '<span>図形の文字と色は維持されます</span>' : '<label><input type="checkbox" checked> 名前も入れる</label>'}
    </div>
    <div class="icon-results" tabindex="0" aria-label="検索結果"><div class="icon-tiles"></div>
      <button type="button" class="icon-more">さらに表示</button>
    </div>
    <footer><span>構成図にはOSSの汎用記号を使います。</span>
      <a href="/THIRD_PARTY_NOTICES.txt" target="_blank" rel="noopener noreferrer">出典とライセンス</a>
    </footer>`;
    const input = panel.querySelector<HTMLInputElement>('[type=search]')!;
    const pack = panel.querySelector('select')!;
    const caption = panel.querySelector<HTMLInputElement>('[type=checkbox]');
    const groups = panel.querySelectorAll<HTMLButtonElement>('[data-group]');
    const list = panel.querySelector<HTMLElement>('.icon-results')!;
    const tiles = panel.querySelector<HTMLElement>('.icon-tiles')!;
    const info = panel.querySelector<HTMLElement>('[role=status]')!;
    const more = panel.querySelector<HTMLButtonElement>('.icon-more')!;
    let group = 'おすすめ';
    let results: DiagramIcon[] = [];
    let offset = 0;
    let generation = 0;

    function append() {
      const items = results.slice(offset, offset + batch);
      const previous = offset;
      offset += items.length;
      more.hidden = offset === results.length;
      const fragment = document.createDocumentFragment();
      for (const item of items) {
        const preset = presets.get(item.key);
        const title = preset?.name ?? item.name;
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'icon-tile';
        tile.title = title + ' · ' + iconPacks[item.pack] + ' (' + item.key + ')';
        tile.setAttribute('aria-label', title + ' ・ ' + iconPacks[item.pack]);
        const glyph = document.createElement('span');
        glyph.setAttribute('aria-hidden', 'true');
        glyph.style.fontFamily = iconFamily(item.pack);
        glyph.style.color = preset?.color ?? '';
        glyph.textContent = item.glyph;
        const name = document.createElement('span');
        name.textContent = title;
        tile.append(glyph, name);
        tile.onclick = async () => {
          const current = generation;
          tile.disabled = true;
          try {
            await loadIconFont(item.pack);
            if (signal.aborted || !dialog.open || current !== generation) return;
          } catch (cause) {
            if (current === generation)
              info.textContent = cause instanceof Error ? cause.message : 'アイコンの読み込みに失敗しました。もう一度選択してください。';
            return;
          } finally {
            tile.disabled = false;
          }
          close();
          use(item.key, caption?.checked ? title : '', preset?.color);
        };
        fragment.append(tile);
      }
      tiles.append(fragment);
      if (previous) (tiles.children[previous] as HTMLElement).focus();
    }

    function filter() {
      generation++;
      const match = iconSearchMatcher(input.value);
      const all = group === 'すべて';
      results =
        group === 'おすすめ'
          ? featured
          : entries
              .filter(
                ({ icon, preset, search }) => (!pack.value || icon.pack === pack.value) && (all || preset?.group === group) && match(search)
              )
              .map(({ icon }) => icon);
      for (const button of groups) button.setAttribute('aria-pressed', String(group === button.dataset.group));
      info.textContent = results.length.toLocaleString('ja-JP') + '件 ／ 全' + icons.size.toLocaleString('ja-JP') + '件';
      tiles.replaceChildren();
      if (!results.length)
        tiles.innerHTML = `<p>「${esc(input.value)}」に一致するアイコンがありません。<br>別の検索語やセットをお試しください。</p>`;
      offset = 0;
      list.scrollTop = 0;
      append();
    }
    input.oninput = pack.onchange = () => {
      group = input.value.trim() || pack.value ? 'すべて' : 'おすすめ';
      filter();
    };
    for (const button of groups)
      button.onclick = () => {
        group = button.dataset.group!;
        input.value = pack.value = '';
        filter();
      };
    more.onclick = append;
    filter();
    input.focus();
  });
}
