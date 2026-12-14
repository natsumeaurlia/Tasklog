import {
  api,
  state,
  esc,
  safeColor,
  toast,
  refreshView,
  navigate,
  ICONS,
  formatDateWithTime,
  isOverdue,
  flameIconHtml,
  optionsHtml,
  isShareLink,
  categoryNamesHtml,
  type ApiData,
  type ApiError,
} from '../api.ts';
import { attachImeGuard, isImeComposing } from '../ime.ts';
import { renderAvatarStackHtml, renderBallMiniHtml, renderReviewerMiniHtml } from './assignee-ui.ts';
import { checklistBadgeHtml, hasChecklistItems } from './checklist-rows.ts';

const PAGE_SIZE = 500;

export async function renderBoard(container: HTMLElement, projectKey: string) {
  const meta = state.projectMeta;
  const filter: Record<string, string> = { issueTypeId: '', categoryId: '', milestoneId: '', assigneeId: '' };
  let filterVisible = true;
  let draggedIssueKey: string | null = null;

  async function load() {
    const q = new URLSearchParams({ limit: String(PAGE_SIZE) });
    Object.entries(filter).forEach(([k, v]) => {
      if (v) q.set(k, v);
    });
    // Every matching issue gets a card, so the list is read page by page until its total.
    const data: { issues: ApiData[] } = { issues: [] };
    for (let total = Infinity; data.issues.length < total;) {
      q.set('offset', String(data.issues.length));
      const page = await api(`/api/projects/${encodeURIComponent(projectKey)}/issues?${q.toString()}`);
      data.issues.push(...page.issues);
      total = page.issues.length === 0 ? data.issues.length : page.total;
    }

    const columns: ApiData[] = meta.statuses.filter((s: ApiData) => !s.hidden_on_board);
    const hiddenStatusIds = new Set(meta.statuses.filter((s: ApiData) => s.hidden_on_board).map((s: ApiData) => String(s.id)));
    const byStatus: Partial<Record<string, ApiData[]>> = {};
    for (const s of columns) byStatus[s.id] = [];
    // An issue whose status has no column goes to the first one.
    for (const i of data.issues) {
      if (hiddenStatusIds.has(String(i.status_id))) continue;
      (byStatus[i.status_id] || byStatus[columns[0]?.id])?.push(i);
    }

    container.innerHTML = `
      <div class="bl-section-head">
        <div class="flex items-center gap-3">
          <h2 class="bl-section-h2">ボード</h2>
          <button type="button" class="btn-pill" id="board-toggle-filter">${ICONS.filterPlus} ${filterVisible ? 'フィルタを隠す' : 'フィルタを表示'}</button>
        </div>
      </div>

      <div class="board-filter-grid mb-3" style="${filterVisible ? '' : 'display:none;'}">
        <div class="filter-field">
          <label for="b-type">種別</label>
          <select class="form-control" id="b-type"><option value=""></option>${optionsHtml(meta.issueTypes, filter.issueTypeId)}</select>
        </div>
        <div class="filter-field">
          <label for="b-cat">カテゴリー</label>
          <select class="form-control" id="b-cat"><option value=""></option>${optionsHtml(meta.categories, filter.categoryId)}</select>
        </div>
        <div class="filter-field">
          <label for="b-ms">マイルストーン</label>
          <select class="form-control" id="b-ms"><option value=""></option>${optionsHtml(meta.milestones, filter.milestoneId)}</select>
        </div>
        <div class="filter-field">
          <label for="b-assignee">担当者</label>
          <div class="assignee-filter-wrap">
            <select class="form-control" id="b-assignee"><option value=""></option>${optionsHtml(meta.filterPeople?.assignee ?? meta.members, filter.assigneeId)}</select>
            <button type="button" class="btn-circle ${String(filter.assigneeId) === String(state.user?.id) ? 'active' : ''}" id="b-assignee-me" data-needs="member" title="自分が担当">${ICONS.me}</button>
          </div>
        </div>
      </div>

      <div class="board-columns">
        ${
          columns.length
            ? columns
                .map((s: ApiData) => {
                  const cards = byStatus[s.id] || [];
                  return `
              <div class="board-col" data-status-id="${s.id}">
                <div class="board-col-header">
                  <div class="flex items-center gap-2">
                    <span class="status-dot" style="background:${safeColor(s.color, '#3E63DD')}"></span>
                    <span>${esc(s.name)}</span>
                    <span class="board-count-pill">${cards.length}</span>
                  </div>
                  <div class="flex items-center gap-1">
                    <button type="button" class="icon-btn" style="width:26px;height:26px;" data-needs="member" data-quick-add-st="${s.id}" title="この列に課題をクイック追加">${ICONS.plus}</button>
                  </div>
                </div>
                <div class="board-col-body" data-drop-status="${s.id}">
                  <div id="quick-add-host-${s.id}"></div>
                  ${
                    cards.length
                      ? cards
                          .map((i) => {
                            const overdue = isOverdue(i.due_date, s.is_closed);
                            const hasChildren = Number(i.child_count || 0) > 0;
                            const doneCh = Number(i.child_closed_count || 0);
                            const childBadge = hasChildren
                              ? `<span class="subtask-badge" style="margin:0;">${ICONS.subtask} ${doneCh}/${i.child_count}</span>`
                              : '';
                            const badges = hasChecklistItems(i)
                              ? `<div class="flex items-center gap-1">${childBadge}${checklistBadgeHtml(i, 'margin:0;')}</div>`
                              : childBadge;
                            return `
                        <div class="board-card" draggable="${!isShareLink()}" data-issue-key="${esc(i.issue_key)}">
                          <div class="flex justify-between items-center" style="margin-bottom:6px;">
                            <div class="flex items-center gap-2">
                              <span class="pill pill-type-board" style="--pill:${safeColor(i.issue_type_color, '#1C7ED6')}">${esc(i.issue_type_name || 'タスク')}</span>
                              <span style="font-size:12px;font-weight:400;color:var(--link);">${esc(i.issue_key)}</span>
                            </div>
                          </div>
                          <div style="font-size:13px;color:#222;margin-bottom:8px;line-height:1.45;">${esc(i.summary)}</div>
                          ${(i.categories?.length ?? 0) > 1 ? `<div class="text-xs text-muted" style="margin-bottom:8px;">${categoryNamesHtml(i)}</div>` : i.category_name ? `<div style="margin-bottom:6px;"><span class="pill pill-cat-board" style="--pill:${safeColor(i.category_color, '#687076')}">${esc(i.category_name)}</span></div>` : ''}
                          <div class="flex justify-between items-center">
                            <div class="flex items-center gap-2">
                              ${renderAvatarStackHtml(i, { maxVisible: 3, showName: false })}
                              ${i.due_date ? `<span class="text-xs ${overdue ? 'due-overdue' : 'text-muted'}">${esc(formatDateWithTime(i.due_date, i.due_time))}${overdue ? flameIconHtml() : ''}</span>` : ''}
                            </div>
                            ${badges}
                          </div>
                          ${
                            i.ball_holder_id || (i.reviewers && i.reviewers.length > 0)
                              ? `<div class="board-card-people-meta">${renderBallMiniHtml(i)}${renderReviewerMiniHtml(i)}</div>`
                              : ''
                          }
                        </div>
                      `;
                          })
                          .join('')
                      : '<div class="text-xs text-muted" style="text-align:center;padding:24px 8px;">ここに課題をドラッグ＆ドロップ</div>'
                  }
                </div>
              </div>
            `;
                })
                .join('')
            : '<div class="card" style="width:100%;"><div class="empty-state">ボードに表示する状態がありません（プロジェクト設定 → 状態から変更できます）</div></div>'
        }
      </div>
    `;

    container.querySelector<HTMLElement>('#board-toggle-filter')!.onclick = () => {
      filterVisible = !filterVisible;
      void load();
    };
    container.querySelector<HTMLElement>('#b-type')!.onchange = (e: Event) => {
      filter.issueTypeId = (e.target as HTMLSelectElement).value;
      void load();
    };
    container.querySelector<HTMLElement>('#b-cat')!.onchange = (e: Event) => {
      filter.categoryId = (e.target as HTMLSelectElement).value;
      void load();
    };
    container.querySelector<HTMLElement>('#b-ms')!.onchange = (e: Event) => {
      filter.milestoneId = (e.target as HTMLSelectElement).value;
      void load();
    };
    container.querySelector<HTMLElement>('#b-assignee')!.onchange = (e: Event) => {
      filter.assigneeId = (e.target as HTMLSelectElement).value;
      void load();
    };
    container.querySelector<HTMLElement>('#b-assignee-me')!.onclick = () => {
      const myId = String(state.user?.id || '');
      filter.assigneeId = String(filter.assigneeId) === myId ? '' : myId;
      void load();
    };

    // Quick inline add card inside status column
    container.querySelectorAll<HTMLElement>('[data-quick-add-st]').forEach((btn) => {
      btn.onclick = () => {
        const stId = Number(btn.dataset.quickAddSt);
        const host = container.querySelector<HTMLElement>(`#quick-add-host-${stId}`)!;
        host.innerHTML = `
          <form class="board-card" style="border-color:var(--brand-primary);" id="qa-form-${stId}">
            <input class="form-control mb-2" name="summary" required placeholder="課題の件名を入力..." autofocus style="height:30px;font-size:12px;" />
            <div class="flex justify-between">
              <button type="button" class="btn btn-xs" id="qa-cancel-${stId}">キャンセル</button>
              <button type="submit" class="btn btn-primary btn-xs">追加</button>
            </div>
          </form>
        `;
        const qaForm = host.querySelector<HTMLFormElement>(`#qa-form-${stId}`)!;
        const qaInput = qaForm.querySelector<HTMLInputElement>('input[name="summary"]')!;
        attachImeGuard(qaForm);
        qaInput.onkeydown = (e: KeyboardEvent) => {
          if (isImeComposing(e)) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            host.innerHTML = '';
          }
        };
        host.querySelector<HTMLElement>(`#qa-cancel-${stId}`)!.onclick = () => {
          host.innerHTML = '';
        };
        qaForm.onsubmit = async (e: SubmitEvent) => {
          e.preventDefault();
          const summary = (e.target as HTMLFormElement).summary.value.trim();
          if (!summary) return;
          await api(`/api/projects/${encodeURIComponent(projectKey)}/issues`, {
            method: 'POST',
            body: { summary, status_id: stId },
          });
          qaForm.remove();
          toast('課題を追加しました');
          await refreshView(load);
        };
      };
    });

    // Drag & drop
    container.querySelectorAll<HTMLElement>('.board-card[data-issue-key]').forEach((card) => {
      card.onclick = () => navigate(`/view/${card.dataset.issueKey}`);
      card.ondragstart = (e: DragEvent) => {
        draggedIssueKey = card.dataset.issueKey!;
        card.classList.add('dragging');
        e.dataTransfer!.effectAllowed = 'move';
      };
      card.ondragend = () => {
        card.classList.remove('dragging');
        draggedIssueKey = null;
      };
    });

    container.querySelectorAll<HTMLElement>('[data-drop-status]').forEach((zone) => {
      zone.ondragover = (e: DragEvent) => {
        e.preventDefault();
        zone.classList.add('drag-over');
      };
      zone.ondragleave = () => zone.classList.remove('drag-over');
      zone.ondrop = async (e: DragEvent) => {
        e.preventDefault();
        zone.classList.remove('drag-over');
        const key = draggedIssueKey;
        draggedIssueKey = null;
        const nextStatusId = Number(zone.dataset.dropStatus);
        if (!key || !nextStatusId) return;
        try {
          await api(`/api/issues/${encodeURIComponent(key)}`, {
            method: 'PATCH',
            body: { status_id: nextStatusId },
          });
        } catch (err) {
          toast((err as ApiError).message, 'error');
          return;
        }
        toast(`${key} の状態を更新しました`);
        await refreshView(load);
      };
    });
  }

  await load();
}
