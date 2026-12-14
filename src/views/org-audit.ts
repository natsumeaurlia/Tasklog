import { api, asText, esc, formatDateTime, toast } from '../api.ts';
import type { ApiData } from '../api.ts';
import '../css/audit.css';

const PAGE_SIZE = 50;
const FILTER_KEYS = ['category', 'actor', 'from', 'to', 'q'] as const;

type AuditFilter = Record<(typeof FILTER_KEYS)[number], string>;

const BROWSERS: [RegExp, string][] = [
  [/Edg\/(\d+)/, 'Edge'],
  [/OPR\/(\d+)/, 'Opera'],
  [/Firefox\/(\d+)/, 'Firefox'],
  [/Chrome\/(\d+)/, 'Chrome'],
  [/Version\/(\d+).*Safari\//, 'Safari'],
];
// iOS and Android user agents also name macOS and Linux, so they are matched first.
const SYSTEMS: [RegExp, string][] = [
  [/iPhone|iPad/, 'iOS'],
  [/Android/, 'Android'],
  [/Mac OS X/, 'macOS'],
  [/Windows/, 'Windows'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

/** "Chrome 131 / macOS" for a browser; any other client (curl, an extension's fetch) shows its header as sent. */
function describeUserAgent(userAgent: string): string {
  for (const [pattern, name] of BROWSERS) {
    const version = pattern.exec(userAgent)?.[1];
    if (!version) continue;
    const system = SYSTEMS.find(([re]) => re.test(userAgent))?.[1];
    return system ? `${name} ${version} / ${system}` : `${name} ${version}`;
  }
  return userAgent;
}

function pagerHtml(total: number, offset: number): string {
  const pages = Math.ceil(total / PAGE_SIZE);
  if (pages <= 1) return '';
  const current = Math.floor(offset / PAGE_SIZE) + 1;
  const shown = [...new Set([1, current - 2, current - 1, current, current + 1, current + 2, pages])]
    .filter((p) => p >= 1 && p <= pages)
    .sort((a, b) => a - b);
  const button = (page: number, label: string, active = false) =>
    `<button type="button" class="page-dot-btn ${active ? 'active' : ''}" data-audit-page="${page}">${label}</button>`;
  const parts: string[] = [];
  if (current > 1) parts.push(button(current - 1, '‹ 前へ'));
  shown.forEach((page, i) => {
    if (i > 0 && page - shown[i - 1] > 1) parts.push('<span class="audit-pager-gap">…</span>');
    parts.push(button(page, String(page), page === current));
  });
  if (current < pages) parts.push(button(current + 1, '次へ ›'));
  return `<div class="pagination-bar">${parts.join('')}</div>`;
}

/** The audit log section of the organization settings: filters, a paged table and the CSV of every matching row. */
export async function renderAuditLog(root: HTMLElement): Promise<void> {
  const filter: AuditFilter = { category: '', actor: '', from: '', to: '', q: '' };
  let offset = 0;

  function query(): URLSearchParams {
    const params = new URLSearchParams();
    for (const key of FILTER_KEYS) if (filter[key]) params.set(key, filter[key]);
    // The server keeps UTC; the offset makes the date range cover the viewer's local days.
    if (filter.from || filter.to) params.set('tz', String(new Date().getTimezoneOffset()));
    return params;
  }

  async function load(): Promise<void> {
    const params = query();
    const csvParams = new URLSearchParams(params);
    csvParams.set('format', 'csv');
    const csvHref = `/api/org/audit-logs?${csvParams.toString()}`;
    params.set('limit', String(PAGE_SIZE));
    params.set('offset', String(offset));
    let data: ApiData;
    try {
      data = await api(`/api/org/audit-logs?${params.toString()}`);
    } catch (err) {
      toast((err as Error).message, 'error');
      return;
    }
    const total: number = data.total;
    const logs: ApiData[] = data.logs;
    const labels = new Map<string, string>(data.categories.map((c: ApiData) => [c.id, c.label]));
    const filtered = FILTER_KEYS.some((key) => filter[key]);
    const pager = pagerHtml(total, offset);
    const selected = (value: unknown, current: string) => (String(value) === current ? 'selected' : '');

    root.innerHTML = `
      <div class="card">
        <div class="card-header">
          <span>アクティビティ・セキュリティ監査ログ</span>
          <a class="btn btn-primary btn-xs" href="${esc(csvHref)}" download>CSVダウンロード</a>
        </div>
        <div class="card-body">
          <form class="audit-filters" id="audit-filter-form">
            <label class="audit-filter">
              <span>カテゴリ</span>
              <select class="form-control" name="category">
                <option value="">すべてのカテゴリ</option>
                ${data.categories
                  .map((c: ApiData) => `<option value="${esc(c.id)}" ${selected(c.id, filter.category)}>${esc(c.label)}</option>`)
                  .join('')}
              </select>
            </label>
            <label class="audit-filter">
              <span>操作ユーザー</span>
              <select class="form-control" name="actor">
                <option value="">すべてのユーザー</option>
                ${data.actors
                  .map(
                    (a: ApiData) => `<option value="${a.id}" ${selected(a.id, filter.actor)}>${esc(a.name)} (${esc(a.user_id)})</option>`
                  )
                  .join('')}
              </select>
            </label>
            <div class="audit-filter">
              <span>期間</span>
              <div class="audit-filter-range">
                <input class="form-control" type="date" name="from" value="${esc(filter.from)}" aria-label="期間の開始日" />
                <span>〜</span>
                <input class="form-control" type="date" name="to" value="${esc(filter.to)}" aria-label="期間の終了日" />
              </div>
            </div>
            <label class="audit-filter audit-filter-keyword">
              <span>キーワード</span>
              <input class="form-control" type="search" name="q" value="${esc(filter.q)}" placeholder="ユーザー・アクション・対象・IPアドレス・地域" />
            </label>
            <div class="audit-filter-actions">
              <button type="submit" class="btn btn-primary btn-sm">検索</button>
              ${filtered ? '<button type="button" class="btn btn-sm" id="audit-reset-btn">条件をクリア</button>' : ''}
            </div>
          </form>
          <div class="audit-toolbar">
            <span class="text-sm">全 <strong>${total}</strong> 件${
              total ? `中 ${offset + 1} 件 〜 ${Math.min(total, offset + logs.length)} 件を表示` : ''
            }</span>
            ${pager}
          </div>
          <div class="audit-table-wrap">
            <table class="data-table audit-table">
              <thead>
                <tr>
                  <th class="audit-col-time">日時</th>
                  <th>カテゴリ</th>
                  <th>操作ユーザー</th>
                  <th>アクション</th>
                  <th>対象</th>
                  <th>IPアドレス</th>
                  <th>ブラウザー</th>
                  <th>地域</th>
                </tr>
              </thead>
              <tbody>
                ${
                  logs.length
                    ? logs
                        .map(
                          (l) => `
                  <tr>
                    <td class="audit-col-time text-xs text-muted">${esc(formatDateTime(l.created_at))}</td>
                    <td class="audit-col-category"><span class="pill audit-category">${esc(labels.get(l.category) ?? l.category)}</span></td>
                    <td><strong>${esc(l.actor_name)}</strong></td>
                    <td>${esc(l.action)}</td>
                    <td class="text-xs">${esc(l.target || '-')}</td>
                    <td class="text-xs text-muted"><code>${esc(l.ip_address)}</code></td>
                    <td class="audit-col-browser text-xs text-muted" title="${esc(l.user_agent)}">${esc(l.user_agent ? describeUserAgent(l.user_agent) : '-')}</td>
                    <td class="text-xs text-muted">${esc(l.location || '-')}</td>
                  </tr>`
                        )
                        .join('')
                    : `<tr><td colspan="8"><div class="empty-state">${
                        filtered ? '条件に一致する監査ログはありません' : '監査ログはまだ記録されていません'
                      }</div></td></tr>`
                }
              </tbody>
            </table>
          </div>
          ${pager ? `<div class="audit-toolbar">${pager}</div>` : ''}
        </div>
      </div>
    `;

    const form = root.querySelector<HTMLFormElement>('#audit-filter-form')!;
    const apply = () => {
      const values = new FormData(form);
      for (const key of FILTER_KEYS) filter[key] = asText(values.get(key)).trim();
      offset = 0;
      void load();
    };
    form.onsubmit = (e: SubmitEvent) => {
      e.preventDefault();
      apply();
    };
    form.querySelectorAll<HTMLElement>('select, input[type="date"]').forEach((el) => {
      el.onchange = apply;
    });
    const reset = root.querySelector<HTMLElement>('#audit-reset-btn');
    if (reset) {
      reset.onclick = () => {
        for (const key of FILTER_KEYS) filter[key] = '';
        offset = 0;
        void load();
      };
    }
    root.querySelectorAll<HTMLElement>('[data-audit-page]').forEach((btn) => {
      btn.onclick = () => {
        offset = (Number(btn.dataset.auditPage) - 1) * PAGE_SIZE;
        void load();
      };
    });
  }

  await load();
}
