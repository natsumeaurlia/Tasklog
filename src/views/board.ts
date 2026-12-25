import '../css/board.css';
import {
  api,
  copyText,
  esc,
  ICONS,
  isShareLink,
  navigate,
  refreshView,
  safeColor,
  state,
  toast,
  type ApiData,
  type ApiError,
} from '../api.ts';
import { attachImeGuard, isImeComposing } from '../ime.ts';
import { bindKeyPreview, boardCardHtml, editBoardCard, type CardChanges } from './board-card.ts';
import { bindBoardDrag } from './board-drag.ts';
import { bindBoardFilters, boardPreferences } from './board-filters.ts';

const PAGE_SIZE = 500;

interface Card {
  issue: ApiData;
  element: HTMLElement;
}

export async function renderBoard(container: HTMLElement, projectKey: string) {
  const meta = state.projectMeta;
  const statuses: ApiData[] = meta.statuses.filter((s: ApiData) => !s.hidden_on_board);
  if (!statuses.length) {
    container.innerHTML =
      '<h2 class="bl-section-h2">ボード</h2><div class="card empty-state">ボードに表示する状態がありません（プロジェクト設定 → 状態から変更できます）</div>';
    return;
  }
  const hidden = new Set(meta.statuses.filter((s: ApiData) => s.hidden_on_board).map((s: ApiData) => Number(s.id)));
  const colors = new Map<number, string>(meta.categories.map((c: ApiData) => [Number(c.id), c.color]));
  const path = `/api/projects/${encodeURIComponent(projectKey)}/issues`;
  const prefs = boardPreferences(projectKey);
  const collapsed = new Set(prefs.read('collapsed'));
  const cards = new Map<string, Card>();
  const pending = new Set<string>();
  let revision = 0;

  container.innerHTML = `
    <section class="board-view" aria-label="課題ボード">
      <div class="board-controls"></div>
      <div class="board-columns" aria-busy="true"></div>
      <div class="board-preview" popover="manual"></div>
    </section>`;
  const lanes = container.querySelector<HTMLElement>('.board-columns')!;
  const preview = container.querySelector<HTMLElement>('.board-preview')!;
  const filters = bindBoardFilters(container.querySelector('.board-controls')!, prefs, () => display(true));

  function createColumn(status: ApiData) {
    const id = Number(status.id);
    const column = document.createElement('section');
    column.className = 'board-col';
    column.dataset.statusId = String(id);
    column.setAttribute('aria-label', status.name);
    column.style.setProperty('--status', safeColor(status.color, '#3E63DD'));
    column.innerHTML = `
      <div class="board-col-header">
        <button type="button" class="board-toggle" data-collapse aria-controls="board-body-${id}">
          <span class="status-dot"></span>
          <span class="board-col-name">${esc(status.name)}</span>
          <span class="board-count-pill">0</span>
          ${ICONS.chevronLeft}
        </button>
        <button type="button" class="icon-btn board-add" data-needs="member" data-quick-add-st="${id}" title="課題を追加" aria-label="${esc(status.name)}に課題を追加">${ICONS.plus}</button>
      </div>
      <div id="board-body-${id}" class="board-body">
        <div class="board-quick"></div>
        <div class="board-col-body" data-drop-status="${id}">
          <div class="board-list"></div>
          <div class="board-empty">読み込み中…</div>
        </div>
      </div>`;
    const toggle = column.querySelector<HTMLButtonElement>('[data-collapse]')!;
    const body = column.querySelector<HTMLElement>('.board-body')!;
    const zone = column.querySelector<HTMLElement>('[data-drop-status]')!;
    const add = column.querySelector<HTMLButtonElement>('[data-quick-add-st]')!;
    function updateCollapsed() {
      const closed = collapsed.has(String(id));
      body.hidden = closed;
      column.classList.toggle('is-collapsed', closed);
      toggle.setAttribute('aria-expanded', String(!closed));
      toggle.title = `${status.name}を${closed ? '展開' : '折りたたむ'}`;
      toggle.setAttribute('aria-label', toggle.title);
    }
    updateCollapsed();
    toggle.onclick = () => {
      if (body.hidden) collapsed.delete(String(id));
      else collapsed.add(String(id));
      prefs.write('collapsed', [...collapsed]);
      updateCollapsed();
    };
    add.onclick = () => {
      if (isShareLink()) return;
      if (body.hidden) toggle.click();
      if (meta.customFields?.some((field: ApiData) => field.required)) {
        navigate(`/projects/${encodeURIComponent(projectKey)}/add?statusId=${id}`);
        return;
      }
      quickAdd(column.querySelector('.board-quick')!, add, id);
    };
    lanes.append(column);
    return {
      id,
      status,
      zone,
      items: [] as Card[],
      list: zone.querySelector<HTMLElement>('.board-list')!,
      count: column.querySelector<HTMLElement>('.board-count-pill')!,
      empty: zone.querySelector<HTMLElement>('.board-empty')!,
    };
  }
  const columns = statuses.map(createColumn);
  const byStatus = new Map(columns.map((column) => [column.id, column]));
  const columnFor = (issue: ApiData) => byStatus.get(Number(issue.status_id)) ?? columns[0];

  function display(resetScroll = false) {
    if (typeof preview.hidePopover === 'function') preview.hidePopover();
    let total = 0;
    for (const col of columns) {
      const visible = col.items.filter(({ issue }) => filters.matches(issue));
      if (!filters.manual()) visible.sort((a, b) => filters.compare(a.issue, b.issue));
      total += visible.length;
      const top = resetScroll ? 0 : col.zone.scrollTop;
      col.count.textContent = String(visible.length);
      col.list.replaceChildren(...visible.map(({ element }) => element));
      col.empty.hidden = visible.length > 0;
      col.empty.textContent = col.items.length
        ? '条件に一致する課題がありません'
        : isShareLink()
          ? '課題はありません'
          : 'ここに課題をドラッグ＆ドロップ';
      col.zone.scrollTop = top;
    }
    filters.count(total, cards.size);
  }

  function createCard(issue: ApiData, status: ApiData) {
    const template = document.createElement('template');
    template.innerHTML = boardCardHtml(issue, status, colors);
    const element = template.content.firstElementChild as HTMLElement;
    const key: string = issue.issue_key;
    bindKeyPreview(element.querySelector('.board-key')!, issue, preview);
    element.onclick = (e) => {
      const target = (e.target as Element).closest('a, button');
      if (!target) {
        navigate(`/view/${encodeURIComponent(key)}`);
      } else if (target.hasAttribute('data-copy-key')) {
        void copyText(
          e.shiftKey ? key : `${key} ${issue.summary}`,
          e.shiftKey ? '課題キーをコピーしました' : '課題キーと件名をコピーしました'
        );
      } else if (target.hasAttribute('data-edit') && !isShareLink() && !pending.has(key)) {
        editBoardCard(issue, statuses, target.getAttribute('data-edit')!, (changes) => save(issue, changes));
      }
    };
    if (pending.has(key)) element.setAttribute('aria-busy', 'true');
    return { issue, element };
  }

  async function load() {
    const current = ++revision;
    const issues: ApiData[] = [];
    lanes.setAttribute('aria-busy', 'true');
    try {
      for (let total = Infinity; issues.length < total; ) {
        const page = await api(`${path}?limit=${PAGE_SIZE}&offset=${issues.length}`);
        if (revision !== current || !container.contains(lanes)) return;
        issues.push(...page.issues);
        if (!page.issues.length) break;
        total = page.total;
      }
      cards.clear();
      for (const col of columns) col.items = [];
      for (const issue of issues) {
        if (hidden.has(Number(issue.status_id)) || cards.has(issue.issue_key)) continue;
        const col = columnFor(issue);
        const card = createCard(issue, col.status);
        cards.set(issue.issue_key, card);
        col.items.push(card);
      }
      for (const col of columns) {
        const rank = new Map(prefs.read('order:' + col.id).map((key, index) => [key, index]));
        // Leave new issues at the top, in the server's descending key order.
        if (rank.size) col.items.sort((a, b) => (rank.get(a.issue.issue_key) ?? -1) - (rank.get(b.issue.issue_key) ?? -1));
      }
      display();
    } finally {
      if (current === revision) lanes.setAttribute('aria-busy', 'false');
    }
  }

  function quickAdd(host: HTMLElement, button: HTMLButtonElement, status: number) {
    const existing = host.querySelector('input');
    if (existing) {
      existing.focus();
      return;
    }
    host.innerHTML = `<form>
      <input class="form-control" name="summary" required aria-label="課題の件名" placeholder="課題の件名を入力">
      <div role="alert"></div>
      <div class="board-quick-actions">
        <button type="button" class="btn btn-xs">キャンセル</button>
        <button type="submit" class="btn btn-primary btn-xs">追加</button>
      </div>
    </form>`;
    const form = host.querySelector('form')!;
    const input = form.querySelector('input')!;
    const error = form.querySelector<HTMLElement>('[role=alert]')!;
    const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
    const cancel = form.querySelector<HTMLButtonElement>('[type=button]')!;
    attachImeGuard(form);
    input.focus();
    const close = () => {
      form.remove();
      button.focus();
    };
    input.onkeydown = (e) => {
      if (e.key === 'Escape' && !isImeComposing(e) && !submit.disabled) close();
    };
    cancel.onclick = close;
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (submit.disabled || isShareLink()) return;
      const summary = input.value.trim();
      if (!summary) {
        error.textContent = '件名を入力してください';
        return;
      }
      input.readOnly = submit.disabled = cancel.disabled = true;
      const type = filters.type.value;
      let created: ApiData;
      try {
        const body = { summary, status_id: status, ...(type ? { issue_type_id: Number(type) } : {}) };
        created = (await api(path, { method: 'POST', body })).issue;
      } catch (err) {
        error.textContent = (err as ApiError).message;
        input.readOnly = submit.disabled = cancel.disabled = false;
        input.focus();
        return;
      }
      close();
      if (!created?.issue_key || cards.has(created.issue_key) || lanes.getAttribute('aria-busy') === 'true') {
        toast('課題を追加しました');
        await refreshView(load);
        return;
      }
      const col = columnFor(created);
      const issueType = meta.issueTypes.find((item: ApiData) => Number(item.id) === Number(created.issue_type_id));
      const card = createCard({ issue_type_name: issueType?.name, issue_type_color: issueType?.color, ...created }, col.status);
      cards.set(created.issue_key, card);
      col.items.unshift(card);
      display();
      if (filters.matches(card.issue)) {
        if (card.element.offsetHeight) card.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        toast(`${created.issue_key} を追加しました`);
      } else {
        toast(`${created.issue_key} を追加しました。現在の絞り込み条件では表示されません`);
      }
    };
  }

  // Apply the new position to the full column so filtered-out cards retain their relative order.
  function place(card: Card, statusId: number, before?: string | null) {
    const from = columnFor(card.issue);
    const to = byStatus.get(statusId)!;
    const index = from.items.indexOf(card);
    if (index < 0) return;
    from.items.splice(index, 1);
    const position = before === undefined ? 0 : to.items.findIndex((item) => item.issue.issue_key === before);
    to.items.splice(position < 0 ? to.items.length : position, 0, card);
    for (const col of new Set([from, to]))
      prefs.write(
        'order:' + col.id,
        col.items.map((item) => item.issue.issue_key)
      );
  }

  async function save(issue: ApiData, changes: CardChanges, before?: string | null) {
    const key: string = issue.issue_key;
    if (isShareLink() || pending.has(key)) return;
    pending.add(key);
    cards.get(key)?.element.setAttribute('aria-busy', 'true');
    try {
      const result = await api(`/api/issues/${encodeURIComponent(key)}`, {
        method: 'PATCH',
        body: { ...changes, expected_updated_at: issue.updated_at },
      });
      const card = cards.get(key);
      // PATCH returns the hydrated issue. Keep the joined labels and counters from the list.
      if (card && result.issue) {
        const next = { ...card.issue, ...result.issue };
        if (result.commentId) next.comment_count = Number(card.issue.comment_count || 0) + 1;
        const from = columnFor(card.issue);
        const to = columnFor(next);
        if (from !== to) place(card, to.id, before);
        Object.assign(card, createCard(next, to.status));
        display();
      }
      toast(`${key} を更新しました`);
      // A child's move can also affect a parent counter. Supersede any older, in-flight list request.
      if (!result.issue || (changes.status_id && issue.parent_issue_id) || lanes.getAttribute('aria-busy') === 'true')
        await refreshView(load);
    } catch (err) {
      if ((err as ApiError).status === 409) await refreshView(load);
      throw err;
    } finally {
      pending.delete(key);
      cards.get(key)?.element.removeAttribute('aria-busy');
    }
  }

  if (!isShareLink()) {
    bindBoardDrag(lanes, filters.manual, (key, status, before) => {
      const card = cards.get(key);
      if (!card || pending.has(key) || !byStatus.has(status)) return;
      if (columnFor(card.issue).id === status) {
        if (filters.manual()) {
          place(card, status, before);
          display();
        }
        return;
      }
      void save(card.issue, { status_id: status }, filters.manual() ? before : undefined).catch((err: ApiError) =>
        toast(err.message, 'error')
      );
    });
  }
  await load();
}
