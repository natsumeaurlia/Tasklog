import './css/command-palette.css';
import { api, esc, ICONS, navigate, safeColor, state, type ApiError } from './api.ts';
import { attachImeGuard, isImeComposing } from './ime.ts';

interface QuickIssueResult {
  id: number;
  issue_key: string;
  summary: string;
  snippet?: string;
  project_key: string;
  status_name: string | null;
  status_color: string | null;
}

interface QuickWikiResult {
  id: number;
  name: string;
  snippet: string;
  project_key: string;
  project_name: string;
  project_color: string;
}

interface QuickDocumentResult {
  id: number;
  title: string;
  snippet: string;
  project_key: string;
  project_name: string;
  project_color: string;
}

interface QuickProjectResult {
  id: number;
  project_key: string;
  name: string;
  description: string;
  icon_color: string;
}

interface QuickSearchResponse {
  issues: QuickIssueResult[];
  wikis: QuickWikiResult[];
  documents: QuickDocumentResult[];
  projects: QuickProjectResult[];
}

interface PaletteItem {
  href: string;
  iconHtml: string;
  keyText?: string;
  title: string;
  snippet?: string;
  projectKey?: string;
  statusName?: string | null;
  statusColor?: string | null;
}

interface PaletteGroup {
  label: string;
  items: PaletteItem[];
}

let activeDialog: HTMLDialogElement | null = null;
let detachImeGuard: (() => void) | null = null;

export function commandShortcutLabel(): string {
  const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
  return isMac ? '⌘K' : 'Ctrl+K';
}

export function isCommandPaletteOpen(): boolean {
  return activeDialog !== null && activeDialog.open;
}

export function closeCommandPalette(): void {
  const dlg = activeDialog;
  activeDialog = null;
  if (detachImeGuard) {
    detachImeGuard();
    detachImeGuard = null;
  }
  if (dlg) {
    if (dlg.open) dlg.close();
    dlg.remove();
  }
}

export function issueSearchHref(keyword: string): string {
  const link = state.user?.link;
  // A header search includes closed issues. The project list defaults to open ones when statusId is absent.
  if (link) return `/projects/${encodeURIComponent(link.project_key)}/issues?${new URLSearchParams({ keyword, statusId: '' })}`;
  return `/search?${new URLSearchParams({ keyword, sort: 'updated', order: 'desc', offset: '0' })}`;
}

async function quickSearch(q: string): Promise<QuickSearchResponse> {
  const link = state.user?.link;
  if (!link) return api(`/api/search/quick?q=${encodeURIComponent(q)}&limit=20`);

  // The project endpoint applies link visibility, including the restrictions on searching comments.
  const params = new URLSearchParams({ keyword: q, sort: 'updated', limit: '20' });
  const { issues } = await api(`/api/projects/${encodeURIComponent(link.project_key)}/issues?${params}`);
  return { issues, wikis: [], documents: [], projects: [] };
}

function buildDefaultGroups(): PaletteGroup[] {
  const link = state.user?.link;
  const base = link ? `/projects/${encodeURIComponent(link.project_key)}` : '';
  const groups: PaletteGroup[] = [];
  const actions: PaletteItem[] = [
    {
      href: link ? `${base}/issues` : '/search',
      iconHtml: `<span class="cmd-palette-item-icon">${ICONS.search}</span>`,
      title: '課題の詳細検索を開く',
      snippet: link ? 'このプロジェクトの課題を絞り込み' : 'プロジェクト横断でステータス・担当者・日付などの条件で絞り込み',
    },
  ];
  if (!link || state.currentProject?.chart_enabled) {
    actions.push({
      href: `${base}/gantt`,
      iconHtml: `<span class="cmd-palette-item-icon">${ICONS.gantt}</span>`,
      title: 'ガントチャートを開く',
    });
  }
  if (link) return [{ label: 'クイック移動', items: actions }];
  if (state.currentProject) {
    actions.unshift({
      href: `/projects/${encodeURIComponent(state.currentProject.project_key)}/add`,
      iconHtml: `<span class="cmd-palette-item-icon">${ICONS.plus}</span>`,
      title: `${state.currentProject.project_key} に課題を追加`,
      projectKey: state.currentProject.project_key,
    });
  }
  groups.push({ label: 'クイック移動', items: actions });

  if (state.projects.length > 0) {
    groups.push({
      label: 'プロジェクト',
      items: state.projects.slice(0, 6).map((p) => ({
        href: `/projects/${encodeURIComponent(p.project_key)}`,
        iconHtml: `<span class="cmd-palette-proj-dot" style="background:${safeColor(p.icon_color)}">${esc(String(p.project_key).slice(0, 2))}</span>`,
        keyText: p.project_key,
        title: p.name,
        snippet: p.description || '',
      })),
    });
  }
  return groups;
}

function buildResultGroups(query: string, data: QuickSearchResponse): PaletteGroup[] {
  const groups: PaletteGroup[] = [];

  if (data.issues.length > 0) {
    groups.push({
      label: '課題',
      items: data.issues.map((i) => ({
        href: `/view/${encodeURIComponent(i.issue_key)}`,
        iconHtml: `<span class="cmd-palette-item-icon">${ICONS.issues}</span>`,
        keyText: i.issue_key,
        title: i.summary,
        snippet: i.snippet,
        projectKey: i.project_key,
        statusName: i.status_name,
        statusColor: i.status_color,
      })),
    });
  }

  if (data.wikis.length > 0) {
    groups.push({
      label: 'Wiki',
      items: data.wikis.map((w) => ({
        href: `/projects/${encodeURIComponent(w.project_key)}/wiki?page=${encodeURIComponent(w.name)}`,
        iconHtml: `<span class="cmd-palette-item-icon">${ICONS.wiki}</span>`,
        title: w.name,
        snippet: w.snippet,
        projectKey: w.project_key,
      })),
    });
  }

  if (data.documents.length > 0) {
    groups.push({
      label: 'ドキュメント',
      items: data.documents.map((d) => ({
        href: `/projects/${encodeURIComponent(d.project_key)}/docs?doc=${d.id}`,
        iconHtml: `<span class="cmd-palette-item-icon">${ICONS.docs}</span>`,
        title: d.title,
        snippet: d.snippet,
        projectKey: d.project_key,
      })),
    });
  }

  if (data.projects.length > 0) {
    groups.push({
      label: 'プロジェクト',
      items: data.projects.map((p) => ({
        href: `/projects/${encodeURIComponent(p.project_key)}`,
        iconHtml: `<span class="cmd-palette-proj-dot" style="background:${safeColor(p.icon_color)}">${esc(p.project_key.slice(0, 2))}</span>`,
        keyText: p.project_key,
        title: p.name,
        snippet: p.description || '',
      })),
    });
  }

  groups.push({
    label: '詳細検索',
    items: [
      {
        href: issueSearchHref(query),
        iconHtml: `<span class="cmd-palette-item-icon">${ICONS.search}</span>`,
        title: `「${query}」で課題の詳細検索を開く`,
        snippet: groups.length ? undefined : '該当する項目が見つかりませんでした。条件を変えて検索できます。',
      },
    ],
  });

  return groups;
}

export function openCommandPalette(): void {
  if (!state.user) return;
  if (isCommandPaletteOpen()) {
    closeCommandPalette();
    return;
  }

  const link = state.user.link;
  const hint = link ? 'このプロジェクトの課題を検索' : '日本語・かな・全角半角対応';
  const dlg = document.createElement('dialog');
  dlg.className = 'cmd-palette-dialog';
  dlg.setAttribute('closedby', 'any');
  dlg.setAttribute('aria-label', 'クイック検索');
  dlg.innerHTML = `
    <div class="cmd-palette-head">
      <span class="cmd-palette-head-icon">${ICONS.search}</span>
      <input
        type="text"
        class="cmd-palette-input"
        id="cmd-palette-input"
        role="combobox"
        aria-expanded="true"
        aria-controls="cmd-palette-listbox"
        aria-autocomplete="list"
        placeholder="${link ? 'このプロジェクトの課題を検索...' : '課題・Wiki・ドキュメント・プロジェクトを検索...'}"
        autocomplete="off"
        spellcheck="false"
      />
      <button type="button" class="cmd-palette-clear" id="cmd-palette-clear" hidden aria-label="検索語をクリア">${ICONS.close}</button>
      <kbd class="cmd-palette-kbd">Esc</kbd>
    </div>
    <div class="cmd-palette-body" id="cmd-palette-listbox" role="listbox"></div>
    <div class="cmd-palette-foot">
      <div class="cmd-palette-hints">
        <span class="cmd-palette-hint"><kbd class="cmd-palette-kbd">↑↓</kbd> 選択</span>
        <span class="cmd-palette-hint"><kbd class="cmd-palette-kbd">Enter</kbd> 開く</span>
        <span class="cmd-palette-hint"><kbd class="cmd-palette-kbd">Esc</kbd> 閉じる</span>
      </div>
      <span id="cmd-palette-count"></span>
    </div>
  `;

  document.body.appendChild(dlg);
  activeDialog = dlg;
  detachImeGuard = attachImeGuard(dlg);

  const input = dlg.querySelector<HTMLInputElement>('#cmd-palette-input')!;
  const clearBtn = dlg.querySelector<HTMLButtonElement>('#cmd-palette-clear')!;
  const listEl = dlg.querySelector<HTMLElement>('#cmd-palette-listbox')!;
  const countEl = dlg.querySelector<HTMLElement>('#cmd-palette-count')!;

  let flatItems: PaletteItem[] = [];
  let activeIndex = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let reqSeq = 0;

  const setActive = (nextIndex: number) => {
    const buttons = listEl.querySelectorAll<HTMLButtonElement>('.cmd-palette-item');
    if (buttons.length === 0) {
      activeIndex = -1;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    activeIndex = ((nextIndex % buttons.length) + buttons.length) % buttons.length;
    buttons.forEach((btn, idx) => {
      const isCurrent = idx === activeIndex;
      btn.classList.toggle('active', isCurrent);
      btn.setAttribute('aria-selected', String(isCurrent));
      if (isCurrent) {
        input.setAttribute('aria-activedescendant', btn.id);
        btn.scrollIntoView({ block: 'nearest' });
      }
    });
  };

  const openItem = (index: number) => {
    if (index < 0 || index >= flatItems.length) return;
    const item = flatItems[index];
    closeCommandPalette();
    navigate(item.href);
  };

  const renderGroups = (groups: PaletteGroup[], summaryText: string) => {
    flatItems = [];
    let itemIdx = 0;
    const html = groups
      .map((group) => {
        const rowsHtml = group.items
          .map((item) => {
            const idx = itemIdx++;
            flatItems.push(item);
            return `
              <button type="button" class="cmd-palette-item" role="option" id="cmd-opt-${idx}" data-idx="${idx}" aria-selected="false">
                ${item.iconHtml}
                <div class="cmd-palette-item-main">
                  <div class="cmd-palette-item-top">
                    ${item.keyText ? `<span class="cmd-palette-key">${esc(item.keyText)}</span>` : ''}
                    <span class="cmd-palette-title">${esc(item.title)}</span>
                  </div>
                  ${item.snippet ? `<div class="cmd-palette-snippet">${esc(item.snippet)}</div>` : ''}
                </div>
                <div class="cmd-palette-item-meta">
                  ${
                    item.statusName
                      ? `<span class="cmd-palette-status-pill" style="background:${safeColor(item.statusColor, '#888')}">${esc(item.statusName)}</span>`
                      : ''
                  }
                  ${item.projectKey ? `<span class="cmd-palette-proj-tag">${esc(item.projectKey)}</span>` : ''}
                </div>
              </button>
            `;
          })
          .join('');
        return `
          <section class="cmd-palette-group" aria-label="${esc(group.label)}">
            <div class="cmd-palette-group-title">${esc(group.label)}</div>
            ${rowsHtml}
          </section>
        `;
      })
      .join('');

    listEl.innerHTML = html;
    countEl.textContent = summaryText;
    setActive(0);

    listEl.querySelectorAll<HTMLButtonElement>('.cmd-palette-item').forEach((btn) => {
      btn.onclick = () => openItem(Number(btn.dataset.idx));
      btn.onmouseenter = () => {
        const idx = Number(btn.dataset.idx);
        if (idx !== activeIndex) setActive(idx);
      };
    });
  };

  const runSearch = async (q: string, mySeq: number) => {
    if (activeDialog !== dlg) return;
    try {
      const data = await quickSearch(q);
      if (mySeq !== reqSeq || activeDialog !== dlg) return;

      const total = data.issues.length + data.wikis.length + data.documents.length + data.projects.length;
      renderGroups(buildResultGroups(q, data), total ? `${total}件ヒット` : '0件');
    } catch (err) {
      if (mySeq !== reqSeq || activeDialog !== dlg) return;
      const msg = (err as ApiError).message || '検索に失敗しました';
      listEl.innerHTML = `<div class="cmd-palette-status is-error">${esc(msg)}</div>`;
      countEl.textContent = 'エラー';
    }
  };

  const updateSearch = () => {
    clearTimeout(debounceTimer);
    const mySeq = ++reqSeq;
    const q = input.value.trim();
    clearBtn.hidden = !q;
    if (!q) {
      renderGroups(buildDefaultGroups(), hint);
      return;
    }
    // Invalidate the old selection immediately, including during the debounce delay.
    listEl.innerHTML = '<div class="cmd-palette-status">検索中...</div>';
    countEl.textContent = '';
    input.removeAttribute('aria-activedescendant');
    flatItems = [];
    activeIndex = -1;
    debounceTimer = setTimeout(() => void runSearch(q, mySeq), 150);
  };

  input.oninput = updateSearch;
  clearBtn.onclick = () => {
    input.value = '';
    input.focus();
    updateSearch();
  };

  input.onkeydown = (e: KeyboardEvent) => {
    if (isImeComposing(e)) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(activeIndex + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(activeIndex - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (activeIndex >= 0) openItem(activeIndex);
      else if (input.value.trim()) {
        closeCommandPalette();
        navigate(issueSearchHref(input.value.trim()));
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeCommandPalette();
    }
  };

  dlg.addEventListener('close', () => {
    clearTimeout(debounceTimer);
    if (activeDialog === dlg) {
      activeDialog = null;
      if (detachImeGuard) {
        detachImeGuard();
        detachImeGuard = null;
      }
      dlg.remove();
    }
  });

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e: PointerEvent) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dlg.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e);
    });
    dlg.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e)) closeCommandPalette();
    });
  }

  dlg.showModal();
  updateSearch();
  input.focus();
}
