import { ICONS, esc, isShareLink, optionsHtml, state, type ApiData } from '../api.ts';
import { isImeComposing } from '../ime.ts';

/** Keep board preferences independent of the shared project and of other accounts using this browser. */
export function boardPreferences(project: string) {
  const prefix = `tasklog:board:${state.user?.id}:${project}:`;
  const enabled = !!state.user?.id && !isShareLink();
  function read(name: string): string[] {
    if (!enabled) return [];
    try {
      const data: unknown = JSON.parse(window.localStorage.getItem(prefix + name) ?? '[]');
      return Array.isArray(data) ? data.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }
  function write(name: string, items: string[]) {
    if (!enabled) return;
    try {
      window.localStorage.setItem(prefix + name, JSON.stringify(items));
    } catch (err) {
      console.warn('ボードの表示設定を保存できませんでした', err);
    }
  }
  return { read, write };
}

export function bindBoardFilters(host: HTMLElement, preferences: ReturnType<typeof boardPreferences>, changed: () => void) {
  const meta = state.projectMeta;
  const myId = String(state.user?.id || '');
  const people: ApiData[] = [...(meta.filterPeople?.assignee ?? meta.members)];
  if (myId && !isShareLink() && !people.some((p) => String(p.id) === myId)) people.push(state.user);
  const select = (id: string, label: string, items: ApiData[], missing = false) => `
    <div class="filter-field">
      <label for="${id}">${esc(label)}</label>
      <select class="form-control" id="${id}"><option value="">すべて</option>${missing ? '<option value="none">未設定</option>' : ''}${optionsHtml(items)}</select>
    </div>`;
  host.innerHTML = `
    <div class="board-toolbar">
      <h2 class="bl-section-h2">ボード</h2>
      <span class="board-total" aria-live="polite"></span>
      <div class="board-actions">
        <button type="button" class="btn-pill" id="board-toggle-filter" aria-controls="board-filters"></button>
        <button type="button" class="btn-pill" id="b-assignee-me" data-needs="member" aria-pressed="false">${ICONS.me} 自分が担当</button>
      </div>
      <button type="button" class="board-reset" id="board-clear" hidden>${ICONS.close} クリア</button>
      <div class="board-tools">
        <label class="board-search">${ICONS.search}<input type="search" class="form-control" id="b-keyword" aria-label="課題キー・件名で検索" placeholder="キー・件名"></label>
        <select class="form-control" id="b-order" aria-label="並び順" title="${isShareLink() ? '並び順' : '手動の並び順はこのブラウザーに保存されます'}">
          <option value="manual">${isShareLink() ? '課題キー順' : '手動（自分用）'}</option>
          <option value="date">期限が近い順</option>
          <option value="priority">優先度が高い順</option>
          <option value="updated">更新が新しい順</option>
        </select>
      </div>
    </div>
    <div id="board-filters">
      ${select('b-type', '種別', meta.issueTypes)}
      ${select('b-cat', 'カテゴリー', meta.categories, true)}
      ${select('b-ms', 'マイルストーン', meta.milestones, true)}
      ${select('b-assignee', '担当者', people, true)}
      ${select('b-priority', '優先度', state.priorities)}
    </div>`;
  const field = (id: string) => host.querySelector<HTMLSelectElement>('#b-' + id)!;
  const type = field('type');
  const category = field('cat');
  const milestone = field('ms');
  const assignee = field('assignee');
  const priority = field('priority');
  const order = field('order');
  const keyword = host.querySelector<HTMLInputElement>('#b-keyword')!;
  const panel = host.querySelector<HTMLElement>('#board-filters')!;
  const mine = host.querySelector<HTMLButtonElement>('#b-assignee-me')!;
  const reset = host.querySelector<HTMLButtonElement>('#board-clear')!;
  const toggle = host.querySelector<HTMLButtonElement>('#board-toggle-filter')!;
  const total = host.querySelector<HTMLElement>('.board-total')!;
  const fields = [type, category, milestone, assignee, priority];
  const saved = preferences.read('filters')[0];
  panel.hidden = saved ? saved === 'hidden' : window.innerWidth <= 820;
  let query = '';
  function sync() {
    query = keyword.value.trim().normalize('NFKC').toLowerCase();
    const active = fields.filter((f) => f.value).length;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    toggle.innerHTML = `${ICONS.filterPlus} ${panel.hidden ? 'フィルタを表示' : 'フィルタを隠す'}${active ? ` (${active})` : ''}`;
    mine.setAttribute('aria-pressed', String(!!myId && assignee.value === myId));
    reset.hidden = !active && !query;
  }
  sync();
  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    preferences.write('filters', [panel.hidden ? 'hidden' : 'visible']);
    sync();
  };
  function update() {
    sync();
    changed();
  }
  mine.onclick = () => {
    if (isShareLink()) return;
    assignee.value = assignee.value === myId ? '' : myId;
    update();
  };
  reset.onclick = () => {
    for (const filter of fields) filter.value = '';
    keyword.value = '';
    update();
    keyword.focus();
  };
  for (const control of [...fields, order]) control.onchange = update;
  keyword.oninput = (e) => {
    if (!(e as InputEvent).isComposing) update();
  };
  keyword.addEventListener('compositionend', update);
  keyword.onkeydown = (e) => {
    if (e.key === 'Escape' && !isImeComposing(e)) {
      keyword.value = '';
      update();
    }
  };

  function matches(i: ApiData) {
    if (query && !`${i.issue_key} ${i.summary}`.normalize('NFKC').toLowerCase().includes(query)) return false;
    if (type.value && String(i.issue_type_id) !== type.value) return false;
    if (priority.value && String(i.priority_id) !== priority.value) return false;
    if (milestone.value && String(i.milestone_id || 'none') !== milestone.value) return false;
    if (category.value) {
      const categories = i.categories || [];
      if (category.value === 'none') {
        if (i.category_id || categories.length) return false;
      } else if (String(i.category_id) !== category.value && !categories.some((c: ApiData) => String(c.id) === category.value))
        return false;
    }
    if (assignee.value) {
      const assignees = i.assignees || [];
      if (assignee.value === 'none') return !i.assignee_id && !assignees.length;
      return String(i.assignee_id) === assignee.value || assignees.some((p: ApiData) => String(p.id) === assignee.value);
    }
    return true;
  }
  const deadline = (i: ApiData) => `${i.due_date || '9999-12-31'} ${i.due_time || '24:00'}`;
  function compare(a: ApiData, b: ApiData): number {
    if (order.value === 'date') return deadline(a).localeCompare(deadline(b));
    if (order.value === 'priority') return (a.priority_id ?? 3) - (b.priority_id ?? 3);
    if (order.value === 'updated') return String(b.updated_at).localeCompare(String(a.updated_at));
    return 0;
  }
  function count(visible: number, all: number) {
    total.textContent = reset.hidden ? `${all}件` : `${visible} / ${all}件`;
  }
  return { matches, compare, count, manual: () => order.value === 'manual', type };
}
