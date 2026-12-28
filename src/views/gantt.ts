import {
  api,
  asText,
  state,
  esc,
  safeColor,
  toast,
  openModal,
  avatarHtml,
  ICONS,
  formatDateWithTime,
  isShareLink,
  isOverdue,
  flameIconHtml,
  optionsHtml,
} from '../api.ts';
import type { ApiData } from '../api.ts';
import { INVALID_TIME_RANGE, reversedTimes } from '../../spec/issue-dates.ts';

function parseYmd(s: unknown): Date | null {
  if (!s) return null;
  const parts = asText(s).slice(0, 10).split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
}
function formatYmd(dt: Date): string {
  return dt.toISOString().slice(0, 10);
}
function diffDays(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}
function addDaysDate(dt: Date, n: number): Date {
  return new Date(dt.getTime() + n * 86400000);
}
function hexToSoftBg(hex: string | null | undefined, alpha = 0.42): string {
  if (!hex || !hex.startsWith('#') || (hex.length !== 7 && hex.length !== 4)) return `rgba(62,99,221,${alpha})`;
  const full = hex.length === 4 ? '#' + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3] : hex;
  const r = parseInt(full.slice(1, 3), 16);
  const g = parseInt(full.slice(3, 5), 16);
  const b = parseInt(full.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

interface DayCell {
  dt: Date;
  ymd: string;
  year: number;
  month: number;
  day: number;
  dow: number;
  isWeekend: boolean;
  isToday: boolean;
}

export async function renderGantt(container: HTMLElement, projectKey: string | null = null) {
  const isCrossProject = !projectKey;
  const meta = projectKey ? state.projectMeta : null;
  let filterOpen = true;
  let scale = 'day'; // day | week | month
  let grouping = isCrossProject ? 'project' : 'none';
  let hideLeft = false;
  let includeClosed = true;
  let selectedProjects: string[] = projectKey ? [projectKey] : state.projects.slice(0, 6).map((p) => p.project_key);
  let issueTypeId = '';
  let categoryId = '';
  let milestoneId = '';
  let assigneeId = '';
  let sideIssueKey: string | null = null;
  let sidePanelSeq = 0;
  let showItems = true;
  /** The ids of the issues whose checklist items are folded away. */
  const foldedItems = new Set<number>();
  // What the chart is drawn from. A saved drag is written here, so a redraw that reads nothing again still shows it.
  let drawn: ApiData = {};
  // The bars with a save on its way. A redraw makes new bars for them, which must not be dragged either.
  const saving = new Set<string>();
  const barId = (bar: HTMLElement) => `${bar.dataset.barKey}/${bar.dataset.itemId ?? ''}`;

  const today = new Date();
  const todayUtc = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
  let rangeStart = addDaysDate(todayUtc, -10);

  async function loadSidePanel(issueKey: string | null) {
    const seq = ++sidePanelSeq;
    sideIssueKey = issueKey;
    const host = container.querySelector<HTMLElement>('#gantt-sidepanel-host');
    if (!host) return;
    if (!issueKey) {
      host.innerHTML = '';
      return;
    }
    host.innerHTML = `<div class="issue-slideover issue-slideover--compact"><div class="empty-state">読み込み中...</div></div>`;
    try {
      const [data, { renderMarkdown }] = await Promise.all([api(`/api/issues/${encodeURIComponent(issueKey)}`), import('../markdown.ts')]);
      if (seq !== sidePanelSeq) return;
      const i = data.issue;
      host.innerHTML = `
        <div class="issue-slideover issue-slideover--compact">
          <div class="flex justify-between items-center mb-2">
            <a href="/view/${esc(i.issue_key)}" data-nav="/view/${esc(i.issue_key)}" class="issue-slideover-key">${esc(i.issue_key)}</a>
            <button type="button" class="icon-btn" id="gantt-close-side" aria-label="閉じる">${ICONS.close}</button>
          </div>
          <h3 class="issue-slideover-title">${esc(i.summary)}</h3>
          <div class="flex gap-2 items-center mb-3">
            <span class="pill pill-status" style="--pill:${safeColor(i.status_color, '#E5484D')}">${esc(i.status_name || '')}</span>
            <span class="text-xs text-muted">担当: ${esc(i.assignee_name || '未設定')}</span>
          </div>
          <div class="text-xs text-muted mb-3">期間: <strong>${esc(formatDateWithTime(i.start_date, i.start_time) || '未設定')}</strong> 〜 <strong>${esc(formatDateWithTime(i.due_date, i.due_time) || '未設定')}</strong></div>
          <div class="md-body issue-slideover-desc">
            ${renderMarkdown(i.description || '（詳細なし）', { diagrams: true })}
          </div>
          <a href="/view/${esc(i.issue_key)}" data-nav="/view/${esc(i.issue_key)}" class="btn btn-primary btn-sm issue-slideover-cta">課題詳細ページを開く</a>
        </div>
      `;
      const closeBtn = host.querySelector<HTMLElement>('#gantt-close-side');
      if (closeBtn) closeBtn.onclick = () => loadSidePanel(null);
    } catch (err) {
      if (seq !== sidePanelSeq) return;
      console.warn(`Issue ${issueKey} could not be loaded into the side panel:`, err);
      sideIssueKey = null;
      host.innerHTML = '';
    }
  }

  function openUndatedModal(undatedIssues: ApiData[], undatedTotal: number) {
    openModal(
      `開始・期限日が未設定の課題 (${undatedTotal}件${undatedTotal > undatedIssues.length ? `、先頭${undatedIssues.length}件を表示` : ''})`,
      undatedIssues.length
        ? `<div style="max-height:380px;overflow-y:auto;">
            <table class="data-table">
              <thead><tr><th>キー</th><th>件名</th><th>状態</th></tr></thead>
              <tbody>
                ${undatedIssues
                  .map(
                    (i: ApiData) => `<tr>
                    <td style="white-space:nowrap;"><a href="/view/${esc(i.issue_key)}" data-nav="/view/${esc(i.issue_key)}" class="undated-link" style="font-weight:700;">${esc(i.issue_key)}</a></td>
                    <td><a href="/view/${esc(i.issue_key)}" data-nav="/view/${esc(i.issue_key)}" class="undated-link" style="color:#222;">${esc(i.summary)}</a></td>
                    <td><span class="pill pill-status" style="min-width:68px;--pill:${safeColor(i.status_color, '#E5484D')}">${esc(i.status_name || '')}</span></td>
                  </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>`
        : '<div class="empty-state">未設定の課題はありません</div>',
      (box, close) => {
        box.querySelectorAll<HTMLElement>('.undated-link').forEach((a) => {
          a.onclick = () => close();
        });
      }
    );
  }

  let loadSeq = 0;
  let shownSeq = 0;
  async function load() {
    const seq = ++loadSeq;
    const q = new URLSearchParams();
    if (selectedProjects.length > 0) q.set('projects', selectedProjects.join(','));
    if (assigneeId) q.set('assigneeId', assigneeId);
    if (issueTypeId) q.set('issueTypeId', issueTypeId);
    if (categoryId) q.set('categoryId', categoryId);
    if (milestoneId) q.set('milestoneId', milestoneId);
    q.set('includeClosed', String(includeClosed));
    if (showItems) q.set('checklistItems', 'true');

    // With every project chip removed the chart shows nothing, not every project.
    const data =
      isCrossProject && selectedProjects.length === 0
        ? { issues: [], undatedIssues: [], undatedCount: 0, milestones: [], truncated: false }
        : await api(`/api/gantt?${q.toString()}`);
    // An answer is left out once a later request has answered. A later one that failed leaves this one to show.
    if (seq < shownSeq) return;
    shownSeq = seq;
    render(data);
  }

  /** Draws `data`. Folding an issue's items redraws from the same data, keeping the side panel and scroll. */
  function render(data: ApiData, refold = false) {
    drawn = data;
    const keptPanelHost = refold ? container.querySelector('#gantt-sidepanel-host') : null;
    const keptScroll = container.querySelector('.gantt-right')?.scrollLeft ?? 0;
    const allIssues = data.issues || [];
    const checklistItems: ApiData[] = data.checklistItems || [];
    const itemsByIssue = new Map<number, ApiData[]>();
    for (const item of checklistItems) {
      const bucket = itemsByIssue.get(item.issue_id);
      if (bucket) bucket.push(item);
      else itemsByIssue.set(item.issue_id, [item]);
    }
    // The API returns issues dated directly or by an item; draw every issue returned even if items hit the 1,000 cap.
    const datedIssues = allIssues;
    const undatedIssues = data.undatedIssues || [];
    const milestones = data.milestones || [];

    const totalDays = scale === 'month' ? 150 : scale === 'week' ? 84 : 48;
    const dayWidth = scale === 'month' ? 8 : scale === 'week' ? 16 : 28;
    const timelineWidth = totalDays * dayWidth;
    const barBox = (sDt: Date, eDt: Date) => {
      const spanDays = Math.max(1, diffDays(sDt, eDt) + 1);
      return {
        startYmd: formatYmd(sDt),
        endYmd: formatYmd(eDt),
        leftPx: diffDays(rangeStart, sDt) * dayWidth,
        widthPx: Math.max(Math.max(dayWidth, 14), spanDays * dayWidth - 1),
      };
    };

    const days: DayCell[] = [];
    for (let i = 0; i < totalDays; i++) {
      const dt = addDaysDate(rangeStart, i);
      const dow = dt.getUTCDay();
      days.push({
        dt,
        ymd: formatYmd(dt),
        year: dt.getUTCFullYear(),
        month: dt.getUTCMonth() + 1,
        day: dt.getUTCDate(),
        dow,
        isWeekend: dow === 0 || dow === 6,
        isToday: diffDays(todayUtc, dt) === 0,
      });
    }

    // Build year header spans
    const yearSpans: { year: number; count: number }[] = [];
    for (const d of days) {
      if (!yearSpans.length || yearSpans[yearSpans.length - 1].year !== d.year) {
        yearSpans.push({ year: d.year, count: 1 });
      } else {
        yearSpans[yearSpans.length - 1].count++;
      }
    }

    // Build month or day header cells
    let unitCellsHtml = '';
    if (scale === 'month') {
      const months: { key: string; month: number; count: number }[] = [];
      for (const d of days) {
        const key = `${d.year}-${d.month}`;
        if (!months.length || months[months.length - 1].key !== key) {
          months.push({ key, month: d.month, count: 1 });
        } else {
          months[months.length - 1].count++;
        }
      }
      unitCellsHtml = months.map((m) => `<div class="gantt-unit-cell" style="width:${m.count * dayWidth}px;">${m.month}月</div>`).join('');
    } else {
      unitCellsHtml = days
        .map(
          (d, idx) => `
        <div class="gantt-unit-cell ${d.isWeekend ? 'weekend' : ''} ${d.isToday ? 'today' : ''}" style="width:${dayWidth}px;">
          <span style="font-size:9px;color:#777;">${d.day === 1 || idx === 0 ? `${d.month}月` : '&nbsp;'}</span>
          <span>${scale === 'week' && d.dow !== 1 && d.day !== 1 ? '' : d.day}</span>
        </div>
      `
        )
        .join('');
    }

    // Milestone flags positioned on timeline
    const milestoneFlagsHtml = milestones
      .filter((m: ApiData) => m.release_due_date)
      .map((m: ApiData) => {
        const dt = parseYmd(m.release_due_date);
        if (!dt) return '';
        const off = diffDays(rangeStart, dt);
        if (off < 0 || off >= totalDays) return '';
        return `<div class="gantt-milestone-flag" style="left:${off * dayWidth}px;" title="マイルストーン: ${esc(m.name)} (${esc(m.release_due_date)})"><span class="icon-inline">${ICONS.flag}</span> ${esc(m.name)}</div>`;
      })
      .join('');

    const todayOffset = diffDays(rangeStart, todayUtc);
    const todayLineLeft = todayOffset >= 0 && todayOffset < totalDays ? todayOffset * dayWidth + dayWidth / 2 : -1;

    // Group issues
    const groups = new Map<string, ApiData[]>();
    for (const iss of datedIssues) {
      let gName = 'すべての課題';
      if (grouping === 'project') gName = `${iss.project_name} (${iss.project_key})`;
      else if (grouping === 'assignee') gName = iss.assignee_name || '担当者なし';
      else if (grouping === 'milestone') gName = iss.milestone_name || 'マイルストーンなし';
      else if (grouping === 'category') gName = iss.category_name || 'カテゴリーなし';
      if (!groups.has(gName)) groups.set(gName, []);
      groups.get(gName)!.push(iss);
    }

    const leftRowsParts: string[] = [];
    const rightRowsParts: string[] = [];

    for (const [gName, list] of groups.entries()) {
      const overdueInGroup = list.filter((x) => isOverdue(x.due_date, x.is_closed)).length;
      if (grouping !== 'none') {
        leftRowsParts.push(`
          <div class="gantt-group-row">
            <span>▾ ${esc(gName)} (${list.length})</span>
            ${overdueInGroup > 0 ? `<span style="background:#fdecec;color:#d9383a;font-size:10px;padding:1px 7px;border-radius:10px;font-weight:700;display:inline-flex;align-items:center;gap:3px;">${ICONS.flame} 期限切れ ${overdueInGroup}件</span>` : ''}
          </div>`);
        rightRowsParts.push(`<div class="gantt-group-row" style="width:${timelineWidth}px;"></div>`);
      }

      for (const iss of list) {
        const sDt = parseYmd(iss.start_date) || parseYmd(iss.due_date);
        const eDt = parseYmd(iss.due_date) || parseYmd(iss.start_date);
        const isParent = Number(iss.child_count || 0) > 0;
        const isChild = Boolean(iss.parent_issue_id);
        const overdue = isOverdue(iss.due_date, iss.is_closed);

        let barHtml = '';
        if (sDt && eDt) {
          const box = barBox(sDt, eDt);
          const accentColor = iss.status_color || '#3E63DD';
          const barBg = hexToSoftBg(accentColor, isParent ? 0.55 : 0.48);
          barHtml = `
            <div class="gantt-bar ${isParent ? 'is-parent' : ''}"
                 data-bar-key="${esc(iss.issue_key)}"
                 data-has-start="${iss.start_date ? '1' : '0'}"
                 data-has-due="${iss.due_date ? '1' : '0'}"
                 data-start="${esc(box.startYmd)}"
                 data-end="${esc(box.endYmd)}"
                 style="left:${box.leftPx}px;width:${box.widthPx}px;background:${barBg};border:1px solid ${esc(accentColor)};--bar-accent:${esc(accentColor)};"
                 title="${esc(iss.issue_key)} ${esc(iss.summary)} (${esc(formatDateWithTime(box.startYmd, iss.start_time))} 〜 ${esc(formatDateWithTime(box.endYmd, iss.due_time))}) ドラッグで移動・端ドラッグで期間変更">
              <div class="gantt-bar-handle left" data-resize="left"></div>
              <span class="gantt-bar-label">${esc(iss.issue_key)} ${esc(iss.summary)}</span>
              <div class="gantt-bar-handle right" data-resize="right"></div>
            </div>
          `;
        }

        const items = itemsByIssue.get(iss.id) ?? [];
        const folded = foldedItems.has(iss.id);
        const foldButton = items.length
          ? `<button type="button" class="gantt-item-fold" data-fold-items="${iss.id}" aria-expanded="${!folded}" aria-label="チェックリストの項目を${folded ? '開く' : '畳む'}">${folded ? '▸' : '▾'}</button>`
          : '';
        const foldedCount =
          items.length && folded
            ? ` <span class="subtask-badge" style="margin:0;" title="チェックリストの項目">${ICONS.itemOpen} ${items.length}</span>`
            : '';

        leftRowsParts.push(`
          <div class="gantt-row ${isChild ? 'is-child' : ''}" data-row-key="${esc(iss.issue_key)}">
            <span class="gantt-row-title">
              ${foldButton}<a href="/view/${esc(iss.issue_key)}" data-nav="/view/${esc(iss.issue_key)}" class="gantt-row-link ${isParent ? 'is-parent' : ''}">${esc(iss.summary)}</a>${foldedCount}
            </span>
            <span class="gantt-row-assignee">${iss.assignee_name ? avatarHtml(iss.assignee_name, iss.assignee_color, 'avatar-sm') : ''}</span>
            <span class="pill pill-status gantt-row-status" style="--pill:${safeColor(iss.status_color, '#E5484D')}">${esc(iss.status_name || '')}</span>
            <span class="gantt-row-overdue">${overdue ? flameIconHtml() : ''}</span>
          </div>
        `);

        rightRowsParts.push(`
          <div class="gantt-row ${isChild ? 'is-child' : ''}" style="width:${timelineWidth}px;">
            ${barHtml}
          </div>
        `);

        if (folded) continue;
        for (const item of items) {
          const itemStart = parseYmd(item.start_date) || parseYmd(item.due_date);
          const itemEnd = parseYmd(item.due_date) || parseYmd(item.start_date);
          const done = Boolean(item.checked);
          const itemOverdue = !done && isOverdue(item.due_date, iss.is_closed);
          let itemBarHtml = '';
          if (itemStart && itemEnd) {
            const box = barBox(itemStart, itemEnd);
            const startText = item.start_date ? formatDateWithTime(formatYmd(itemStart), item.start_time) : '未設定';
            const dueText = item.due_date ? formatDateWithTime(formatYmd(itemEnd), item.due_time) : '未設定';
            const period = `${startText} 〜 ${dueText}`;
            itemBarHtml = `
              <div class="gantt-bar gantt-item-bar${done ? ' is-done' : ''}"
                   data-bar-key="${esc(iss.issue_key)}"
                   data-item-id="${Number(item.id)}"
                   data-has-start="${item.start_date ? '1' : '0'}"
                   data-has-due="${item.due_date ? '1' : '0'}"
                   data-start="${esc(box.startYmd)}"
                   data-end="${esc(box.endYmd)}"
                   style="left:${box.leftPx}px;width:${box.widthPx}px;"
                   title="${esc(item.checklist_title)} / ${esc(item.content)} (${esc(period)}) ドラッグで移動・端ドラッグで期間変更">
                <div class="gantt-bar-handle left" data-resize="left"></div>
                <div class="gantt-bar-handle right" data-resize="right"></div>
              </div>`;
          }
          leftRowsParts.push(`
            <div class="gantt-row is-child is-checklist-item${done ? ' is-done' : ''}" data-row-key="${esc(iss.issue_key)}">
              <span class="gantt-row-title">${done ? ICONS.itemDone : ICONS.itemOpen} ${esc(item.content)}</span>
              <span class="gantt-row-assignee">${item.assignee_name ? avatarHtml(item.assignee_name, item.assignee_color, 'avatar-sm') : ''}</span>
              <span class="gantt-row-status-empty"></span>
              <span class="gantt-row-overdue">${itemOverdue ? flameIconHtml() : ''}</span>
            </div>`);
          rightRowsParts.push(`<div class="gantt-row is-child is-checklist-item" style="width:${timelineWidth}px;">${itemBarHtml}</div>`);
        }
      }
    }

    const leftRowsHtml = leftRowsParts.join('');
    const rightRowsHtml = rightRowsParts.join('');

    container.innerHTML = `
      <div class="bl-section-head">
        <button type="button" class="bl-section-title" id="g-toggle-filter">
          <span>${filterOpen ? '⌃' : '⌄'}</span> ${isCrossProject ? 'ガントチャート（プロジェクト横断）' : 'ガントチャート'}
        </button>
      </div>

      <div class="mb-3"${filterOpen ? '' : ' hidden'}>
        ${
          isCrossProject
            ? `<div class="filter-strip mb-2">
                <span class="filter-strip-label">プロジェクト:</span>
                ${state.projects
                  .map(
                    (p) =>
                      `<button type="button" class="bl-chip-green ${selectedProjects.includes(p.project_key) ? 'active' : ''}" data-toggle-proj="${esc(p.project_key)}">${esc(p.name)} (${esc(p.project_key)})</button>`
                  )
                  .join('')}
              </div>`
            : meta
              ? `<div class="issues-filter-grid mb-2">
                  <div class="filter-field">
                    <label for="g-type">種別</label>
                    <select class="form-control" id="g-type"><option value=""></option>${optionsHtml(meta.issueTypes, issueTypeId)}</select>
                  </div>
                  <div class="filter-field">
                    <label for="g-closed">状態</label>
                    <select class="form-control" id="g-closed">
                      <option value="true" ${includeClosed ? 'selected' : ''}>すべて（完了含む）</option>
                      <option value="false" ${!includeClosed ? 'selected' : ''}>完了以外</option>
                    </select>
                  </div>
                  <div class="filter-field">
                    <label for="g-cat">カテゴリー</label>
                    <select class="form-control" id="g-cat"><option value=""></option>${optionsHtml(meta.categories, categoryId)}</select>
                  </div>
                  <div class="filter-field">
                    <label for="g-ms">マイルストーン</label>
                    <select class="form-control" id="g-ms"><option value=""></option>${optionsHtml(meta.milestones, milestoneId)}</select>
                  </div>
                  <div class="filter-field">
                    <label for="g-assignee">担当者</label>
                    <div class="assignee-filter-wrap">
                      <select class="form-control" id="g-assignee"><option value=""></option>${optionsHtml(meta.filterPeople?.assignee ?? meta.members, assigneeId)}</select>
                      <button type="button" class="btn-circle ${String(assigneeId) === String(state.user?.id) ? 'active' : ''}" id="g-assignee-me" data-needs="member" title="自分が担当">${ICONS.me}</button>
                    </div>
                  </div>
                </div>`
              : ''
        }

        <div class="gantt-toolbar">
          <div class="gantt-toolbar-controls">
            <div class="filter-field">
              <label for="g-start-date">開始日</label>
              <input class="form-control gantt-date-input" type="date" id="g-start-date" value="${esc(formatYmd(rangeStart))}" />
            </div>
            <button type="button" class="btn btn-sm gantt-today-btn" id="g-today">今日</button>
            <div class="gantt-nav-group">
              <button type="button" class="btn gantt-nav-btn" id="g-prev" title="前へ" aria-label="前へ">‹</button>
              <button type="button" class="btn gantt-nav-btn" id="g-next" title="次へ" aria-label="次へ">›</button>
            </div>
            <div class="filter-field">
              <label for="g-scale">スケール</label>
              <select class="form-control gantt-scale-select" id="g-scale">
                <option value="day" ${scale === 'day' ? 'selected' : ''}>日</option>
                <option value="week" ${scale === 'week' ? 'selected' : ''}>週</option>
                <option value="month" ${scale === 'month' ? 'selected' : ''}>月</option>
              </select>
            </div>
            <div class="filter-field">
              <label for="g-group">グルーピング</label>
              <select class="form-control gantt-group-select" id="g-group">
                <option value="none" ${grouping === 'none' ? 'selected' : ''}>なし</option>
                ${isCrossProject ? `<option value="project" ${grouping === 'project' ? 'selected' : ''}>プロジェクト</option>` : ''}
                <option value="assignee" ${grouping === 'assignee' ? 'selected' : ''}>担当者</option>
                <option value="milestone" ${grouping === 'milestone' ? 'selected' : ''}>マイルストーン</option>
                <option value="category" ${grouping === 'category' ? 'selected' : ''}>カテゴリー</option>
              </select>
            </div>
            ${
              checklistItems.length > 0 || !showItems
                ? `<div class="filter-field">
                    <label for="g-items">チェックリスト</label>
                    <select class="form-control gantt-group-select" id="g-items">
                      <option value="show" ${showItems ? 'selected' : ''}>表示</option>
                      <option value="hide" ${showItems ? '' : 'selected'}>非表示</option>
                    </select>
                  </div>`
                : ''
            }
          </div>

          <div class="gantt-toolbar-actions">
            <button type="button" class="btn-pill" id="g-undated-btn">${ICONS.issues} 開始・期限日が未設定の課題 ${data.undatedCount || 0}件</button>
          </div>
        </div>
      </div>

      ${data.truncated ? `<div class="text-sm" style="background:#fff9db;border:1px solid #ead88b;border-radius:4px;padding:8px 12px;margin-bottom:8px;color:#5c4d00;">表示できる課題の上限 (${datedIssues.length}件) を超えています。絞り込み条件を追加してください。</div>` : ''}
      ${data.checklistItemsTruncated ? '<div class="text-sm" style="background:#fff9db;border:1px solid #ead88b;border-radius:4px;padding:8px 12px;margin-bottom:8px;color:#5c4d00;">表示できるチェックリストの項目の上限（1,000 件）を超えています。絞り込み条件を追加してください。</div>' : ''}
      ${
        datedIssues.length === 0
          ? `<div style="background:#fff9db;border:1px solid #ead88b;border-radius:4px;padding:18px 22px;color:#5c4d00;font-size:13px;">
              <strong>ⓘ 開始日または期限日が設定された課題が見つかりませんでした。</strong>
              <ul style="margin:8px 0 0;padding-left:20px;line-height:1.7;">
                <li>課題に開始日や期限日を設定するとガントチャートにバーが表示されます。</li>
                <li>右上の「開始・期限日が未設定の課題 (${data.undatedCount || 0}件)」から未設定の課題を確認できます。</li>
              </ul>
            </div>`
          : `<div class="issues-split-wrap">
              <div class="gantt-container">
                <div class="gantt-left ${hideLeft ? 'hidden' : ''}">
                  <div class="gantt-top-bar">
                    <button type="button" id="g-toggle-left" style="background:none;border:none;color:#555;font-size:12px;font-weight:600;cursor:pointer;">⇤ 隠す</button>
                    ${projectKey ? `<a href="/projects/${esc(projectKey)}/add" data-nav="/projects/${esc(projectKey)}/add" class="btn btn-dark btn-xs" data-needs="member">+ 課題の追加</a>` : ''}
                  </div>
                  <div class="gantt-sub-header">
                    <span style="flex:1;">件名</span>
                    <span style="width:36px;text-align:center;">担当者</span>
                    <span style="width:78px;text-align:center;">状態</span>
                    <span style="width:16px;"></span>
                  </div>
                  ${leftRowsHtml}
                </div>
                <div class="gantt-right">
                  ${hideLeft ? `<button type="button" id="g-show-left" class="btn btn-xs" style="position:absolute;top:5px;left:6px;z-index:10;">⇥ 一覧を表示</button>` : ''}
                  <div class="gantt-timeline-head" style="width:${timelineWidth}px;">
                    <div class="gantt-year-row">
                      ${yearSpans.map((y) => `<div class="gantt-year-cell" style="width:${y.count * dayWidth}px;">${y.year}年</div>`).join('')}
                    </div>
                    <div class="gantt-unit-row">
                      ${milestoneFlagsHtml}
                      ${unitCellsHtml}
                    </div>
                  </div>
                  <div style="position:relative;">
                    ${todayLineLeft >= 0 ? `<div class="gantt-today-line" style="left:${todayLineLeft}px;"></div>` : ''}
                    ${rightRowsHtml}
                  </div>
                </div>
              </div>
              <div id="gantt-sidepanel-host" class="split-sidepanel-host"></div>
            </div>`
      }
    `;

    // Bind controls
    container.querySelector<HTMLElement>('#g-toggle-filter')!.onclick = () => {
      filterOpen = !filterOpen;
      void load();
    };
    container.querySelector<HTMLInputElement>('#g-start-date')!.onchange = (e: Event) => {
      const parsed = parseYmd((e.target as HTMLInputElement).value);
      if (parsed) {
        rangeStart = parsed;
        void load();
      }
    };
    container.querySelector<HTMLElement>('#g-prev')!.onclick = () => {
      rangeStart = addDaysDate(rangeStart, scale === 'month' ? -30 : -14);
      void load();
    };
    container.querySelector<HTMLElement>('#g-next')!.onclick = () => {
      rangeStart = addDaysDate(rangeStart, scale === 'month' ? 30 : 14);
      void load();
    };
    container.querySelector<HTMLElement>('#g-today')!.onclick = () => {
      rangeStart = addDaysDate(todayUtc, -10);
      void load();
    };
    container.querySelector<HTMLSelectElement>('#g-scale')!.onchange = (e: Event) => {
      scale = (e.target as HTMLSelectElement).value;
      void load();
    };
    container.querySelector<HTMLSelectElement>('#g-group')!.onchange = (e: Event) => {
      grouping = (e.target as HTMLSelectElement).value;
      void load();
    };
    container.querySelector<HTMLElement>('#g-undated-btn')!.onclick = () => openUndatedModal(undatedIssues, data.undatedCount || 0);

    const bindOpt = (sel: string, setter: (v: string) => void) => {
      const el = container.querySelector<HTMLSelectElement>(sel);
      if (el)
        el.onchange = (e: Event) => {
          setter((e.target as HTMLSelectElement).value);
          void load();
        };
    };
    bindOpt('#g-type', (v: string) => {
      issueTypeId = v;
    });
    bindOpt('#g-closed', (v: string) => {
      includeClosed = v === 'true';
    });
    bindOpt('#g-cat', (v: string) => {
      categoryId = v;
    });
    bindOpt('#g-ms', (v: string) => {
      milestoneId = v;
    });
    bindOpt('#g-assignee', (v: string) => {
      assigneeId = v;
    });
    bindOpt('#g-items', (v: string) => {
      showItems = v === 'show';
    });

    const left = container.querySelector<HTMLElement>('.gantt-left');
    if (left) {
      left.onclick = (e: MouseEvent) => {
        const button = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-fold-items]');
        if (!button) return;
        const id = Number(button.dataset.foldItems);
        if (foldedItems.has(id)) foldedItems.delete(id);
        else foldedItems.add(id);
        render(data, true);
        // The redraw replaced the button. The one in its place takes the focus, so Enter opens what Enter folded.
        container.querySelector<HTMLElement>(`[data-fold-items="${id}"]`)?.focus();
      };
    }

    const meBtn = container.querySelector<HTMLElement>('#g-assignee-me');
    if (meBtn) {
      meBtn.onclick = () => {
        const myId = String(state.user?.id || '');
        assigneeId = String(assigneeId) === myId ? '' : myId;
        void load();
      };
    }

    const hideBtn = container.querySelector<HTMLElement>('#g-toggle-left');
    if (hideBtn)
      hideBtn.onclick = () => {
        hideLeft = true;
        void load();
      };
    const showBtn = container.querySelector<HTMLElement>('#g-show-left');
    if (showBtn)
      showBtn.onclick = () => {
        hideLeft = false;
        void load();
      };

    container.querySelectorAll<HTMLElement>('[data-toggle-proj]').forEach((b) => {
      b.onclick = () => {
        const key = b.dataset.toggleProj!;
        if (selectedProjects.includes(key)) selectedProjects = selectedProjects.filter((k) => k !== key);
        else selectedProjects.push(key);
        void load();
      };
    });

    container.querySelectorAll<HTMLElement>('.gantt-row[data-row-key]').forEach((row) => {
      row.onclick = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('a') || target?.closest('[data-fold-items]')) return;
        void loadSidePanel(row.dataset.rowKey!);
      };
    });

    // Interactive Drag-to-Move & Edge-Resize on Gantt Bars (delegated on the timeline container)
    const right = container.querySelector<HTMLElement>('.gantt-right');
    if (right) {
      right.onmousedown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        const bar = target?.closest<HTMLElement>('.gantt-bar');
        if (!bar || saving.has(barId(bar))) return;
        e.preventDefault();
        const resizeMode = target?.dataset.resize || 'move';
        const startX = e.clientX;
        const origLeft = parseFloat(bar.style.left) || 0;
        const origWidth = parseFloat(bar.style.width) || dayWidth;
        const restoreBar = () => {
          bar.style.left = `${origLeft}px`;
          bar.style.width = `${origWidth}px`;
        };
        const origStartDt = parseYmd(bar.dataset.start)!;
        const origEndDt = parseYmd(bar.dataset.end)!;
        let moved = false;

        const onMove = (ev: MouseEvent) => {
          if (isShareLink()) return;
          const dx = ev.clientX - startX;
          if (Math.abs(dx) > 3) moved = true;
          const deltaDays = Math.round(dx / dayWidth);
          if (resizeMode === 'move') {
            bar.style.left = `${origLeft + deltaDays * dayWidth}px`;
          } else if (resizeMode === 'right') {
            bar.style.width = `${Math.max(dayWidth, origWidth + deltaDays * dayWidth)}px`;
          } else if (resizeMode === 'left') {
            const clamped = Math.min(deltaDays * dayWidth, origWidth - dayWidth);
            bar.style.left = `${origLeft + clamped}px`;
            bar.style.width = `${origWidth - clamped}px`;
          }
        };

        const onUp = async (ev: MouseEvent) => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
          if (!moved) {
            await loadSidePanel(bar.dataset.barKey!);
            return;
          }
          const deltaDays = Math.round((ev.clientX - startX) / dayWidth);
          if (deltaDays === 0) {
            restoreBar();
            return;
          }

          let newStart = origStartDt;
          let newEnd = origEndDt;
          if (resizeMode === 'move') {
            newStart = addDaysDate(origStartDt, deltaDays);
            newEnd = addDaysDate(origEndDt, deltaDays);
          } else if (resizeMode === 'right') {
            newEnd = addDaysDate(origEndDt, deltaDays);
            if (newEnd < newStart) newEnd = newStart;
          } else if (resizeMode === 'left') {
            newStart = addDaysDate(origStartDt, deltaDays);
            if (newStart > newEnd) newStart = newEnd;
          }

          if (newStart.getTime() === origStartDt.getTime() && newEnd.getTime() === origEndDt.getTime()) {
            restoreBar();
            return;
          }

          const hasStart = bar.dataset.hasStart !== '0';
          const hasDue = bar.dataset.hasDue !== '0';
          // Preserve a missing endpoint on a whole-bar move so a start- or due-only record does not gain the other date.
          const body =
            resizeMode === 'move'
              ? {
                  ...(hasStart ? { start_date: formatYmd(newStart) } : {}),
                  ...(hasDue ? { due_date: formatYmd(newEnd) } : {}),
                }
              : { start_date: formatYmd(newStart), due_date: formatYmd(newEnd) };
          const issuePath = `/api/issues/${encodeURIComponent(bar.dataset.barKey!)}`;
          // An item's bar moves only the item's dates; its times are left untouched.
          const itemId = bar.dataset.itemId;
          const scheduled = itemId
            ? data.checklistItems?.find((item: ApiData) => String(item.id) === itemId)
            : data.issues?.find((issue: ApiData) => issue.issue_key === bar.dataset.barKey);
          if (reversedTimes({ ...scheduled, ...body })) {
            restoreBar();
            toast(INVALID_TIME_RANGE, 'error');
            return;
          }
          const id = barId(bar);
          saving.add(id);
          try {
            await api(itemId ? `${issuePath}/checklist-items/${encodeURIComponent(itemId)}` : issuePath, {
              method: 'PATCH',
              body,
            });
            // A read that answered meanwhile may hold what another session set after this save, so it is left as read.
            if (scheduled && drawn === data) Object.assign(scheduled, body);
            toast(
              `${bar.dataset.barKey}${itemId ? ' のチェックリストの項目' : ''} の日程を更新しました (${body.start_date || '未設定'} 〜 ${body.due_date || '未設定'})`
            );
          } catch (err) {
            toast((err as Error).message, 'error');
          } finally {
            saving.delete(id);
          }
          // Saved or refused, the bar is drawn again from the data, also when a redraw has replaced it meanwhile.
          render(drawn, true);
          void load().catch((reloadErr) => console.warn('Failed to reload gantt:', reloadErr));
        };

        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
      };
    }

    // Reattach the sidepanel host before restoring scrollLeft so the desktop layout width does not clamp scroll.
    if (keptPanelHost) container.querySelector('#gantt-sidepanel-host')?.replaceWith(keptPanelHost);
    else if (sideIssueKey) void loadSidePanel(sideIssueKey);
    if (refold && right) right.scrollLeft = keptScroll;
  }

  await load();
}
