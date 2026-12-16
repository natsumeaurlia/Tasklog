import { api, bindStarButtons, esc, formatDateShort, ICONS, openAiDrawer, safeColor, type ApiData } from '../api.ts';
import { bindSharedCropRetries, sharedCropImages } from '../diagrams/shared-crop-images.ts';
import { burndownChart, releasePath } from './burndown.ts';
import { ACT_FILTER_LABELS, bindActivityFilterMenu, renderActivityList, startFeedVisit } from './dashboard.ts';

function homeChart(data: ApiData, projectKey: string, selected: string) {
  const chart = data.burndown;
  const milestoneId = Number(selected || chart?.milestone.id);
  const choices = data.milestoneStats.filter((m: ApiData) => m.start_date && m.release_due_date && m.start_date <= m.release_due_date);
  const releases = (data.releases ?? []).filter((r: ApiData) => r.milestone_id === milestoneId);
  const picker = choices.length
    ? `<select class="form-control" id="home-burndown-plan" aria-label="バーンダウンのマイルストーン">
    <option value="">進行中のマイルストーンを自動選択</option>
    ${choices.map((m: ApiData) => `<option value="${m.id}" ${milestoneId === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}
  </select>`
    : '';
  const history = releases
    .map((r: ApiData) => {
      const href = esc(releasePath(projectKey, r.id));
      return `<a href="${href}" data-nav="${href}" class="flex items-center justify-between gap-2 text-xs" style="padding:8px 0;border-top:1px solid var(--border-light);overflow-wrap:anywhere">
      <strong>${ICONS.package} ${esc(r.tag)}</strong> <span>${esc(formatDateShort(r.published_at))} 公開時 残り ${r.remaining} 件 ${ICONS.chevronRight}</span></a>`;
    })
    .join('');
  const graph = chart
    ? `<div class="text-xs text-muted mt-2 flex justify-between"><span>残り <strong>${chart.remaining}</strong> 件</span><span>${chart.closed} / ${chart.total} 件完了</span></div>
    ${burndownChart(chart, releases, true)}${releases.length ? '<div class="text-xs text-muted">公開日と日別の残件数（UTC）</div>' : ''}`
    : '<p class="text-xs text-muted mt-2">開始日・リリース予定日と課題のあるマイルストーンを選ぶと、推移を確認できます。</p>';
  return picker + graph + history;
}

export async function renderProjectHome(container: HTMLElement, projectKey: string) {
  let activityFilter = 'all';
  let milestoneId = new URLSearchParams(location.search).get('milestoneId') ?? '';
  let request = 0;
  const newSince = startFeedVisit(`project:${projectKey}`);

  async function load() {
    const seq = ++request;
    const query = new URLSearchParams({ activityFilter });
    if (milestoneId) query.set('milestoneId', milestoneId);
    const data = await api(`/api/projects/${encodeURIComponent(projectKey)}/home?${query}`);
    if (seq !== request) return;
    const totalIssues = data.statusStats.reduce((sum: number, s: ApiData) => sum + Number(s.count || 0), 0);
    const closedIssues = data.statusStats
      .filter((s: ApiData) => s.is_closed)
      .reduce((sum: number, s: ApiData) => sum + Number(s.count || 0), 0);
    const closedPct = totalIssues > 0 ? Math.round((closedIssues / totalIssues) * 100) : 0;

    const stackedBar = totalIssues
      ? data.statusStats
          .filter((s: ApiData) => s.count > 0)
          .map(
            (s: ApiData) =>
              `<div style="width:${(s.count / totalIssues) * 100}%;background:${esc(s.color)}" title="${esc(s.name)}: ${s.count}件"></div>`
          )
          .join('')
      : '';

    const statusGrid = data.statusStats
      .map(
        (s: ApiData) => `
        <a href="/projects/${esc(projectKey)}/issues?statusId=${s.id}" data-nav="/projects/${esc(projectKey)}/issues?statusId=${s.id}" class="status-stat-item">
          <span class="status-stat-name" title="${esc(s.name)}">${esc(s.name)}</span>
          <span class="status-stat-pill" style="--pill:${safeColor(s.color, '#3E63DD')}">${s.count}</span>
        </a>
      `
      )
      .join('');

    const milestoneList = data.milestoneStats.length
      ? data.milestoneStats
          .map((m: ApiData) => {
            const pct = m.total_count > 0 ? Math.round((m.closed_count / m.total_count) * 100) : 0;
            return `
              <div style="padding:12px 16px;border-bottom:1px solid #ececec;">
                <div class="flex justify-between items-center">
                  <a href="/projects/${esc(projectKey)}/issues?milestoneId=${m.id}" data-nav="/projects/${esc(projectKey)}/issues?milestoneId=${m.id}" style="font-weight:700;font-size:13px;">${esc(m.name)}</a>
                  <span class="text-xs text-muted">${pct}% 完了</span>
                </div>
                ${m.release_due_date ? `<div class="text-xs text-muted mt-2">終了日: ${esc(formatDateShort(m.release_due_date))}</div>` : ''}
              </div>
            `;
          })
          .join('')
      : '<div style="padding:16px;" class="text-sm text-muted">マイルストーンは未登録です</div>';

    const catRow = (categoryId: string | number, name: string, closed: number, total: number) => `
      <div class="flex justify-between items-center" style="padding:9px 16px;border-bottom:1px solid #ececec;">
        <a href="/projects/${esc(projectKey)}/issues?categoryId=${categoryId}" data-nav="/projects/${esc(projectKey)}/issues?categoryId=${categoryId}" style="font-weight:600;">${esc(name)}</a>
        <span class="text-xs text-muted">${closed || 0} / ${total || 0} 完了</span>
      </div>
    `;
    const catList =
      (data.categoryStats.length
        ? data.categoryStats.map((c: ApiData) => catRow(c.id, c.name, c.closed_count, c.total_count)).join('')
        : '<div style="padding:16px;" class="text-sm text-muted">カテゴリーは未登録です</div>') +
      (data.uncategorized.total_count > 0 ? catRow('none', '未設定', data.uncategorized.closed_count, data.uncategorized.total_count) : '');

    container.innerHTML = `
      <div class="project-home-grid">
        <!-- Left Main Stream -->
        <div>
          <div class="bl-section-head">
            <div class="flex items-center gap-2">
              <strong style="font-size:14px;">プロジェクトホーム</strong>
              <span class="text-muted">:</span>
              <span style="font-size:13px;font-weight:600;color:#444;">最近の更新</span>
            </div>
            <div class="flex items-center gap-2" style="position:relative;">
              <span class="text-xs text-muted">フィルタ: ${esc(ACT_FILTER_LABELS[activityFilter] || 'すべて')}</span>
              <button type="button" class="btn-pill" id="ph-act-filter-btn">${ICONS.sliders} 表示設定</button>
            </div>
          </div>

          ${sharedCropImages(data.diagram_crops)}

          <div class="ai-suggest-box">
            <div class="ai-suggest-title">
              <span style="color:var(--ai-purple);">${ICONS.sparkle}</span>
              <span>AIアシスタントに聞いてみましょう</span>
            </div>
            <button type="button" class="ai-suggest-link" data-ai-q="このプロジェクトの概要をおしえて">→ プロジェクトの概要をおしえて</button>
            <button type="button" class="ai-suggest-link" data-ai-q="現在のプロジェクト進捗と期限切れ課題を分析しておしえて">→ 現在のプロジェクト進捗をおしえて</button>
          </div>

          <div class="card">
            ${renderActivityList(data.activities, newSince)}
          </div>
        </div>

        <!-- Right Sidebar Widgets -->
        <div class="flex" style="flex-direction:column;gap:20px;">
          <section>
            <div class="bl-section-head">
              <strong style="font-size:14px;">状態</strong>
            </div>
            <div class="card card-body" style="padding:14px 16px;">
              <div class="status-stacked-bar">${stackedBar}</div>
              <div style="text-align:right;font-size:12px;color:#555;margin-bottom:6px;">${closedPct}% 完了</div>
              <div class="status-pill-grid">${statusGrid}</div>
            </div>
          </section>

          ${
            data.project.chart_enabled
              ? `<section>
            <div class="bl-section-head">
              <strong style="font-size:14px;">バーンダウンチャート</strong>
            </div>
            <div class="card card-body" style="padding:12px 14px;">
              ${homeChart(data, projectKey, milestoneId)}
            </div>
          </section>`
              : ''
          }

          <section>
            <div class="bl-section-head">
              <strong style="font-size:14px;">マイルストーン</strong>
              <div class="flex gap-1">
                ${data.project.chart_enabled ? `<a href="/projects/${esc(projectKey)}/gantt" data-nav="/projects/${esc(projectKey)}/gantt" class="btn-circle" title="ガントチャートを見る">${ICONS.gantt}</a>` : ''}
                <a href="/projects/${esc(projectKey)}/settings?tab=milestones" data-nav="/projects/${esc(projectKey)}/settings?tab=milestones" class="btn-circle" data-needs="member" title="マイルストーンを編集">${ICONS.edit}</a>
              </div>
            </div>
            <div class="card">${milestoneList}</div>
          </section>

          <section>
            <div class="bl-section-head">
              <strong style="font-size:14px;">カテゴリー</strong>
              <a href="/projects/${esc(projectKey)}/settings?tab=categories" data-nav="/projects/${esc(projectKey)}/settings?tab=categories" class="btn-circle" data-needs="member" title="カテゴリーを編集">${ICONS.edit}</a>
            </div>
            <div class="card">${catList}</div>
          </section>
        </div>
      </div>
    `;

    const picker = container.querySelector<HTMLSelectElement>('#home-burndown-plan');
    if (picker)
      picker.onchange = () => {
        milestoneId = picker.value;
        void load();
      };
    bindSharedCropRetries(container);
    bindActivityFilterMenu(container.querySelector<HTMLElement>('#ph-act-filter-btn')!, activityFilter, (next) => {
      activityFilter = next;
      void load();
    });

    // AI quick prompts
    container.querySelectorAll<HTMLElement>('[data-ai-q]').forEach((btn) => {
      btn.onclick = () => void openAiDrawer(btn.dataset.aiQ);
    });

    bindStarButtons(container);
  }

  await load();
}
