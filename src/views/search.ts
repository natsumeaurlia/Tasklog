import {
  api,
  state,
  esc,
  safeColor,
  categoryNamesHtml,
  toast,
  openModal,
  navigate,
  ICONS,
  icon,
  avatarHtml,
  priorityIconHtml,
  formatDateShort,
  formatDateWithTime,
  isOverdue,
  flameIconHtml,
  optionsHtml,
  toggleAnchoredMenu,
  type ApiData,
  type ApiError,
} from '../api.ts';
import '../css/search.css';
import { isImeComposing } from '../ime.ts';
import {
  checklistBadgeHtml,
  hasChecklistItems,
  itemAssigneeHtml,
  itemDueHtml,
  itemStartHtml,
  itemSummaryHtml,
  listedItems,
} from './checklist-rows.ts';
import type { ListedItem } from './checklist-rows.ts';

/**
 * 課題の検索 (プロジェクト横断): the cross-project issue search. The conditions live in the query string,
 * so a search is a link, the back button returns to the previous one, and a saved filter is the same query.
 */

const LIST_KEYS = [
  'projectId',
  'status',
  'categoryId',
  'milestoneId',
  'issueTypeId',
  'priorityId',
  'assigneeId',
  'createdUserId',
  'resolutionId',
] as const;
type ListKey = (typeof LIST_KEYS)[number];

const FLAG_KEYS = ['attachment', 'parent', 'notChild', 'startDateUnset', 'dueDateUnset'] as const;
type FlagKey = (typeof FLAG_KEYS)[number];

const TEXT_KEYS = [
  'keyword',
  'createdSince',
  'createdUntil',
  'updatedSince',
  'updatedUntil',
  'startDateSince',
  'startDateUntil',
  'dueDateSince',
  'dueDateUntil',
] as const;
type TextKey = (typeof TEXT_KEYS)[number];

interface Conditions {
  lists: Record<ListKey, string[]>;
  flags: Record<FlagKey, boolean>;
  texts: Record<TextKey, string>;
}

interface Applied extends Conditions {
  sort: string;
  order: 'asc' | 'desc';
  offset: number;
}

interface Choice {
  value: string;
  label: string;
  /** For states: issues in it count as done. */
  closed?: boolean;
}

interface BoxSpec {
  label: string;
  searchable?: boolean;
  /** Shows 私を選択, which adds the signed-in user. */
  me?: boolean;
  /** Shows 完了以外, which selects every state that is not closed. */
  notClosed?: boolean;
}

const BOXES: Record<ListKey, BoxSpec> = {
  projectId: { label: 'プロジェクト', searchable: true },
  status: { label: '状態', notClosed: true },
  categoryId: { label: 'カテゴリー' },
  milestoneId: { label: 'マイルストーン' },
  issueTypeId: { label: '種別' },
  priorityId: { label: '優先度' },
  assigneeId: { label: '担当者', searchable: true, me: true },
  createdUserId: { label: '登録者', searchable: true, me: true },
  resolutionId: { label: '完了理由', searchable: true },
};

const OTHER_FLAGS: [FlagKey, string][] = [
  ['attachment', '添付ファイル有'],
  ['parent', '親課題'],
  ['notChild', '子課題以外'],
];

const DATE_FIELDS: { label: string; since: TextKey; until: TextKey; unset: FlagKey | null }[] = [
  { label: '登録日', since: 'createdSince', until: 'createdUntil', unset: null },
  { label: '更新日', since: 'updatedSince', until: 'updatedUntil', unset: null },
  { label: '開始日', since: 'startDateSince', until: 'startDateUntil', unset: 'startDateUnset' },
  { label: '期限日', since: 'dueDateSince', until: 'dueDateUntil', unset: 'dueDateUnset' },
];

const NONE: Choice = { value: 'none', label: '未設定' };
const DATE_PATTERN = /^\d{4}[/-]\d{2}[/-]\d{2}$/;

const COLUMN_KEYS = [
  'issueType',
  'key',
  'project',
  'summary',
  'assignee',
  'status',
  'category',
  'priority',
  'milestone',
  'created',
  'startDate',
  'dueDate',
  'estimatedHours',
  'actualHours',
  'updated',
  'createdUser',
  'attachment',
] as const;
type ColumnKey = (typeof COLUMN_KEYS)[number];

interface Column {
  label: string;
  /** Key and summary identify the row, so they cannot be hidden. */
  fixed?: boolean;
  className?: string;
  cell(issue: ApiData): string;
}

interface ColumnSetting {
  key: ColumnKey;
  visible: boolean;
}

const COUNT_CHOICES = [20, 50, 100];
const COLUMNS_STORAGE = 'tasklog:issue-search:columns';
const COUNT_STORAGE = 'tasklog:issue-search:count';

const hours = (value: unknown) => (value === null || value === undefined ? '' : esc(value));

const COLUMNS: Record<ColumnKey, Column> = {
  issueType: {
    label: '種別',
    cell: (i) =>
      i.issue_type_name
        ? `<span class="pill pill-type" style="--pill:${safeColor(i.issue_type_color, '#1C7ED6')}">${esc(i.issue_type_name)}</span>`
        : '',
  },
  key: {
    label: 'キー',
    fixed: true,
    className: 'issue-search-nowrap',
    cell: (i) => `<a href="/view/${esc(i.issue_key)}" data-nav="/view/${esc(i.issue_key)}">${esc(i.issue_key)}</a>`,
  },
  project: { label: 'プロジェクト名', className: 'issue-search-nowrap', cell: (i) => esc(i.project_name) },
  summary: {
    label: '件名',
    fixed: true,
    className: 'issue-search-summary-cell',
    cell: (i) =>
      `<a href="/view/${esc(i.issue_key)}" data-nav="/view/${esc(i.issue_key)}" class="issue-search-summary-link">${esc(i.summary)}</a>${
        Number(i.child_count) > 0
          ? ` <span class="subtask-badge" title="完了した子課題 / 子課題">${ICONS.subtask} ${Number(i.child_closed_count)}/${Number(i.child_count)}</span>`
          : ''
      }${hasChecklistItems(i) ? ` ${checklistBadgeHtml(i)}` : ''}`,
  },
  assignee: {
    label: '担当者',
    className: 'issue-search-nowrap',
    cell: (i) =>
      i.assignee_name
        ? `<span class="issue-search-person">${avatarHtml(i.assignee_name, i.assignee_color, 'avatar-sm')}${esc(i.assignee_name)}</span>`
        : '',
  },
  status: {
    label: '状態',
    className: 'issue-search-center',
    cell: (i) =>
      i.status_name
        ? `<span class="pill pill-status" style="--pill:${safeColor(i.status_color, '#E5484D')}">${esc(i.status_name)}</span>`
        : '',
  },
  category: { label: 'カテゴリー', className: 'issue-search-nowrap', cell: (i) => categoryNamesHtml(i) },
  priority: { label: '優先度', className: 'issue-search-center', cell: (i) => priorityIconHtml(i.priority_id) },
  milestone: { label: 'マイルストーン', className: 'issue-search-nowrap', cell: (i) => esc(i.milestone_name || '') },
  created: { label: '登録日', className: 'issue-search-nowrap', cell: (i) => esc(formatDateShort(i.created_at)) },
  startDate: { label: '開始日', className: 'issue-search-nowrap', cell: (i) => esc(formatDateWithTime(i.start_date, i.start_time)) },
  dueDate: {
    label: '期限日',
    className: 'issue-search-nowrap',
    cell: (i) =>
      i.due_date ? `${esc(formatDateWithTime(i.due_date, i.due_time))}${isOverdue(i.due_date, i.is_closed) ? flameIconHtml() : ''}` : '',
  },
  estimatedHours: { label: '予定時間', className: 'issue-search-number', cell: (i) => hours(i.estimated_hours) },
  actualHours: { label: '実績時間', className: 'issue-search-number', cell: (i) => hours(i.actual_hours) },
  updated: { label: '更新日', className: 'issue-search-nowrap', cell: (i) => esc(formatDateShort(i.updated_at)) },
  createdUser: {
    label: '登録者',
    className: 'issue-search-nowrap',
    cell: (i) =>
      i.created_user_name
        ? `<span class="issue-search-person">${avatarHtml(i.created_user_name, i.created_user_color, 'avatar-sm')}${esc(i.created_user_name)}</span>`
        : '',
  },
  attachment: {
    label: '添付',
    className: 'issue-search-center',
    cell: (i) =>
      Number(i.attachment_count) > 0
        ? `<span class="issue-search-attachment" title="添付ファイル ${Number(i.attachment_count)}件">${ICONS.paperclip}</span>`
        : '',
  },
};

/** Whether the condition panel is open; kept while the user moves between searches. */
let panelOpen = true;
let activeTab: 'basic' | 'date' = 'basic';

function emptyConditions(): Conditions {
  return {
    lists: Object.fromEntries(LIST_KEYS.map((k) => [k, []])) as unknown as Record<ListKey, string[]>,
    flags: Object.fromEntries(FLAG_KEYS.map((k) => [k, false])) as Record<FlagKey, boolean>,
    texts: Object.fromEntries(TEXT_KEYS.map((k) => [k, ''])) as Record<TextKey, string>,
  };
}

function cloneConditions(c: Conditions): Conditions {
  return {
    lists: Object.fromEntries(LIST_KEYS.map((k) => [k, [...c.lists[k]]])) as unknown as Record<ListKey, string[]>,
    flags: { ...c.flags },
    texts: { ...c.texts },
  };
}

function readApplied(sp: URLSearchParams): Applied {
  const c = emptyConditions();
  for (const k of LIST_KEYS) c.lists[k] = sp.getAll(k).filter(Boolean);
  for (const k of FLAG_KEYS) c.flags[k] = sp.get(k) === 'true';
  for (const k of TEXT_KEYS) c.texts[k] = sp.get(k) || '';
  return {
    ...c,
    sort: sp.get('sort') || 'updated',
    order: sp.get('order') === 'asc' ? 'asc' : 'desc',
    offset: Math.max(0, Number(sp.get('offset')) || 0),
  };
}

/** The query of `c`: repeated keys for the lists, only the conditions that are set. */
function conditionParams(c: Conditions): URLSearchParams {
  const q = new URLSearchParams();
  for (const k of LIST_KEYS) for (const v of c.lists[k]) q.append(k, v);
  for (const k of FLAG_KEYS) if (c.flags[k]) q.set(k, 'true');
  for (const k of TEXT_KEYS) if (c.texts[k].trim()) q.set(k, c.texts[k].trim());
  return q;
}

function searchHref(c: Conditions, sort: string, order: string, offset: number): string {
  const q = conditionParams(c);
  q.set('sort', sort);
  q.set('order', order);
  q.set('offset', String(offset));
  return `/search?${q}`;
}

function storedCount(): number {
  const n = Number(localStorage.getItem(COUNT_STORAGE));
  return COUNT_CHOICES.includes(n) ? n : COUNT_CHOICES[0];
}

/** The saved column order and visibility, completed with any column the saved list does not know. */
function storedColumns(): ColumnSetting[] {
  let saved: unknown = null;
  try {
    saved = JSON.parse(localStorage.getItem(COLUMNS_STORAGE) || 'null');
  } catch (err) {
    console.warn('表示設定を読み込めなかったため既定の列で表示します', err);
  }
  const known = Array.isArray(saved)
    ? saved.filter((s): s is ColumnSetting => COLUMN_KEYS.includes(s?.key) && typeof s.visible === 'boolean')
    : [];
  const missing = COLUMN_KEYS.filter((k) => !known.some((s) => s.key === k)).map((key) => ({ key, visible: true }));
  return [...known, ...missing].map((s) => (COLUMNS[s.key].fixed ? { ...s, visible: true } : s));
}

const toChoices = (rows: ApiData[], label = (r: ApiData) => r.name): Choice[] =>
  rows.map((r) => ({ value: String(r.id), label: String(label(r)) }));

/** The choices that depend on the selected projects: the states of those projects, and the values of one project. */
async function projectChoices(projectIds: string[], projects: ApiData[]) {
  const q = new URLSearchParams(projectIds.map((id) => ['projectId', id]));
  const single = projectIds.length === 1 ? projects.find((p) => String(p.id) === projectIds[0]) : null;
  const [statuses, meta] = await Promise.all([
    api(`/api/search/statuses?${q}`),
    single ? api(`/api/projects/${encodeURIComponent(single.project_key)}`) : Promise.resolve(null),
  ]);
  return {
    status: statuses.statuses.map((s: ApiData) => ({ value: s.name, label: s.name, closed: s.is_closed === 1 })) as Choice[],
    categoryId: [NONE, ...toChoices(meta?.categories || [])],
    milestoneId: [NONE, ...toChoices(meta?.milestones || [])],
    issueTypeId: toChoices(meta?.issueTypes || []),
  };
}

function labelsOf(values: string[], choices: Choice[]): string[] {
  return values.map((v) => choices.find((c) => c.value === v)?.label ?? v);
}

function summaryHtml(applied: Conditions, choices: Record<ListKey, Choice[]>): string {
  const parts: [string, string[]][] = LIST_KEYS.map((k) => [BOXES[k].label, labelsOf(applied.lists[k], choices[k])]);
  parts.push(['その他', OTHER_FLAGS.filter(([k]) => applied.flags[k]).map(([, label]) => label)]);
  for (const d of DATE_FIELDS) {
    const since = applied.texts[d.since];
    const until = applied.texts[d.until];
    if (d.unset && applied.flags[d.unset]) parts.push([d.label, ['未設定']]);
    else if (since || until) parts.push([d.label, [`${since} 〜 ${until}`]]);
  }
  if (applied.texts.keyword) parts.push(['キーワード', [applied.texts.keyword]]);
  return parts
    .filter(([, values]) => values.length > 0)
    .map(
      ([label, values]) =>
        `<span class="issue-search-summary-item"><span class="issue-search-summary-label">[${esc(label)}]</span> ${values
          .map(esc)
          .join('<span class="issue-search-summary-sep"> / </span>')}</span>`
    )
    .join('');
}

export async function renderIssueSearch(container: HTMLElement): Promise<void> {
  const count = storedCount();
  const columns = storedColumns();
  const hasQuery = location.search !== '';
  const initialApplied = hasQuery ? readApplied(new URLSearchParams(location.search)) : null;
  const initialApiQuery = initialApplied ? conditionParams(initialApplied) : null;
  if (initialApplied && initialApiQuery) {
    initialApiQuery.set('sort', initialApplied.sort);
    initialApiQuery.set('order', initialApplied.order);
    initialApiQuery.set('offset', String(initialApplied.offset));
    initialApiQuery.set('count', String(count));
  }
  const initialResultsPromise = initialApiQuery
    ? api(`/api/search/issues?${initialApiQuery}`).catch((err: ApiError) => ({ __error: err }))
    : null;
  const initialKeywordPromise = initialApplied?.texts.keyword
    ? api(`/api/search?q=${encodeURIComponent(initialApplied.texts.keyword)}`)
    : null;

  const [projectsRes, usersRes] = await Promise.all([api('/api/projects'), api('/api/users')]);
  const projects: ApiData[] = projectsRes.projects || [];
  const users: Choice[] = toChoices(usersRes.users || []);

  // Opened without conditions: every state but the closed ones, newest update first.
  let defaultChoices: Awaited<ReturnType<typeof projectChoices>> | null = null;
  if (!hasQuery) {
    defaultChoices = await projectChoices([], projects);
    const defaults = emptyConditions();
    defaults.lists.status = defaultChoices.status.filter((s) => !s.closed).map((s) => s.value);
    history.replaceState({}, '', searchHref(defaults, 'updated', 'desc', 0));
  }

  const applied = initialApplied ?? readApplied(new URLSearchParams(location.search));
  const form = cloneConditions(applied);

  const fixedChoices = {
    projectId: projects.map((p) => ({ value: String(p.id), label: p.name })),
    priorityId: state.priorities.map((p) => ({ value: String(p.id), label: p.name })),
    assigneeId: [NONE, ...users],
    createdUserId: users,
    resolutionId: [NONE, ...state.resolutions.map((r) => ({ value: String(r.id), label: r.name }))],
  };
  const appliedChoices: Record<ListKey, Choice[]> = {
    ...fixedChoices,
    ...(defaultChoices ?? (await projectChoices(applied.lists.projectId, projects))),
  };
  const choices: Record<ListKey, Choice[]> = { ...appliedChoices };
  const filterText: Partial<Record<ListKey, string>> = {};

  const apiQuery = initialApiQuery ?? conditionParams(applied);
  const everyMatchQuery = conditionParams(applied);
  everyMatchQuery.set('sort', applied.sort);
  everyMatchQuery.set('order', applied.order);
  const everyMatch = everyMatchQuery.toString();
  const csvHref = (withComments: boolean) => `/api/search/issues?${everyMatch}&format=csv${withComments ? '&comments=true' : ''}`;
  if (!initialApiQuery) {
    apiQuery.set('sort', applied.sort);
    apiQuery.set('order', applied.order);
    apiQuery.set('offset', String(applied.offset));
    apiQuery.set('count', String(count));
  }

  container.innerHTML = `
    <div class="issue-search">
      <div class="issue-search-head">
        <button type="button" class="issue-search-collapse ${panelOpen ? 'open' : ''}" id="issue-search-collapse" aria-expanded="${panelOpen}" aria-controls="issue-search-conditions" title="検索条件を開閉">${ICONS.chevronRight}</button>
        <h2>課題の検索 (プロジェクト横断)</h2>
        <button type="button" class="btn-pill issue-search-save" id="issue-search-save">${ICONS.filterPlus} 検索条件を保存</button>
      </div>
      <div class="issue-search-summary">${summaryHtml(applied, appliedChoices)}</div>
      <div id="issue-search-conditions" ${panelOpen ? '' : 'hidden'}>
        <div class="issue-search-tabs" role="tablist">
          <button type="button" role="tab" id="issue-search-tab-basic" aria-controls="issue-search-basic" data-tab="basic">基本</button>
          <button type="button" role="tab" id="issue-search-tab-date" aria-controls="issue-search-date" data-tab="date">日付</button>
        </div>
        <div class="issue-search-panel">
          <div role="tabpanel" id="issue-search-basic" aria-labelledby="issue-search-tab-basic">
            <div class="issue-search-grid">
              <div class="issue-search-project">${boxHtml('projectId')}</div>
            </div>
            <div class="issue-search-grid">
              ${boxHtml('status')}${boxHtml('categoryId')}${boxHtml('milestoneId')}${boxHtml('issueTypeId')}
            </div>
            <div class="issue-search-grid">
              ${boxHtml('priorityId')}${boxHtml('assigneeId')}${boxHtml('createdUserId')}${boxHtml('resolutionId')}
              <fieldset class="issue-search-field issue-search-other">
                <legend class="issue-search-label">その他</legend>
                ${OTHER_FLAGS.map(
                  ([k, label]) =>
                    `<label class="issue-search-check"><input type="checkbox" data-flag="${k}" ${form.flags[k] ? 'checked' : ''} /> ${esc(label)}</label>`
                ).join('')}
              </fieldset>
            </div>
            ${keywordHtml('basic')}
          </div>
          <div role="tabpanel" id="issue-search-date" aria-labelledby="issue-search-tab-date">
            <div class="issue-search-dates">
              ${DATE_FIELDS.map(dateFieldHtml).join('')}
            </div>
            <p class="issue-search-hint">※ YYYY/MM/DDで入力してください。</p>
            ${keywordHtml('date')}
          </div>
        </div>
        <div class="issue-search-actions">
          <button type="button" class="issue-search-clear" id="issue-search-clear">検索条件をクリアする</button>
          <button type="button" class="issue-search-submit" id="issue-search-submit">この条件で検索</button>
        </div>
      </div>
      <div id="issue-search-results"><div class="empty-state">読み込み中...</div></div>
      <div id="issue-search-keyword-hits"></div>
    </div>
  `;

  const root = container.querySelector<HTMLElement>('.issue-search')!;
  const conditionsEl = root.querySelector<HTMLElement>('#issue-search-conditions')!;

  function boxHtml(key: ListKey): string {
    const spec = BOXES[key];
    const selected = new Set(form.lists[key]);
    const query = (filterText[key] || '').toLowerCase();
    const options = choices[key]
      .map(
        (c) =>
          `<li ${query && !c.label.toLowerCase().includes(query) ? 'hidden' : ''}><button type="button" class="issue-search-option" data-key="${key}" data-value="${esc(c.value)}" aria-pressed="${selected.has(c.value)}">${esc(c.label)}</button></li>`
      )
      .join('');
    return `
      <div class="issue-search-field" data-box="${key}">
        <div class="issue-search-label">
          <span id="issue-search-label-${key}">${esc(spec.label)}</span>
          ${
            selected.size
              ? `<span class="issue-search-count" aria-label="${selected.size}件選択中">${selected.size}</span><button type="button" class="issue-search-link" data-clear="${key}">選択解除</button>`
              : ''
          }
          <span class="issue-search-label-tools">
            ${spec.notClosed ? `<button type="button" class="issue-search-link" data-not-closed="${key}">完了以外</button>` : ''}
            ${spec.me ? `<button type="button" class="issue-search-link" data-me="${key}">私を選択</button>` : ''}
          </span>
        </div>
        <div class="issue-search-listbox">
          ${
            spec.searchable
              ? `<div class="issue-search-listbox-filter">${icon('search', 14)}<input type="search" data-filter="${key}" value="${esc(filterText[key] || '')}" aria-label="${esc(spec.label)}を絞り込む" autocomplete="off" /></div>`
              : ''
          }
          <ul class="issue-search-options" aria-labelledby="issue-search-label-${key}">${options}</ul>
        </div>
      </div>`;
  }

  function keywordHtml(tab: string): string {
    return `
      <div class="issue-search-keyword">
        <label class="issue-search-label" for="issue-search-keyword-${tab}">キーワード</label>
        <input class="form-control" type="search" id="issue-search-keyword-${tab}" data-keyword value="${esc(form.texts.keyword)}" placeholder="キーワードを入力" autocomplete="off" />
      </div>`;
  }

  function dateFieldHtml(d: (typeof DATE_FIELDS)[number]): string {
    const unset = d.unset ? form.flags[d.unset] : false;
    const input = (key: TextKey, label: string) =>
      `<input class="form-control" type="text" inputmode="numeric" data-date="${key}" value="${esc(form.texts[key])}" placeholder="YYYY/MM/DD" aria-label="${esc(d.label)} ${label}" ${unset ? 'disabled' : ''} />`;
    return `
      <div class="issue-search-date">
        <span class="issue-search-label">${esc(d.label)}</span>
        <div class="issue-search-date-range">
          ${input(d.since, 'から')}<span>〜</span>${input(d.until, 'まで')}
          ${d.unset ? `<label class="issue-search-check"><input type="checkbox" data-flag="${d.unset}" ${unset ? 'checked' : ''} /> 未設定</label>` : ''}
        </div>
      </div>`;
  }

  /** Redraws one list box from `form`, keeping its scroll position and the option that had focus. */
  function refreshBox(key: ListKey) {
    const old = root.querySelector<HTMLElement>(`[data-box="${key}"]`)!;
    const scrollTop = old.querySelector('.issue-search-options')!.scrollTop;
    const focused = old.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.value : undefined;
    const holder = document.createElement('div');
    holder.innerHTML = boxHtml(key);
    const fresh = holder.firstElementChild as HTMLElement;
    old.replaceWith(fresh);
    fresh.querySelector('.issue-search-options')!.scrollTop = scrollTop;
    if (focused !== undefined) fresh.querySelector<HTMLElement>(`[data-value="${CSS.escape(focused)}"]`)?.focus();
  }

  /** After the project selection changes: reload the choices that depend on it and drop selections it no longer offers. */
  let choiceRequest = 0;
  async function refreshProjectChoices() {
    const request = ++choiceRequest;
    const fresh = await projectChoices(form.lists.projectId, projects);
    if (request !== choiceRequest) return;
    Object.assign(choices, fresh);
    for (const key of ['status', 'categoryId', 'milestoneId', 'issueTypeId'] as const) {
      form.lists[key] = form.lists[key].filter((v) => choices[key].some((c) => c.value === v));
      refreshBox(key);
    }
  }

  function setList(key: ListKey, values: string[]) {
    form.lists[key] = [...new Set(values)];
    refreshBox(key);
    if (key === 'projectId') refreshProjectChoices();
  }

  function showTab(tab: 'basic' | 'date') {
    activeTab = tab;
    for (const name of ['basic', 'date'] as const) {
      const button = root.querySelector<HTMLElement>(`[data-tab="${name}"]`)!;
      button.setAttribute('aria-selected', String(name === tab));
      button.classList.toggle('active', name === tab);
      root.querySelector<HTMLElement>(`#issue-search-${name}`)!.hidden = name !== tab;
    }
  }
  showTab(activeTab);

  function runSearch() {
    const badDate = DATE_FIELDS.flatMap((d) => [d.since, d.until]).find((k) => form.texts[k] && !DATE_PATTERN.test(form.texts[k].trim()));
    if (badDate) {
      toast('日付は YYYY/MM/DD の形式で入力してください', 'error');
      root.querySelector<HTMLElement>(`[data-date="${badDate}"]`)?.focus();
      return;
    }
    navigate(searchHref(form, applied.sort, applied.order, 0));
  }

  conditionsEl.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>('button');
    if (!target) return;
    const { key, value, clear, notClosed, me, tab } = target.dataset;
    if (key && value !== undefined) {
      const listKey = key as ListKey;
      const current = form.lists[listKey];
      setList(listKey, current.includes(value) ? current.filter((v) => v !== value) : [...current, value]);
    } else if (clear) {
      setList(clear as ListKey, []);
    } else if (notClosed) {
      setList(
        'status',
        choices.status.filter((c) => !c.closed).map((c) => c.value)
      );
    } else if (me && state.user) {
      setList(me as ListKey, [...form.lists[me as ListKey], String(state.user.id)]);
    } else if (tab === 'basic' || tab === 'date') {
      showTab(tab);
    }
  });

  conditionsEl.addEventListener('input', (e) => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.filter) {
      const key = input.dataset.filter as ListKey;
      filterText[key] = input.value;
      const query = input.value.toLowerCase();
      input
        .closest('.issue-search-listbox')!
        .querySelectorAll<HTMLElement>('.issue-search-option')
        .forEach((option) => {
          option.parentElement!.hidden = !!query && !(option.textContent || '').toLowerCase().includes(query);
        });
    } else if (input.dataset.keyword !== undefined) {
      form.texts.keyword = input.value;
      root.querySelectorAll<HTMLInputElement>('[data-keyword]').forEach((other) => {
        if (other !== input) other.value = input.value;
      });
    } else if (input.dataset.date) {
      form.texts[input.dataset.date as TextKey] = input.value;
    }
  });

  conditionsEl.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    const flag = input.dataset.flag as FlagKey | undefined;
    if (!flag) return;
    form.flags[flag] = input.checked;
    const range = DATE_FIELDS.find((d) => d.unset === flag);
    if (range) {
      for (const key of [range.since, range.until]) {
        form.texts[key] = '';
        const dateInput = root.querySelector<HTMLInputElement>(`[data-date="${key}"]`)!;
        dateInput.value = '';
        dateInput.disabled = input.checked;
      }
    }
  });

  conditionsEl.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;
    const input = e.target as HTMLInputElement;
    if (e.key === 'Enter' && (input.dataset.keyword !== undefined || input.dataset.date)) {
      e.preventDefault();
      runSearch();
    }
  });

  root.querySelector<HTMLElement>('#issue-search-submit')!.onclick = runSearch;
  root.querySelector<HTMLElement>('#issue-search-clear')!.onclick = () => {
    Object.assign(form, emptyConditions());
    for (const key of LIST_KEYS) filterText[key] = '';
    redrawForm();
  };
  root.querySelector<HTMLElement>('#issue-search-collapse')!.onclick = (e) => {
    panelOpen = !panelOpen;
    const button = e.currentTarget as HTMLElement;
    button.classList.toggle('open', panelOpen);
    button.setAttribute('aria-expanded', String(panelOpen));
    conditionsEl.hidden = !panelOpen;
  };
  root.querySelector<HTMLElement>('#issue-search-save')!.onclick = () => openSaveDialog(applied);

  /** Redraws every control from `form` without searching, as 検索条件をクリアする does. */
  function redrawForm() {
    for (const key of LIST_KEYS) refreshBox(key);
    root.querySelectorAll<HTMLInputElement>('[data-flag]').forEach((cb) => {
      cb.checked = form.flags[cb.dataset.flag as FlagKey];
    });
    root.querySelectorAll<HTMLInputElement>('[data-date]').forEach((input) => {
      input.value = '';
      input.disabled = false;
    });
    root.querySelectorAll<HTMLInputElement>('[data-keyword]').forEach((input) => {
      input.value = '';
    });
    refreshProjectChoices();
  }

  await Promise.all([
    renderResults(
      root.querySelector<HTMLElement>('#issue-search-results')!,
      applied,
      apiQuery,
      count,
      columns,
      csvHref,
      initialResultsPromise
    ),
    applied.texts.keyword
      ? renderKeywordHits(root.querySelector<HTMLElement>('#issue-search-keyword-hits')!, applied.texts.keyword, initialKeywordPromise)
      : Promise.resolve(),
  ]);
}

function pagerHtml(applied: Applied, total: number, count: number): string {
  const pages = Math.max(1, Math.ceil(total / count));
  const current = Math.floor(applied.offset / count) + 1;
  const first = Math.max(1, Math.min(current - 4, pages - 8));
  const last = Math.min(pages, first + 8);
  const link = (page: number, label: string, cls = '') => {
    const href = searchHref(applied, applied.sort, applied.order, (page - 1) * count);
    return `<a href="${esc(href)}" data-nav="${esc(href)}" class="issue-search-page ${cls}" ${page === current ? 'aria-current="page"' : ''}>${label}</a>`;
  };
  const items: string[] = [];
  if (current > 1) items.push(link(current - 1, `${ICONS.chevronLeft}前へ`, 'issue-search-page-step'));
  if (first > 1) items.push('<span class="issue-search-page-gap">...</span>');
  for (let p = first; p <= last; p++) items.push(link(p, String(p), p === current ? 'active' : ''));
  if (last < pages) items.push('<span class="issue-search-page-gap">...</span>');
  if (current < pages) items.push(link(current + 1, `次へ${ICONS.chevronRight}`, 'issue-search-page-step'));
  return total > 0 ? `<nav class="issue-search-pager" aria-label="ページ">${items.join('')}</nav>` : '';
}

async function renderResults(
  host: HTMLElement,
  applied: Applied,
  apiQuery: URLSearchParams,
  count: number,
  columns: ColumnSetting[],
  csvHref: (withComments: boolean) => string,
  prefetched: Promise<ApiData> | null = null
): Promise<void> {
  let data: ApiData;
  try {
    data = await (prefetched ?? api(`/api/search/issues?${apiQuery}`));
    if (data.__error) throw data.__error;
  } catch (err) {
    host.innerHTML = `<div class="card"><div class="empty-state">${esc((err as ApiError).message)}</div></div>`;
    return;
  }
  const total = Number(data.total);
  const from = total === 0 ? 0 : applied.offset + 1;
  const to = Math.min(total, applied.offset + data.issues.length);
  const visible = columns.filter((c) => c.visible).map((c) => c.key);
  const expanded = new Map<number, ApiData[]>();
  const expandedItems = new Map<number, ListedItem[]>();
  /** まとめて操作: whether rows show checkboxes, and the issues picked so far. */
  let bulk = false;
  const picked = new Map<number, ApiData>();

  host.innerHTML = `
    <div class="issue-search-results-head">
      <span class="issue-search-total">全 ${total} 件中 ${from} 件 〜 ${to} 件を表示</span>
      ${pagerHtml(applied, total, count)}
      <div class="issue-search-tools">
        <span id="issue-search-bulk-actions"></span>
        <button type="button" class="btn-pill" id="issue-search-bulk" aria-pressed="false">${ICONS.editBox} まとめて操作</button>
        <button type="button" class="btn-pill" id="issue-search-display">${ICONS.sliders} 表示設定</button>
        <div class="issue-search-more">
          <button type="button" class="btn-circle" id="issue-search-more" title="出力" aria-label="出力" aria-haspopup="menu">${ICONS.dots}</button>
        </div>
      </div>
    </div>
    <div class="issue-search-table-wrap card">
      <div class="table-scroll-region" role="region" aria-label="検索結果" tabindex="0">
        <table class="issue-search-table"></table>
      </div>
    </div>
  `;
  const table = host.querySelector<HTMLTableElement>('.issue-search-table')!;
  const bulkActions = host.querySelector<HTMLElement>('#issue-search-bulk-actions')!;

  const headHtml = () => `
    <thead>
      <tr>
        ${bulk ? '<th scope="col" class="issue-search-pick"><input type="checkbox" data-pick-all aria-label="このページの課題をすべて選択" /></th>' : ''}
        <th scope="col" class="issue-search-expander"><span class="sr-only">子課題</span></th>
        ${visible
          .map((key) => {
            const sortState = applied.sort === key ? `aria-sort="${applied.order === 'asc' ? 'ascending' : 'descending'}"` : '';
            return `<th scope="col" ${sortState}><button type="button" data-sort="${key}">${esc(COLUMNS[key].label)}</button></th>`;
          })
          .join('')}
      </tr>
    </thead>`;

  const rowHtml = (issue: ApiData, child: boolean) => {
    const open = expanded.has(issue.id);
    const hasChildren = Number(issue.child_count) > 0;
    const hasItems = hasChecklistItems(issue);
    const what = hasItems ? (hasChildren ? '子課題とチェックリスト' : 'チェックリスト') : '子課題';
    const expander =
      !child && (hasChildren || hasItems)
        ? `<button type="button" class="issue-search-expand ${open ? 'open' : ''}" data-expand="${issue.id}" aria-expanded="${open}" aria-label="${what}を${open ? '閉じる' : '表示'}">${ICONS.chevronRight}</button>`
        : '';
    const pick = bulk
      ? `<td class="issue-search-pick"><input type="checkbox" data-pick="${issue.id}" aria-label="${esc(issue.issue_key)} を選択" ${picked.has(issue.id) ? 'checked' : ''} /></td>`
      : '';
    return `<tr class="${child ? 'issue-search-child' : ''} ${picked.has(issue.id) ? 'picked' : ''}" data-row="${esc(issue.issue_key)}">
      ${pick}<td class="issue-search-expander">${expander}</td>
      ${visible.map((key) => `<td class="${COLUMNS[key].className || ''}">${COLUMNS[key].cell(issue)}</td>`).join('')}
    </tr>`;
  };

  // A checklist item under its issue: only its text, assignee and dates, and a click opens the issue.
  const itemCells: Partial<Record<ColumnKey, (listed: ListedItem) => string>> = {
    summary: itemSummaryHtml,
    assignee: itemAssigneeHtml,
    startDate: itemStartHtml,
    dueDate: itemDueHtml,
  };
  const itemRowHtml = (issue: ApiData, listed: ListedItem) => `<tr class="issue-search-child" data-row="${esc(issue.issue_key)}">
      ${bulk ? '<td class="issue-search-pick"></td>' : ''}<td class="issue-search-expander"></td>
      ${visible.map((key) => `<td class="${COLUMNS[key].className || ''}">${itemCells[key]?.(listed) ?? ''}</td>`).join('')}
    </tr>`;

  const shown = () => data.issues.flatMap((issue: ApiData) => [issue, ...(expanded.get(issue.id) || [])]) as ApiData[];

  const drawTable = () => {
    const rows = data.issues.length
      ? data.issues
          .map(
            (issue: ApiData) =>
              rowHtml(issue, false) +
              (expanded.get(issue.id) || []).map((c) => rowHtml(c, true)).join('') +
              (expandedItems.get(issue.id) || []).map((listed) => itemRowHtml(issue, listed)).join('')
          )
          .join('')
      : `<tr><td colspan="${visible.length + 2}"><div class="empty-state">条件に一致する課題はありません</div></td></tr>`;
    table.innerHTML = `${headHtml()}<tbody>${rows}</tbody>`;
    const all = table.querySelector<HTMLInputElement>('[data-pick-all]');
    if (all) all.checked = shown().length > 0 && shown().every((i) => picked.has(i.id));
    bulkActions.innerHTML =
      bulk && picked.size
        ? `<button type="button" class="btn btn-primary btn-sm" id="issue-search-bulk-edit">選択した課題を編集 (${picked.size}件)</button>`
        : '';
    const edit = bulkActions.querySelector<HTMLElement>('#issue-search-bulk-edit');
    if (edit) edit.onclick = () => openBulkDialog([...picked.values()]);
  };
  drawTable();

  table.addEventListener('click', async (e) => {
    const target = e.target as HTMLElement;
    const sort = target.closest<HTMLElement>('[data-sort]');
    if (sort) {
      const key = sort.dataset.sort!;
      navigate(searchHref(applied, key, applied.sort === key && applied.order === 'asc' ? 'desc' : 'asc', 0));
      return;
    }
    const expand = target.closest<HTMLElement>('[data-expand]');
    if (expand) {
      const id = Number(expand.dataset.expand);
      if (expanded.has(id)) {
        expanded.delete(id);
        expandedItems.delete(id);
      } else {
        // The children and the checklist items are read side by side, each only when the issue has some.
        const issue = data.issues.find((i: ApiData) => i.id === id);
        const [children, detail] = await Promise.all([
          Number(issue?.child_count) > 0 ? api(`/api/search/issues?parentIssueId=${id}&sort=key&order=asc&count=100`) : null,
          issue && hasChecklistItems(issue) ? api(`/api/issues/${encodeURIComponent(issue.issue_key)}`) : null,
        ]);
        expanded.set(id, children?.issues ?? []);
        if (detail) expandedItems.set(id, listedItems(detail.checklists, issue.is_closed));
      }
      drawTable();
      return;
    }
    if (target.closest('a, button, input, .issue-search-pick')) return;
    const row = target.closest<HTMLElement>('tbody [data-row]');
    if (row) navigate(`/view/${row.dataset.row}`);
  });

  table.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.pickAll !== undefined) {
      for (const issue of shown()) {
        if (input.checked) picked.set(issue.id, issue);
        else picked.delete(issue.id);
      }
    } else if (input.dataset.pick) {
      const issue = shown().find((i) => i.id === Number(input.dataset.pick));
      if (input.checked && issue) picked.set(issue.id, issue);
      else picked.delete(Number(input.dataset.pick));
    }
    drawTable();
  });

  host.querySelector<HTMLElement>('#issue-search-bulk')!.onclick = (e) => {
    bulk = !bulk;
    if (!bulk) picked.clear();
    const button = e.currentTarget as HTMLElement;
    button.classList.toggle('active', bulk);
    button.setAttribute('aria-pressed', String(bulk));
    drawTable();
  };

  host.querySelector<HTMLElement>('#issue-search-display')!.onclick = () => openDisplayDialog(count, columns, applied);

  const moreButton = host.querySelector<HTMLElement>('#issue-search-more')!;
  moreButton.onclick = (e) => {
    document.querySelectorAll('.dropdown-menu').forEach((m) => {
      if (m.parentElement !== moreButton.parentElement) m.remove();
    });
    const menu = toggleAnchoredMenu(
      e,
      `<a role="menuitem" class="dropdown-item" href="${esc(csvHref(false))}" download><span class="dd-icon">${ICONS.file}</span>CSV</a>
      <a role="menuitem" class="dropdown-item" href="${esc(csvHref(true))}" download><span class="dd-icon">${ICONS.file}</span>CSV (コメントあり)</a>`
    );
    if (!menu) return;
    menu.setAttribute('role', 'menu');
    menu.onclick = () => setTimeout(() => menu.remove());
  };
}

async function renderKeywordHits(host: HTMLElement, keyword: string, prefetched: Promise<ApiData> | null = null): Promise<void> {
  const data = await (prefetched ?? api(`/api/search?q=${encodeURIComponent(keyword)}`));
  const wikis: ApiData[] = data.wikis;
  const projects: ApiData[] = data.projects;
  if (wikis.length === 0 && projects.length === 0) return;
  const wikiHref = (w: ApiData) => `/projects/${encodeURIComponent(w.project_key)}/wiki?page=${encodeURIComponent(w.name)}`;
  host.innerHTML = `
    <section class="issue-search-keyword-hits card" aria-labelledby="issue-search-keyword-hits-title">
      <h3 id="issue-search-keyword-hits-title">「${esc(keyword)}」に一致する Wiki・プロジェクト</h3>
      ${
        wikis.length
          ? `<h4>Wiki (${wikis.length})</h4><ul>${wikis
              .map(
                (w) =>
                  `<li><a href="${esc(wikiHref(w))}" data-nav="${esc(wikiHref(w))}">${esc(w.name)}</a> <span class="text-xs text-muted">${esc(w.project_name)}</span></li>`
              )
              .join('')}</ul>`
          : ''
      }
      ${
        projects.length
          ? `<h4>プロジェクト (${projects.length})</h4><ul>${projects
              .map(
                (p) =>
                  `<li><a href="/projects/${esc(p.project_key)}" data-nav="/projects/${esc(p.project_key)}">${esc(p.name)}</a> <span class="text-xs text-muted">(${esc(p.project_key)})</span></li>`
              )
              .join('')}</ul>`
          : ''
      }
    </section>`;
}

/** Values every given project has, in the order of the first: states by name, members by id. */
function commonTo<T>(lists: T[][], same: (a: T, b: T) => boolean): T[] {
  return lists.length ? lists[0].filter((item) => lists.every((list) => list.some((other) => same(item, other)))) : [];
}

/**
 * まとめて操作 over issues of several projects. Each issue is updated through its own PATCH, so the change is
 * checked against that project and recorded in the issue's history. A state is chosen by name and matched to
 * each project's own row, so only the names and members every involved project shares are offered.
 */
async function openBulkDialog(issues: ApiData[]): Promise<void> {
  const keys = [...new Set(issues.map((i) => String(i.project_key)))];
  const metas = new Map<string, ApiData>(
    await Promise.all(keys.map(async (key) => [key, await api(`/api/projects/${encodeURIComponent(key)}`)] as [string, ApiData]))
  );
  const states = commonTo<ApiData>(
    [...metas.values()].map((m) => m.statuses),
    (a, b) => a.name === b.name
  );
  const members = commonTo<ApiData>(
    [...metas.values()].map((m) => m.members),
    (a, b) => a.id === b.id
  );
  const keep = '<option value="__keep__">変更しない</option>';
  const options = (rows: ApiData[]) => optionsHtml(rows);

  openModal(
    `選択した課題 (${issues.length}件) をまとめて操作`,
    `
      <form id="issue-search-bulk-form">
        <div class="form-group">
          <label class="form-label" for="bulk-status">状態</label>
          <select class="form-control" id="bulk-status" name="status">${keep}${optionsHtml(
            states,
            '',
            (s) => s.name,
            (s) => s.name
          )}</select>
        </div>
        <div class="form-group">
          <label class="form-label" for="bulk-priority">優先度</label>
          <select class="form-control" id="bulk-priority" name="priority_id">${keep}${options(state.priorities)}</select>
        </div>
        <div class="form-group">
          <label class="form-label" for="bulk-assignee">担当者</label>
          <select class="form-control" id="bulk-assignee" name="assignee_id">${keep}<option value="">未設定にする</option>${options(members)}</select>
        </div>
        <div class="form-group">
          <label class="form-label" for="bulk-resolution">完了理由</label>
          <select class="form-control" id="bulk-resolution" name="resolution_id">${keep}<option value="">未設定にする</option>${options(state.resolutions)}</select>
        </div>
        <div class="form-group">
          <label class="form-label" for="bulk-comment">コメント</label>
          <textarea class="form-control" id="bulk-comment" name="comment" rows="3"></textarea>
        </div>
        <div class="modal-footer" style="padding:12px 0 0;border:none;">
          <button type="button" class="btn" data-cancel>キャンセル</button>
          <button type="submit" class="btn btn-primary">更新する</button>
        </div>
      </form>
    `,
    (dlg, close) => {
      dlg.querySelector<HTMLElement>('[data-cancel]')!.onclick = close;
      const form = dlg.querySelector<HTMLFormElement>('#issue-search-bulk-form')!;
      form.onsubmit = async (e) => {
        e.preventDefault();
        const fields = Object.fromEntries(new FormData(form).entries()) as Record<string, string>;
        const changes: Record<string, string> = {};
        for (const name of ['priority_id', 'assignee_id', 'resolution_id']) if (fields[name] !== '__keep__') changes[name] = fields[name];
        if (fields.comment.trim()) changes.comment = fields.comment.trim();
        if (fields.status === '__keep__' && Object.keys(changes).length === 0) {
          toast('変更する項目を選んでください', 'error');
          return;
        }
        const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
        submit.disabled = true;
        const failures: string[] = [];
        for (const issue of issues) {
          const statusRow = metas.get(String(issue.project_key)).statuses.find((s: ApiData) => s.name === fields.status);
          const body = fields.status === '__keep__' ? changes : { ...changes, status_id: statusRow.id };
          try {
            await api(`/api/issues/${encodeURIComponent(issue.issue_key)}`, { method: 'PATCH', body });
          } catch (err) {
            failures.push(`${issue.issue_key}: ${(err as ApiError).message}`);
          }
        }
        close();
        if (failures.length) toast(`${failures.length}件を更新できませんでした (${failures.join(' / ')})`, 'error');
        if (failures.length < issues.length) toast(`${issues.length - failures.length}件の課題を更新しました`);
        navigate(location.pathname + location.search);
      };
    }
  );
}

function openSaveDialog(applied: Applied): void {
  openModal(
    '検索条件を保存',
    `
      <form id="issue-search-save-form">
        <div class="form-group">
          <label class="form-label" for="issue-search-filter-name">フィルタ名</label>
          <input class="form-control" id="issue-search-filter-name" name="name" required maxlength="100" autocomplete="off" />
        </div>
        <div class="modal-footer" style="padding:12px 0 0;border:none;">
          <button type="button" class="btn" data-cancel>キャンセル</button>
          <button type="submit" class="btn btn-primary">保存</button>
        </div>
      </form>
    `,
    (dlg, close) => {
      dlg.querySelector<HTMLElement>('[data-cancel]')!.onclick = close;
      const form = dlg.querySelector<HTMLFormElement>('#issue-search-save-form')!;
      form.querySelector<HTMLInputElement>('input')!.focus();
      form.onsubmit = async (e) => {
        e.preventDefault();
        const name = String(new FormData(form).get('name') || '').trim();
        if (!name) return;
        const query = conditionParams(applied);
        query.set('sort', applied.sort);
        query.set('order', applied.order);
        await api('/api/filters', { method: 'POST', body: { name, project_id: null, query: [...query] } });
        close();
        toast(`フィルタ「${name}」を保存しました`);
      };
    }
  );
}

function openDisplayDialog(count: number, columns: ColumnSetting[], applied: Applied): void {
  openModal(
    '表示設定',
    `
      <form id="issue-search-display-form" class="issue-search-display">
        <fieldset>
          <legend>表示件数</legend>
          ${COUNT_CHOICES.map(
            (n) =>
              `<label class="issue-search-check"><input type="radio" name="count" value="${n}" ${n === count ? 'checked' : ''} /> ${n}件</label>`
          ).join('')}
        </fieldset>
        <fieldset>
          <legend>表示項目</legend>
          <p class="text-xs text-muted">ドラッグして並べ替えできます。</p>
          <ul class="issue-search-columns">
            ${columns
              .map(
                (c) => `<li draggable="true" data-column="${c.key}">
                  <span class="issue-search-grip" aria-hidden="true"></span>
                  <label class="issue-search-check"><input type="checkbox" data-visible ${c.visible ? 'checked' : ''} ${
                    COLUMNS[c.key].fixed ? 'disabled' : ''
                  } /> ${esc(COLUMNS[c.key].label)}</label>
                </li>`
              )
              .join('')}
          </ul>
        </fieldset>
        <div class="modal-footer" style="padding:12px 0 0;border:none;">
          <button type="button" class="btn" data-cancel>キャンセル</button>
          <button type="submit" class="btn btn-primary">保存</button>
        </div>
      </form>
    `,
    (dlg, close) => {
      dlg.querySelector<HTMLElement>('[data-cancel]')!.onclick = close;
      const list = dlg.querySelector<HTMLElement>('.issue-search-columns')!;
      let dragged: HTMLElement | null = null;
      list.addEventListener('dragstart', (e) => {
        dragged = (e.target as HTMLElement).closest('li');
        dragged?.classList.add('dragging');
        e.dataTransfer?.setData('text/plain', dragged?.dataset.column || '');
      });
      list.addEventListener('dragover', (e) => {
        const over = (e.target as HTMLElement).closest('li');
        if (!dragged || !over || over === dragged) return;
        e.preventDefault();
        const box = over.getBoundingClientRect();
        over.parentElement!.insertBefore(dragged, e.clientY > box.top + box.height / 2 ? over.nextSibling : over);
      });
      list.addEventListener('drop', (e) => e.preventDefault());
      list.addEventListener('dragend', () => {
        dragged?.classList.remove('dragging');
        dragged = null;
      });
      const form = dlg.querySelector<HTMLFormElement>('#issue-search-display-form')!;
      form.onsubmit = (e) => {
        e.preventDefault();
        const settings = [...list.querySelectorAll<HTMLElement>('li')].map((li) => ({
          key: li.dataset.column,
          visible: li.querySelector<HTMLInputElement>('[data-visible]')!.checked,
        }));
        localStorage.setItem(COLUMNS_STORAGE, JSON.stringify(settings));
        localStorage.setItem(COUNT_STORAGE, String(new FormData(form).get('count') || COUNT_CHOICES[0]));
        close();
        navigate(searchHref(applied, applied.sort, applied.order, 0));
      };
    }
  );
}
