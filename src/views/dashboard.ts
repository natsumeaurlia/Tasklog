import { mountPersonalWork } from './personal-work.ts';
import { commentSnippet } from './comment-snippet.ts';
import {
  api,
  state,
  esc,
  safeColor,
  toast,
  openModal,
  navigate,
  ICONS,
  bindStarButtons,
  toggleAnchoredMenu,
  priorityIconHtml,
  avatarHtml,
  activityVerbParts,
  formatDateHeaderJa,
  formatRelativeTimeJa,
  formatMonthDayJa,
  isOverdue,
  flameIconHtml,
  type ApiData,
  type ApiError,
} from '../api.ts';
import { renderAvatarStackHtml, renderBallMiniHtml, renderReviewerMiniHtml } from './assignee-ui.ts';
import { DASHBOARD_PAGE_SIZE, dashboardIssueMatcher } from '../../spec/dashboard.ts';

/**
 * Starts a visit to an activity feed: returns when the user last opened it in this browser, as `YYYY-MM-DD HH:MM:SS`
 * UTC like `created_at`, or null on a first visit, and records the current time for the next visit.
 */
export function startFeedVisit(feed: string): string | null {
  const key = `tasklog.activitySeen.${state.user?.id ?? ''}.${feed}`;
  const previous = localStorage.getItem(key);
  localStorage.setItem(key, new Date().toISOString().replace('T', ' ').slice(0, 19));
  return previous;
}

/** Who an activity names when it has no user: GitHub for what a GitHub webhook did, otherwise someone no longer known. */
function actorName(a: ApiData): string {
  if (a.user_name) return a.user_name;
  return [12, 18, 19].includes(a.type) || a.content?.via === 'github' ? 'GitHub' : '不明なユーザー';
}

/** `newSince`: activities after it are highlighted as new to the user (see `startFeedVisit`). */
export function renderActivityList(activities: ApiData[] | null | undefined, newSince: string | null = null): string {
  if (!activities || activities.length === 0) {
    return '<div class="empty-state">最近の更新はまだありません</div>';
  }
  const byDate = new Map<string, ApiData[]>();
  for (const a of activities) {
    const day = (a.created_at || '').slice(0, 10);
    const sameDay = byDate.get(day);
    if (sameDay) sameDay.push(a);
    else byDate.set(day, [a]);
  }

  return [...byDate]
    .map(([day, list]) => {
      const itemsHtml = list
        .map((a) => {
          const c = a.content || {};
          const verb = activityVerbParts(a.type);
          const isNew = newSince !== null && a.created_at > newSince;
          const actor = actorName(a);

          let targetHtml = '';
          if (a.issue_key) {
            targetHtml = `
              <a href="/view/${esc(a.issue_key)}" data-nav="/view/${esc(a.issue_key)}" class="issue-key-link">${esc(a.issue_key)}</a>
              <a href="/view/${esc(a.issue_key)}" data-nav="/view/${esc(a.issue_key)}" class="issue-summary-link">${esc(a.issue_summary || c.summary || '')}</a>
            `;
          } else if (a.wiki_name) {
            targetHtml = `<a href="/projects/${esc(a.project_key)}/wiki?page=${encodeURIComponent(a.wiki_name)}" data-nav="/projects/${esc(a.project_key)}/wiki?page=${encodeURIComponent(a.wiki_name)}" class="issue-summary-link">${esc(a.wiki_name)}</a>`;
          } else if (c.repo) {
            targetHtml = `<span style="font-weight:600;">${esc(c.repo)}</span> - ${esc(c.message || c.title || '')}`;
          } else if (c.filename) {
            targetHtml = `<span>ファイル: <strong>${esc(c.filename)}</strong></span>`;
          } else if (c.issue_key) {
            targetHtml = `<span class="issue-key-link">${esc(c.issue_key)}</span> <span>${esc(c.summary || '')}</span>`;
          }

          let snippetParts: string[] = [];
          if (Array.isArray(c.change_log) && c.change_log.length > 0) {
            snippetParts.push(`[ ${c.change_log.map((ch: ApiData) => `${ch.label}: ${ch.new}`).join(' / ')} ]`);
          }
          if (c.comment) snippetParts.push(commentSnippet(String(c.comment)));
          const snippetHtml = snippetParts.length ? `<div class="activity-snippet">${esc(snippetParts.join('\n'))}</div>` : '';

          return `
            <div class="activity-item ${isNew ? 'is-recent' : ''}"${isNew ? ' title="前回の表示以降の更新"' : ''}>
              ${avatarHtml(actor, a.user_color || '#4655C4', 'avatar-lg')}
              <div class="activity-body">
                <div class="activity-meta">
                  <div class="activity-sentence">
                    <strong>${esc(actor)}</strong>
                    <span>さんが ${verb.noun}</span>
                    <span class="pill pill-action" style="background:${verb.color}">${verb.label}</span>
                  </div>
                  <span class="activity-time">${esc(formatRelativeTimeJa(a.created_at))}</span>
                </div>
                <div class="activity-target">${targetHtml}</div>
                ${snippetHtml}
                <div class="activity-footer-actions">
                  ${
                    a.issue_key
                      ? `<a href="/view/${esc(a.issue_key)}" data-nav="/view/${esc(a.issue_key)}" class="btn-circle" style="width:26px;height:26px;" title="コメントを見る">${ICONS.comment}</a>`
                      : ''
                  }
                  <button type="button" class="star-btn ${a.star_count > 0 ? 'starred' : ''}" data-star-type="activity" data-needs="member" data-star-id="${a.id}" title="スターを付ける">
                    ${a.star_count > 0 ? ICONS.starFilled : ICONS.star} <span>${a.star_count || 0}</span>
                  </button>
                </div>
              </div>
            </div>
          `;
        })
        .join('');
      return `<div class="activity-date-group">${esc(formatDateHeaderJa(day))}</div>${itemsHtml}`;
    })
    .join('');
}

export function openNewProjectModal(onCreated?: (project: ApiData) => void): void {
  openModal(
    'プロジェクトの追加',
    `
      <form id="new-proj-form">
        <div class="form-group">
          <label class="form-label">プロジェクト名 *</label>
          <input class="form-control" name="name" required autofocus placeholder="例: 新規プロダクト開発" />
        </div>
        <div class="form-group">
          <label class="form-label">プロジェクトキー *（半角英大文字・数字・アンダースコア）</label>
          <input class="form-control" name="project_key" required placeholder="例: PROD" style="text-transform:uppercase" />
        </div>
        <div class="form-group">
          <label class="form-label">説明</label>
          <textarea class="form-control" name="description" style="min-height:68px" placeholder="プロジェクトの概要"></textarea>
        </div>
        <div class="flex gap-3">
          <div class="form-group" style="flex:1;">
            <label class="form-label">サイドバーテーマ</label>
            <select class="form-control" name="theme">
              ${state.themes.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">アイコンカラー</label>
            <input type="color" name="icon_color" value="#4655C4" style="width:54px;height:34px;border:1px solid #ccc;border-radius:4px;" />
          </div>
        </div>
        <div class="modal-footer" style="padding:12px 0 0;border:none;">
          <button type="button" class="btn" id="cancel-proj-btn">キャンセル</button>
          <button type="submit" class="btn btn-primary">追加</button>
        </div>
      </form>
    `,
    (box, close) => {
      box.querySelector<HTMLElement>('#cancel-proj-btn')!.onclick = close;
      box.querySelector<HTMLFormElement>('#new-proj-form')!.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const fd = new FormData(e.target as HTMLFormElement);
        try {
          const res = await api('/api/projects', {
            method: 'POST',
            body: Object.fromEntries(fd.entries()),
          });
          toast(`プロジェクト「${res.project.name}」を作成しました`);
          close();
          if (onCreated) onCreated(res.project);
        } catch (err) {
          toast((err as ApiError).message, 'error');
        }
      };
    }
  );
}

export const ACT_FILTER_LABELS: Record<string, string> = {
  all: 'すべて',
  issue: '課題のみ',
  comment: 'コメントのみ',
  wiki: 'Wikiのみ',
  file: 'ファイルのみ',
  git: 'Gitのみ',
};

export function bindActivityFilterMenu(btn: HTMLElement, currentFilter: string, onSelect: (nextFilter: string) => void): void {
  btn.onclick = (e: MouseEvent) => {
    const menu = toggleAnchoredMenu(
      e,
      `<div class="dropdown-header"><span>更新フィルタ</span></div>
      ${Object.entries(ACT_FILTER_LABELS)
        .map(
          ([k, lbl]) =>
            `<div class="dropdown-item" data-act-f="${k}" style="${currentFilter === k ? 'font-weight:700;color:var(--link);' : ''}">${currentFilter === k ? `<span class="dd-icon">${ICONS.check}</span>` : ''}${esc(lbl)}</div>`
        )
        .join('')}`
    );
    if (!menu) return;
    menu.querySelectorAll<HTMLElement>('[data-act-f]').forEach((item) => {
      item.onclick = () => {
        menu.remove();
        onSelect(item.dataset.actF!);
      };
    });
  };
}

export async function renderDashboard(container: HTMLElement) {
  let myFilter = 'assigned';
  let dueFilter = 'all';
  let activityFilter = 'all';
  let projOpen = true;
  let myIssuesOpen = true;
  let actOpen = true;
  let showAllProjects = false;
  let projSearchOpen = false;
  let projSearchQ = '';
  let mySearchOpen = false;
  let mySearchQ = '';
  let loadVersion = 0;
  let searchVersion = 0;
  let searchTimer: number | undefined;
  const newSince = startFeedVisit('dashboard');
  let work: HTMLElement | undefined;
  let data: ApiData;

  function renderProjects() {
    const filteredProjs = projSearchQ
      ? data.projects.filter((p: ApiData) => (p.name + ' ' + p.project_key).toLowerCase().includes(projSearchQ.toLowerCase()))
      : data.projects;
    const visibleProjs = showAllProjects ? filteredProjs : filteredProjs.slice(0, 5);

    const projRows = visibleProjs.length
      ? visibleProjs
          .map(
            (p: ApiData) => `
        <div class="project-list-row">
          <div class="project-row-main">
            <a href="/projects/${esc(p.project_key)}" data-nav="/projects/${esc(p.project_key)}" class="proj-icon proj-icon-lg" style="background:${safeColor(p.icon_color)};text-decoration:none;">
              ${esc(p.project_key.slice(0, 2))}
            </a>
            <div style="min-width:0;flex:1;">
              <a href="/projects/${esc(p.project_key)}" data-nav="/projects/${esc(p.project_key)}" class="project-row-name">${esc(p.name)}</a>
              <span class="project-row-key">${esc(p.project_key)}</span>
              <div class="project-row-links">
                <a href="/projects/${esc(p.project_key)}/add" data-nav="/projects/${esc(p.project_key)}/add">課題の追加</a>
                <a href="/projects/${esc(p.project_key)}/issues" data-nav="/projects/${esc(p.project_key)}/issues">課題</a>
                <a href="/projects/${esc(p.project_key)}/board" data-nav="/projects/${esc(p.project_key)}/board">ボード</a>
                <a href="/projects/${esc(p.project_key)}/gantt" data-nav="/projects/${esc(p.project_key)}/gantt">ガントチャート</a>
                <a href="/projects/${esc(p.project_key)}/wiki" data-nav="/projects/${esc(p.project_key)}/wiki">Wiki</a>
                <a href="/projects/${esc(p.project_key)}/files" data-nav="/projects/${esc(p.project_key)}/files">ファイル</a>
                <a href="/projects/${esc(p.project_key)}/git" data-nav="/projects/${esc(p.project_key)}/git">Git</a>
              </div>
            </div>
          </div>
          <button type="button" class="icon-btn" data-pin-key="${esc(p.project_key)}" title="${p.pinned ? 'ピン留め解除' : 'ピン留め'}" style="color:${p.pinned ? '#f5b400' : '#ccc'};">
            ${p.pinned ? ICONS.starFilled : ICONS.star}
          </button>
        </div>
      `
          )
          .join('')
      : '<div class="empty-state">プロジェクトがありません。「+」から作成してください。</div>';

    container.querySelector<HTMLElement>('#dash-proj-list')!.innerHTML = `
      <div class="card">${projRows}</div>
      ${
        filteredProjs.length > 5
          ? `<div style="text-align:center;margin-top:6px;">
              <button type="button" class="btn btn-xs" id="toggle-more-projs" style="border:none;background:transparent;color:#555;">
                ${showAllProjects ? '⌃ 折りたたむ' : `⌄ すべて表示 (${filteredProjs.length}件)`}
              </button>
            </div>`
          : ''
      }
    `;

    const moreBtn = container.querySelector<HTMLElement>('#toggle-more-projs');
    if (moreBtn)
      moreBtn.onclick = () => {
        showAllProjects = !showAllProjects;
        void load();
      };

    container.querySelectorAll<HTMLElement>('[data-pin-key]').forEach((btn) => {
      btn.onclick = async () => {
        await api(`/api/projects/${btn.dataset.pinKey}/pin`, { method: 'POST' });
        await load();
      };
    });
  }

  function dashboardUrl(q = '', limit = DASHBOARD_PAGE_SIZE) {
    const params = new URLSearchParams({ myFilter, dueFilter, activityFilter, tz: String(new Date().getTimezoneOffset()) });
    if (q) params.set('q', q);
    if (limit !== DASHBOARD_PAGE_SIZE) params.set('limit', String(limit));
    return '/api/dashboard?' + params;
  }

  function filterMyIssues() {
    window.clearTimeout(searchTimer);
    const version = ++searchVersion;
    const q = mySearchQ.trim();
    // A complete first page can be filtered immediately, without a round trip.
    if (!q || !data.myIssuesHasMore) {
      const matches = dashboardIssueMatcher(q);
      const rows = q ? data.myIssues.filter((i: ApiData) => matches(i.issue_key, i.summary)) : data.myIssues;
      renderMyIssues(rows, data.myIssuesHasMore);
      return;
    }
    const region = container.querySelector<HTMLElement>('#dash-myissues-body .table-scroll-region')!;
    region.innerHTML = '<div class="empty-state" role="status">検索中...</div>';
    searchTimer = window.setTimeout(() => void loadMyIssues(region, version, DASHBOARD_PAGE_SIZE), 200);
  }

  async function loadMyIssues(region: HTMLElement, version: number, limit: number) {
    const current = () => region.isConnected && version === searchVersion;
    if (!current()) return;
    const more = region.querySelector<HTMLButtonElement>('[data-more-issues]');
    if (more) more.disabled = true;
    try {
      // A deadline or updated_at can move a row across the old page boundary.
      const result = await api(dashboardUrl(mySearchQ.trim(), limit));
      if (!current()) return;
      renderMyIssues(result.myIssues, result.myIssuesHasMore);
    } catch (err) {
      if (!current()) return;
      if (more) {
        more.disabled = false;
        toast((err as Error).message, 'error');
      } else {
        region.innerHTML = `<div class="empty-state">${esc((err as Error).message)} <button type="button" class="btn">再試行</button></div>`;
        region.querySelector('button')!.onclick = filterMyIssues;
      }
    }
  }

  function renderMyIssues(rows: ApiData[], hasMore: boolean) {
    const issueRows = rows.length
      ? `<table class="data-table">
          <thead>
            <tr>
              <th style="width:110px;">キー</th>
              <th>件名</th>
              <th style="width:52px;text-align:center;">優先度</th>
              <th style="width:94px;text-align:center;">状態</th>
              <th style="width:96px;">期限日 ▲</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map((i: ApiData) => {
                const overdue = isOverdue(i.due_date, i.is_closed);
                return `
              <tr>
                <td style="white-space:nowrap;"><a href="/view/${esc(i.issue_key)}" data-nav="/view/${esc(i.issue_key)}" style="font-weight:600;">${esc(i.issue_key)}</a></td>
                <td>
                  <div><a href="/view/${esc(i.issue_key)}" data-nav="/view/${esc(i.issue_key)}" style="color:#222;">${esc(i.summary)}</a></div>
                  ${
                    (i.assignees && i.assignees.length > 1) || i.ball_holder_id || (i.reviewers && i.reviewers.length > 0)
                      ? `<div class="issue-people-meta-inline">
                          ${i.assignees && i.assignees.length > 1 ? renderAvatarStackHtml(i, { maxVisible: 3, showName: false }) : ''}
                          ${renderBallMiniHtml(i)}
                          ${renderReviewerMiniHtml(i)}
                        </div>`
                      : ''
                  }
                </td>
                <td style="text-align:center;">${priorityIconHtml(i.priority_id)}</td>
                <td style="text-align:center;"><span class="pill pill-status" style="min-width:74px;--pill:${safeColor(i.status_color, '#E5484D')}">${esc(i.status_name || '未対応')}</span></td>
                <td class="text-sm ${overdue ? 'due-overdue' : 'text-muted'}" style="white-space:nowrap;">
                  ${i.due_date ? `${esc(formatMonthDayJa(i.due_date))}${i.due_time ? ` ${esc(i.due_time)}` : ''}${overdue ? flameIconHtml() : ''}` : '-'}
                </td>
              </tr>
            `;
              })
              .join('')}
          </tbody>
        </table>`
      : '<div class="empty-state">該当する課題はありません</div>';

    const region = container.querySelector<HTMLElement>('#dash-myissues-body .table-scroll-region')!;
    region.innerHTML =
      issueRows + (hasMore ? '<div class="empty-state"><button type="button" class="btn" data-more-issues>もっと見る</button></div>' : '');
    const more = region.querySelector<HTMLButtonElement>('[data-more-issues]');
    const version = searchVersion;
    if (more) more.onclick = () => loadMyIssues(region, version, rows.length + DASHBOARD_PAGE_SIZE);
  }

  async function load() {
    const version = ++loadVersion;
    ++searchVersion;
    const response = await api(dashboardUrl());
    if (version !== loadVersion) return;
    data = response;
    state.projects = data.projects;
    const counts = data.counts || {
      assigned: 0,
      reviewing: 0,
      ball_holder: 0,
      created: 0,
      watching: 0,
      due4days: 0,
      dueToday: 0,
      overdue: 0,
    };
    const reviewCount = counts.reviewing ?? data.reviewCount ?? 0;
    const ballCount = counts.ball_holder ?? data.ballCount ?? 0;

    const typing = [...container.querySelectorAll('input')].find((el) => el === document.activeElement);
    container.innerHTML = `
      <div class="space-hero">
        <div class="space-hero-icon">${ICONS.building}</div>
        <h1>${esc(state.space?.space_name || 'Tasklog Space')}</h1>
        <a href="/space-settings" data-nav="/space-settings" class="btn-circle" title="スペース設定">${ICONS.settings}</a>
      </div>

      <div class="dashboard-grid">
        <div class="flex" style="flex-direction:column;gap:22px;">
          <section id="personal-work" aria-label="自分の仕事"></section>
          <!-- Projects Section -->
          <section>
            <div class="bl-section-head">
              <button type="button" class="bl-section-title" id="toggle-proj-sec">
                <span>${projOpen ? '⌃' : '⌄'}</span> プロジェクト
              </button>
              <div class="flex items-center gap-2">
                <a href="/gantt" data-nav="/gantt" class="btn-pill">${ICONS.gantt} ガントチャート</a>
                ${state.user?.role !== 'guest' ? `<button type="button" class="btn-circle" id="dash-add-proj" title="プロジェクトの追加">${ICONS.plus}</button>` : ''}
                <button type="button" class="btn-circle ${projSearchOpen ? 'active' : ''}" id="dash-proj-search-toggle" title="プロジェクト検索">${ICONS.search}</button>
              </div>
            </div>
            <div id="dash-proj-body" style="${projOpen ? '' : 'display:none;'}">
              <div class="mb-2" ${projSearchOpen ? '' : 'hidden'}><input class="form-control" id="dash-proj-search-in" value="${esc(projSearchQ)}" placeholder="プロジェクト名またはキーで絞り込み..." /></div>
              <div id="dash-proj-list"></div>
            </div>
          </section>

          <!-- My Issues Section -->
          <section>
            <div class="bl-section-head">
              <button type="button" class="bl-section-title" id="toggle-my-sec">
                <span>${myIssuesOpen ? '⌃' : '⌄'}</span> 自分の課題
              </button>
              <div class="flex items-center gap-2" style="flex-wrap:wrap;">
                <a href="/gantt" data-nav="/gantt" class="btn-pill">${ICONS.gantt} ガントチャート</a>
                <a href="/api/dashboard/calendar.ics" class="btn-pill" title="iCalendar (.ics) 出力">${ICONS.calendar} カレンダー取込</a>
                <button type="button" class="btn-circle ${mySearchOpen ? 'active' : ''}" id="dash-my-search-toggle" title="自分の課題を絞り込み">${ICONS.search}</button>
              </div>
            </div>
            <div id="dash-myissues-body" class="card" style="${myIssuesOpen ? '' : 'display:none;'}">
              <div style="padding:12px 16px;border-bottom:1px solid #e6e6e6;display:flex;flex-direction:column;gap:7px;">
                <div class="filter-strip">
                  <span class="filter-strip-label">対象:</span>
                  <button type="button" class="bl-chip-green ${myFilter === 'assigned' ? 'active' : ''}" data-my="assigned">担当 <span class="cnt">(${counts.assigned})</span></button>
                  <button type="button" class="bl-chip-green ${myFilter === 'reviewing' ? 'active' : ''}" data-my="reviewing">確認待ち <span class="cnt">(${reviewCount})</span></button>
                  <button type="button" class="bl-chip-green ${myFilter === 'ball_holder' ? 'active' : ''}" data-my="ball_holder">ボール持ち <span class="cnt">(${ballCount})</span></button>
                  <button type="button" class="bl-chip-green ${myFilter === 'created' ? 'active' : ''}" data-my="created">登録 <span class="cnt">(${counts.created})</span></button>
                  <button type="button" class="bl-chip-green ${myFilter === 'watching' ? 'active' : ''}" data-my="watching">ウォッチ <span class="cnt">(${counts.watching})</span></button>
                </div>
                <div class="filter-strip">
                  <span class="filter-strip-label">期限日:</span>
                  <button type="button" class="bl-chip-green ${dueFilter === 'all' ? 'active' : ''}" data-due="all">すべて</button>
                  <button type="button" class="bl-chip-green ${dueFilter === '4days' ? 'active' : ''}" data-due="4days">4日以内 <span class="cnt">(${counts.due4days})</span></button>
                  <button type="button" class="bl-chip-green ${dueFilter === 'today' ? 'active' : ''}" data-due="today">今日まで <span class="cnt">(${counts.dueToday})</span></button>
                  <button type="button" class="bl-chip-green ${dueFilter === 'overdue' ? 'active' : ''}" data-due="overdue">期限切れ <span class="cnt">(${counts.overdue})</span></button>
                </div>
                <input class="form-control" id="dash-my-search-in" value="${esc(mySearchQ)}" placeholder="課題キー・件名で絞り込み..." style="height:30px;margin-top:4px;" ${mySearchOpen ? '' : 'hidden'} />
              </div>
              <div class="table-scroll-region"></div>
            </div>
          </section>
        </div>

        <!-- Recent Updates Section -->
        <section>
          <div class="bl-section-head">
            <button type="button" class="bl-section-title" id="toggle-act-sec">
              <span>${actOpen ? '⌃' : '⌄'}</span> 最近の更新
            </button>
            <div class="flex items-center gap-2" style="position:relative;">
              <span class="text-xs text-muted">フィルタ: ${esc(ACT_FILTER_LABELS[activityFilter] || 'すべて')}</span>
              <button type="button" class="btn-pill" id="dash-act-filter-btn">${ICONS.sliders} 表示設定</button>
            </div>
          </div>
          <div id="dash-act-body" class="card" style="${actOpen ? '' : 'display:none;'}">
            ${renderActivityList(data.activities, newSince)}
          </div>
        </section>
      </div>
    `;
    const slot = container.querySelector<HTMLElement>('#personal-work')!;
    if (work) slot.replaceWith(work);
    else {
      work = slot;
      mountPersonalWork(work);
    }
    renderProjects();
    filterMyIssues();
    // A filter rebuilt while being typed in gets its focus and selection back, or the next keys would run page shortcuts ("p").
    if (typing) {
      const input = container.querySelector<HTMLInputElement>(`#${typing.id}`)!;
      input.focus();
      input.setSelectionRange(typing.selectionStart, typing.selectionEnd);
    }

    // Section toggles
    container.querySelector<HTMLElement>('#toggle-proj-sec')!.onclick = () => {
      projOpen = !projOpen;
      void load();
    };
    container.querySelector<HTMLElement>('#toggle-my-sec')!.onclick = () => {
      myIssuesOpen = !myIssuesOpen;
      void load();
    };
    container.querySelector<HTMLElement>('#toggle-act-sec')!.onclick = () => {
      actOpen = !actOpen;
      void load();
    };

    // Guests get no add-project button, so there may be nothing to bind.
    const addProjBtn = container.querySelector<HTMLElement>('#dash-add-proj');
    if (addProjBtn) addProjBtn.onclick = () => openNewProjectModal((proj) => navigate(`/projects/${proj.project_key}`));

    // A magnifier shows its filter without a reload: by the time a response lands, the focus may belong elsewhere.
    const pSearchIn = container.querySelector<HTMLInputElement>('#dash-proj-search-in')!;
    const pToggle = container.querySelector<HTMLElement>('#dash-proj-search-toggle')!;
    pToggle.onclick = () => {
      projSearchOpen = pToggle.classList.toggle('active');
      pSearchIn.parentElement!.hidden = !projSearchOpen;
      projSearchQ = pSearchIn.value = '';
      renderProjects();
      // A hidden filter that kept the focus would go on filtering the list as the user types.
      pSearchIn[projSearchOpen ? 'focus' : 'blur']();
    };
    pSearchIn.oninput = () => {
      projSearchQ = pSearchIn.value;
      renderProjects();
    };

    const mSearchIn = container.querySelector<HTMLInputElement>('#dash-my-search-in')!;
    const mToggle = container.querySelector<HTMLElement>('#dash-my-search-toggle')!;
    mToggle.onclick = () => {
      mySearchOpen = mToggle.classList.toggle('active');
      mSearchIn.hidden = !mySearchOpen;
      mySearchQ = mSearchIn.value = '';
      filterMyIssues();
      mSearchIn[mySearchOpen ? 'focus' : 'blur']();
    };
    mSearchIn.oninput = () => {
      mySearchQ = mSearchIn.value;
      filterMyIssues();
    };

    bindActivityFilterMenu(container.querySelector<HTMLElement>('#dash-act-filter-btn')!, activityFilter, (next) => {
      activityFilter = next;
      void load();
    });

    container.querySelectorAll<HTMLElement>('[data-my]').forEach((btn) => {
      btn.onclick = () => {
        myFilter = btn.dataset.my!;
        void load();
      };
    });
    container.querySelectorAll<HTMLElement>('[data-due]').forEach((btn) => {
      btn.onclick = () => {
        dueFilter = btn.dataset.due!;
        void load();
      };
    });
    bindStarButtons(container);
  }

  await load();
}
