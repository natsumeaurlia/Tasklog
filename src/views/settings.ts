import {
  api,
  bindSelectOnClick,
  state,
  esc,
  safeColor,
  toast,
  refreshView,
  openModal,
  navigate,
  copyText,
  avatarHtml,
  formatDateTime,
  ICONS,
  isSpaceAdmin,
  canManageProject,
  optionsHtml,
} from '../api.ts';
import type { ApiData } from '../api.ts';
import { decodeCsvBytes } from '../csv-encoding.ts';
import { CUSTOM_FIELD_TYPE_LABELS } from './custom-fields.ts';
import { renderRecurringIssuesPanel } from './recurring-issues.ts';
import { bindSettingsLists, categorySettingsHtml, readProject, statusTableHtml } from './settings-lists.ts';
import '../css/apikeys.css';
import '../css/share.css';

const PROJECT_FEATURES: [string, string][] = [
  ['chart_enabled', 'チャートを使用する（ガントチャート・バーンダウンチャート）'],
  ['subtasking_enabled', '親子課題を使用する'],
  ['wiki_enabled', 'Wikiを使用する'],
  ['files_enabled', 'ファイル共有を使用する（Cloudflare R2）'],
  ['git_enabled', 'Git（GitHub連携）を使用する'],
];

export async function renderProjectSettings(
  container: HTMLElement,
  projectKey: string,
  projectId: number,
  reloadMeta: (() => Promise<unknown>) | null | undefined,
  initialTab = 'general'
) {
  let tab = initialTab || 'general';

  const navItems = [
    { id: 'general', label: '基本設定' },
    { id: 'members', label: '参加ユーザー' },
    { id: 'theme', label: 'テーマ' },
    { id: 'types', label: '種別' },
    { id: 'statuses', label: '状態' },
    { id: 'categories', label: 'カテゴリー' },
    { id: 'milestones', label: '発生バージョン/マイルストーン' },
    { id: 'templates', label: '課題テンプレート' },
    { id: 'recurring', label: '繰り返しタスク' },
    { id: 'custom', label: 'カスタム属性' },
    { id: 'integrations', label: 'インテグレーション / Webhook' },
    { id: 'share', label: '共有リンク' },
    { id: 'migration', label: 'インポート・エクスポート' },
  ];

  async function load() {
    const [meta, allUsersRes, teamsRes, whRes] = await Promise.all([
      readProject(projectKey, projectId),
      tab === 'members' ? api('/api/users') : Promise.resolve({ users: [] }),
      tab === 'members' ? api('/api/teams') : Promise.resolve({ teams: [] }),
      tab === 'integrations' ? api(`/api/projects/${encodeURIComponent(projectKey)}/webhooks`) : Promise.resolve({ webhooks: [] }),
    ]);
    // The read waits for the saves before it. When the page was left meanwhile, the project in view is another's to set.
    if (!container.isConnected) return;
    state.projectMeta = meta;
    const allUsers = allUsersRes.users || [];
    const teams: ApiData[] = teamsRes.teams || [];
    const p = meta.project;

    let bodyHtml = '';
    if (tab === 'general') {
      bodyHtml = `
        <div class="flex justify-between items-start mb-3" style="flex-wrap:wrap;gap:10px;">
          <div>
            <h2 style="margin:0 0 4px;font-size:17px;">基本設定</h2>
            <a href="/projects/${esc(projectKey)}" data-nav="/projects/${esc(projectKey)}" class="text-xs" style="display:inline-flex;align-items:center;gap:4px;">${ICONS.undo} プロジェクトホームに戻る</a>
          </div>
          <a href="/api/projects/${encodeURIComponent(projectKey)}/export/json" class="btn" title="課題・コメント・Wiki・種別・状態・カテゴリー・マイルストーン・カスタム属性・関連課題・メンバーを含みます。ファイル・ドキュメント・テンプレート・Webhook・Git連携は含みません。">プロジェクトをJSONエクスポート</a>
        </div>

        <form id="proj-general-form" style="max-width:640px;">
          <div class="form-group">
            <label class="form-label">プロジェクト名 <span style="color:#d9383a;">*</span></label>
            <input class="form-control" name="name" value="${esc(p.name)}" required />
          </div>
          <div class="form-group">
            <label class="form-label">プロジェクトキー <span style="color:#d9383a;">*</span></label>
            <input class="form-control" disabled value="${esc(p.project_key)}" style="background:#f5f5f5;" />
            <div class="text-xs text-muted mt-2">プロジェクトキーは課題番号（例: ${esc(p.project_key)}-1）とURLの一部になります。</div>
          </div>
          <div class="form-group">
            <label class="form-label">プロジェクトの説明</label>
            <textarea class="form-control" name="description" style="min-height:80px;">${esc(p.description || '')}</textarea>
          </div>
          <div class="form-group">
            <label class="form-label">アイコンカラー</label>
            <input type="color" name="icon_color" value="${esc(p.icon_color || '#4655C4')}" style="width:54px;height:34px;border:1px solid #ccc;border-radius:4px;" />
          </div>

          <hr style="border:none;border-top:1px solid #e5e5e5;margin:20px 0;" />

          ${PROJECT_FEATURES.map(
            ([name, label]) => `<div class="form-group">
            <label class="flex items-center gap-2" style="cursor:pointer;font-weight:600;">
              <input type="checkbox" name="${name}" ${p[name] !== 0 ? 'checked' : ''} /> ${label}
            </label>
          </div>`
          ).join('')}

          <div class="flex justify-between items-center mt-3" style="padding-top:16px;border-top:1px solid #e5e5e5;">
            <button type="button" class="btn btn-danger btn-sm" id="del-project-btn">プロジェクトを削除</button>
            <button type="submit" class="btn btn-primary" style="min-width:110px;">保存</button>
          </div>
        </form>
      `;
    } else if (tab === 'members') {
      const memberIds = new Set(meta.members.map((m: ApiData) => m.id));
      const candidates = allUsers.filter((u: ApiData) => !memberIds.has(u.id));
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">参加ユーザー (${meta.members.length}名)</h2>
        ${
          candidates.length
            ? `<form id="add-member-form" class="flex gap-2 mb-3" style="max-width:600px;">
                <select class="form-control" name="user_id" style="flex:1;">
                  ${candidates.map((u: ApiData) => `<option value="${u.id}">${esc(u.name)} (${esc(u.email)})</option>`).join('')}
                </select>
                <select class="form-control" name="role" style="width:150px;">
                  <option value="member">メンバー</option>
                  <option value="admin">プロジェクト管理者</option>
                </select>
                <button type="submit" class="btn btn-primary">追加</button>
              </form>`
            : '<p class="text-xs text-muted mb-3">スペース内の全ユーザーが参加済みです。新しいユーザーは「スペース設定 → ユーザー」から追加できます。</p>'
        }
        ${
          teams.length
            ? `<form id="add-team-form" class="flex gap-2 mb-3" style="max-width:600px;">
                <select class="form-control" name="team_id" style="flex:1;" aria-label="チーム">
                  ${teams.map((t) => `<option value="${t.id}">${esc(t.name)}（${t.members.length}名）</option>`).join('')}
                </select>
                <button type="submit" class="btn">チームのメンバーを追加</button>
              </form>
              <p class="text-xs text-muted mb-3">チームのいまのメンバーを、メンバー権限でまとめて追加します。あとからチームに入った人は自動では追加されません。</p>`
            : ''
        }
        <table class="data-table" style="border:1px solid #e5e5e5;">
          <thead><tr><th>ユーザー</th><th>メールアドレス</th><th>権限</th><th style="width:86px;">操作</th></tr></thead>
          <tbody>
            ${meta.members
              .map(
                (m: ApiData) => `
              <tr>
                <td><div class="flex items-center gap-2">${avatarHtml(m.name, m.avatar_color, 'avatar-sm')} <strong>${esc(m.name)}</strong></div></td>
                <td class="text-muted">${esc(m.email)}</td>
                <td>${m.role === 'admin' ? '管理者' : m.role === 'guest' ? 'ゲスト' : 'メンバー'}</td>
                <td><button type="button" class="btn btn-xs" data-rm-mem="${m.id}">外す</button></td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      `;
    } else if (tab === 'theme') {
      const currentTheme = p.theme || 'indigo';
      bodyHtml = `
        <h2 style="margin:0 0 6px;font-size:17px;">テーマ</h2>
        <p class="text-sm text-muted mb-3">プロジェクトごとにアクセントカラーを選択できます（クリックで即座に反映されます）。</p>
        <div class="theme-swatch-grid">
          ${state.themes
            .map(
              (t) => `
            <button type="button" class="theme-swatch-card ${currentTheme === t.id ? 'active' : ''}" data-pick-theme="${t.id}">
              <div class="theme-swatch-preview">
                <div style="width:36%;background:#fff;border-right:1px solid #dee2e6;padding:4px 4px 0;"><div style="width:8px;height:8px;border-radius:2px;background:${t.sidebar};margin-bottom:6px;"></div><div style="height:8px;border-radius:2px;background:color-mix(in srgb, ${t.sidebar} 30%, #fff);"></div></div>
                <div style="flex:1;background:#f1f3f5;display:flex;flex-direction:column;">
                  <div style="height:12px;background:#fff;border-bottom:1px solid #dee2e6;"></div>
                  <div style="flex:1;padding:6px;"><div style="height:8px;width:65%;background:#fff;border:1px solid #dcdcdc;border-radius:2px;"></div></div>
                </div>
              </div>
              <div style="font-weight:700;font-size:12px;color:#222;">${esc(t.name)}</div>
              <div class="text-xs text-muted" style="display:inline-flex;align-items:center;gap:3px;">${currentTheme === t.id ? `${ICONS.check} 適用中` : t.id}</div>
            </button>
          `
            )
            .join('')}
        </div>
      `;
    } else if (tab === 'types') {
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">種別の設定</h2>
        <form id="add-type-form" class="flex gap-2 mb-3" style="max-width:440px;">
          <input class="form-control" name="name" required placeholder="新しい種別名（例: 要件定義 / 改善）" />
          <input type="color" name="color" value="#1C7ED6" style="width:46px;height:34px;border:1px solid #ccc;border-radius:4px;" />
          <button type="submit" class="btn btn-primary">追加</button>
        </form>
        <table class="data-table" style="max-width:560px;border:1px solid #e5e5e5;">
          <thead><tr><th>種別</th><th>カラー</th><th style="width:86px;">操作</th></tr></thead>
          <tbody>
            ${meta.issueTypes.map((t: ApiData) => `<tr><td><span class="pill pill-type" style="--pill:${safeColor(t.color, '#1C7ED6')}">${esc(t.name)}</span></td><td class="text-xs text-muted"><code>${esc(t.color)}</code></td><td><button type="button" class="btn btn-xs" data-del-type="${t.id}">削除</button></td></tr>`).join('')}
          </tbody>
        </table>
      `;
    } else if (tab === 'statuses') {
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">状態の設定</h2>
        <form id="add-status-form" class="flex gap-2 mb-3 items-center" style="flex-wrap:wrap;max-width:740px;">
          <input class="form-control" name="name" required placeholder="新しい状態名（例: ICEBOX / レビュー中）" style="flex:1;min-width:200px;" />
          <input type="color" name="color" value="#687076" style="width:46px;height:34px;border:1px solid #ccc;border-radius:4px;" />
          <label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="is_closed" /> 完了扱い</label>
          <label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="hidden_on_board" /> ボードに表示しない</label>
          <button type="submit" class="btn btn-primary">追加</button>
        </form>
        ${statusTableHtml(meta.statuses)}
      `;
    } else if (tab === 'categories') {
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">カテゴリーの設定</h2>
        ${categorySettingsHtml(meta.categories)}
      `;
    } else if (tab === 'milestones') {
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">発生バージョン / マイルストーン</h2>
        <form id="add-ms-form" class="flex gap-2 mb-3" style="flex-wrap:wrap;max-width:680px;">
          <input class="form-control" name="name" required placeholder="マイルストーン名（例: v1.2 リリース）" style="flex:1;min-width:180px;" />
          <input class="form-control" type="date" name="start_date" style="width:148px;" title="開始日" />
          <input class="form-control" type="date" name="release_due_date" style="width:148px;" title="リリース予定日" />
          <button type="submit" class="btn btn-primary">追加</button>
        </form>
        <table class="data-table" style="max-width:680px;border:1px solid #e5e5e5;">
          <thead><tr><th>名前</th><th>開始日</th><th>リリース予定日</th><th style="width:86px;">操作</th></tr></thead>
          <tbody>
            ${meta.milestones.map((m: ApiData) => `<tr><td><strong>${esc(m.name)}</strong></td><td>${esc(m.start_date || '-')}</td><td>${esc(m.release_due_date || '-')}</td><td><button type="button" class="btn btn-xs" data-del-ms="${m.id}">削除</button></td></tr>`).join('') || '<tr><td colspan="4" class="text-muted">未登録</td></tr>'}
          </tbody>
        </table>
      `;
    } else if (tab === 'templates') {
      const tpls = meta.templates || [];
      bodyHtml = `
        <h2 style="margin:0 0 8px;font-size:17px;">課題テンプレート (${tpls.length}件)</h2>
        <p class="text-sm text-muted mb-3">課題追加時に1クリックで件名・詳細本文・優先度・担当者を自動入力できるテンプレートを管理します。</p>
        <form id="add-template-form" class="card card-body mb-3" style="max-width:680px;">
          <div class="flex gap-2 mb-2" style="flex-wrap:wrap;">
            <input class="form-control" name="name" required placeholder="テンプレート名（例: バグ報告 / リリース手順）" style="flex:1;min-width:200px;" />
            <select class="form-control" name="issue_type_id" style="width:150px;">
              <option value="">種別（指定なし）</option>
              ${optionsHtml(meta.issueTypes)}
            </select>
            <select class="form-control" name="default_priority_id" style="width:110px;">
              ${state.priorities.map((pr) => `<option value="${pr.id}" ${pr.id === 3 ? 'selected' : ''}>優先度: ${esc(pr.name)}</option>`).join('')}
            </select>
            <select class="form-control" name="default_assignee_id" style="width:170px;">
              <option value="">担当者（指定なし）</option>
              ${meta.members.map((m: ApiData) => `<option value="${m.id}">担当者: ${esc(m.name)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group mb-2">
            <input class="form-control" name="summary_template" placeholder="件名テンプレート（例: [Bug] 〇〇画面でエラーが発生する）" />
          </div>
          <div class="form-group mb-2">
            <textarea class="form-control" name="description_template" style="min-height:110px;" placeholder="詳細本文テンプレート（Markdown対応）"></textarea>
          </div>
          <button type="submit" class="btn btn-primary btn-sm">テンプレートを追加</button>
        </form>
        <table class="data-table" style="max-width:740px;border:1px solid #e5e5e5;">
          <thead><tr><th>テンプレート名</th><th>件名テンプレート</th><th>担当者</th><th style="width:86px;">操作</th></tr></thead>
          <tbody>
            ${
              tpls.length
                ? tpls
                    .map(
                      (t: ApiData) => `<tr>
                    <td><strong>${esc(t.name)}</strong></td>
                    <td class="text-xs text-muted">${esc(t.summary_template || '-')}</td>
                    <td class="text-xs">${esc(meta.members.find((m: ApiData) => m.id === t.default_assignee_id)?.name || '')}</td>
                    <td><button type="button" class="btn btn-xs" data-del-tpl="${t.id}">削除</button></td>
                  </tr>`
                    )
                    .join('')
                : '<tr><td colspan="4" class="text-muted">テンプレートはまだ登録されていません</td></tr>'
            }
          </tbody>
        </table>
      `;
    } else if (tab === 'custom') {
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">カスタム属性</h2>
        <p class="text-sm text-muted" style="margin:0 0 10px;">追加した属性は課題の追加・編集画面に入力欄として表示され、課題の詳細に表示されます。</p>
        <form id="add-cf-form" class="mb-3" style="max-width:600px;">
          <div class="flex gap-2" style="flex-wrap:wrap;">
            <input class="form-control" name="name" required placeholder="属性名（例: 環境 / 顧客名）" style="flex:1;" />
            <select class="form-control" name="field_type" id="cf-type-sel" style="width:140px;">
              ${Object.entries(CUSTOM_FIELD_TYPE_LABELS)
                .map(([value, label]) => `<option value="${value}">${label}</option>`)
                .join('')}
            </select>
            <label class="flex items-center gap-1 text-sm"><input type="checkbox" name="required" /> 必須</label>
            <button type="submit" class="btn btn-primary">追加</button>
          </div>
          <textarea class="form-control mt-2" name="options" id="cf-options-in" style="display:none;min-height:80px;" placeholder="選択肢を1行に1つ入力"></textarea>
        </form>
        <table class="data-table" style="max-width:600px;border:1px solid #e5e5e5;">
          <thead><tr><th>属性名</th><th>タイプ</th><th>必須</th><th style="width:86px;">操作</th></tr></thead>
          <tbody>
            ${
              (meta.customFields || [])
                .map(
                  (cf: ApiData) =>
                    `<tr><td><strong>${esc(cf.name)}</strong></td><td>${esc(CUSTOM_FIELD_TYPE_LABELS[cf.field_type] || cf.field_type)}${cf.field_type === 'select' ? `<div class="text-xs text-muted">${esc((cf.options || []).join(' / '))}</div>` : ''}</td><td>${cf.required ? '必須' : ''}</td><td><button type="button" class="btn btn-xs" data-del-cf="${cf.id}">削除</button></td></tr>`
                )
                .join('') || '<tr><td colspan="4" class="text-muted">カスタム属性は未登録です</td></tr>'
            }
          </tbody>
        </table>
      `;
    } else if (tab === 'integrations') {
      const webhooks = whRes.webhooks || [];
      const eventOptions = [
        ['issue.created', '課題の追加'],
        ['issue.updated', '課題の更新'],
        ['issue.commented', '課題コメント'],
        ['issue.deleted', '課題の削除'],
        ['wiki.created', 'Wiki追加'],
        ['wiki.updated', 'Wiki更新'],
        ['file.uploaded', 'ファイル共有追加'],
      ];
      bodyHtml = `
        <h2 style="margin:0 0 12px;font-size:17px;">インテグレーション &amp; 送信 Webhook</h2>

        <!-- Outbound Webhooks (Slack / Discord / Generic JSON) -->
        <div class="card mb-3" style="max-width:820px;">
          <div class="card-header">
            <span style="display:inline-flex;align-items:center;gap:6px;">${ICONS.webhook} 送信 Webhook（Slack / Discord / 汎用 JSON）</span>
            <span class="text-xs text-muted">${webhooks.length}件登録済み</span>
          </div>
          <div class="card-body">
            <p class="text-xs text-muted" style="margin-top:0;">課題の追加・更新・コメント・Wiki更新・ファイル追加時に、Slack / Discord / 任意のHTTPSエンドポイントへ自動POST通知します（HMAC-SHA256 署名対応）。</p>
            <form id="add-webhook-form" style="padding:12px;background:#fafafa;border:1px solid #e5e5e5;border-radius:4px;margin-bottom:14px;">
              <div class="flex gap-2 mb-2" style="flex-wrap:wrap;">
                <input class="form-control" name="name" required placeholder="Webhook名（例: Slack #dev通知）" style="flex:1;min-width:180px;" />
                <select class="form-control" name="payload_format" style="width:170px;">
                  <option value="slack">Slack Incoming Webhook</option>
                  <option value="discord">Discord Webhook</option>
                  <option value="json">汎用 JSON</option>
                </select>
              </div>
              <div class="flex gap-2 mb-2" style="flex-wrap:wrap;">
                <input class="form-control" name="url" type="url" required placeholder="https://hooks.slack.com/services/... または https://..." style="flex:2;min-width:240px;" />
                <input class="form-control" name="secret" placeholder="署名シークレット（任意）" style="flex:1;min-width:150px;" />
              </div>
              <div class="flex gap-3 mb-2" style="flex-wrap:wrap;">
                ${eventOptions
                  .map(
                    ([ev, lbl]) =>
                      `<label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="events" value="${ev}" checked /> ${esc(lbl)}</label>`
                  )
                  .join('')}
              </div>
              <button type="submit" class="btn btn-primary btn-sm">${ICONS.plus} Webhookを追加</button>
            </form>

            ${
              webhooks.length
                ? `<table class="data-table" style="border:1px solid #e5e5e5;">
                    <thead><tr><th>名前 / URL</th><th style="width:82px;">形式</th><th style="width:110px;">最終送信</th><th style="width:200px;">操作</th></tr></thead>
                    <tbody>
                      ${webhooks
                        .map(
                          (w: ApiData) => `
                        <tr>
                          <td>
                            <div style="font-weight:700;">${esc(w.name)} ${w.active ? '' : '<span class="text-xs text-muted">(停止中)</span>'}</div>
                            <div class="text-xs text-muted" style="word-break:break-all;">${esc(w.url)}</div>
                          </td>
                          <td><code>${esc(w.payload_format)}</code></td>
                          <td class="text-xs">
                            ${
                              w.last_status
                                ? `<span style="color:${w.last_status >= 200 && w.last_status < 300 ? '#00836b' : '#d9383a'};font-weight:700;">HTTP ${w.last_status}</span>`
                                : w.last_error
                                  ? `<span style="color:#d9383a;" title="${esc(w.last_error)}">結果不明</span>`
                                  : '<span class="text-muted">未送信</span>'
                            }
                          </td>
                          <td>
                            <div class="flex gap-1" style="flex-wrap:wrap;">
                              <button type="button" class="btn btn-xs" data-test-wh="${w.id}">${ICONS.send} テスト</button>
                              <button type="button" class="btn btn-xs" data-log-wh="${w.id}">履歴</button>
                              <button type="button" class="btn btn-xs" data-toggle-wh="${w.id}" data-wh-active="${w.active ? '1' : '0'}">${w.active ? '停止' : '再開'}</button>
                              <button type="button" class="btn btn-xs" data-del-wh="${w.id}" style="color:#d9383a;">削除</button>
                            </div>
                          </td>
                        </tr>
                      `
                        )
                        .join('')}
                    </tbody>
                  </table>`
                : '<div class="text-xs text-muted">送信 Webhook はまだ登録されていません。</div>'
            }
          </div>
        </div>

        <!-- GitHub Integration -->
        <div class="card card-body mb-3" style="max-width:820px;">
          <div class="flex justify-between items-center mb-2">
            <strong>連携済み GitHub リポジトリ (${(meta.githubRepos || []).length}件)</strong>
            <a href="/projects/${esc(projectKey)}/git" data-nav="/projects/${esc(projectKey)}/git" class="btn btn-primary btn-sm">Git画面でリポジトリを管理</a>
          </div>
          ${
            (meta.githubRepos || []).length
              ? meta.githubRepos
                  .map(
                    (r: ApiData) =>
                      `<div style="padding:7px 0;border-top:1px solid #ececec;"><strong>${esc(r.owner)}/${esc(r.repo)}</strong> <span class="text-xs text-muted">(branch: ${esc(r.default_branch)})</span></div>`
                  )
                  .join('')
              : '<div class="text-xs text-muted">まだリポジトリが連携されていません。</div>'
          }
          <div class="auth-hint mt-2">
            <strong>GitHub 受信 Webhook URL:</strong> <code>${esc(location.origin)}/api/webhooks/github</code>
          </div>
        </div>

        <!-- Inbound Email-to-Issue -->
        <div class="card card-body" style="max-width:820px;">
          <div style="font-weight:700;margin-bottom:6px;display:flex;align-items:center;gap:6px;">${ICONS.mail} メール受信による課題起票</div>
          <p class="text-xs text-muted" style="margin:0;"><code>issues+${esc(projectKey.toLowerCase())}@&lt;メールドメイン&gt;</code> 宛てのメールから、このプロジェクトに課題を登録します。メールドメインは <code>void.config.ts</code> の <code>email.from</code> のドメインで、<code>void deploy</code> が受信設定をします。ドメインがゾーンの apex なら <code>${esc(projectKey.toLowerCase())}@&lt;ドメイン&gt;</code> 宛ても受け付けます。件名に <code>[${esc(projectKey)}-12]</code> のように課題キーを含めると、その課題にコメントとして追記します。</p>
        </div>
      `;
    } else if (tab === 'migration') {
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">データのインポート・エクスポート</h2>
        <div class="flex" style="flex-direction:column;gap:16px;max-width:780px;">
          <div class="card">
            <div class="card-header"><span>1. プロジェクトJSONのエクスポート・インポート</span></div>
            <div class="card-body">
              <p class="text-sm text-muted" style="margin-top:0;">このプロジェクトを <code>tasklog-export-v1</code> 形式の JSON として書き出せます。取り込みは単体プロジェクト形式（<code>tasklog-export-v1</code>）と複数プロジェクト形式（<code>tasklog-space-export-v1</code>）の両方に対応しています。</p>
              <div class="flex gap-2 items-center" style="flex-wrap:wrap;">
                <a class="btn btn-sm" href="/api/projects/${encodeURIComponent(projectKey)}/export/json">${ICONS.upload} このプロジェクトをJSONエクスポート</a>
                <label class="btn btn-primary btn-sm" style="cursor:pointer;">
                  ${ICONS.download} JSONからインポート（単体 / 複数プロジェクト対応）
                  <input type="file" id="mig-json-file" accept=".json" style="display:none;" />
                </label>
                <a href="/space-settings?tab=api" data-nav="/space-settings?tab=api" class="btn btn-sm">${ICONS.key} APIキーを確認・発行</a>
              </div>
              <p class="text-xs text-muted" style="margin:10px 0 0;">JSONには課題・コメント（変更履歴を含む）・Wiki・種別・状態・カテゴリー・マイルストーン・カスタム属性・関連課題・メンバーが入ります。ファイル・ドキュメント・テンプレート・Webhook・Git連携は含みません。</p>
            </div>
          </div>

          <div class="card">
            <div class="card-header"><span>2. 課題CSVの取り込み（UTF-8 / Shift_JIS 対応）</span></div>
            <div class="card-body flex gap-3 items-center" style="flex-wrap:wrap;">
              <label class="btn btn-sm" style="cursor:pointer;">
                ${ICONS.file} 課題CSVを取り込む（このプロジェクトに追加）
                <input type="file" id="mig-csv-file" accept=".csv" style="display:none;" />
              </label>
              <p class="text-xs text-muted" style="margin:0;flex-basis:100%;"><code>件名</code>（または <code>Summary</code>）列が必須です。詳細・種別・状態・優先度・完了理由・担当者・カテゴリー・マイルストーン・開始日・期限日・予定時間・実績時間・親課題・カスタム属性の列を自動で対応付けます。</p>
            </div>
          </div>

          <div class="card">
            <div class="card-header"><span>3. Backlog からの移行（CSV / ローカル CLI）</span></div>
            <div class="card-body">
              <p class="text-sm text-muted" style="margin-top:0;">課題のみを移す場合は、Backlog の課題一覧から出力した CSV（Shift_JIS / UTF-8）を上の「課題CSVを取り込む（このプロジェクトに追加）」からそのまま読み込めます。</p>
              <p class="text-sm text-muted">コメント・変更履歴・Wiki・親子課題・カスタム属性・メンバー構成までまとめて移す場合は、手元の端末で <code>tasklog</code> CLI を実行して Backlog API v2（読み取り専用）からポータブル JSON を書き出すか、そのまま Tasklog へ取り込みます。Backlog の API キーは手元の端末からのみ送信され、Tasklog サーバーには渡りません（添付ファイル・共有ファイルの本体や関連課題リンクは含みません）。</p>
              <div class="text-xs text-muted" style="margin:8px 0 4px;">ローカルに JSON を書き出して上の「JSONからインポート（単体 / 複数プロジェクト対応）」で取り込む場合:</div>
              <pre style="margin:0 0 10px;padding:10px;background:#f7f7f7;border:1px solid #e5e5e5;border-radius:4px;font-size:12px;overflow:auto;"><code>BACKLOG_API_KEY=... tasklog import backlog --domain example.backlog.com -p PROJ -o proj-export.json</code></pre>
              <div class="text-xs text-muted" style="margin:0 0 4px;"><code>tasklog auth login</code> 済みの環境から直接取り込む場合:</div>
              <pre style="margin:0 0 10px;padding:10px;background:#f7f7f7;border:1px solid #e5e5e5;border-radius:4px;font-size:12px;overflow:auto;"><code>BACKLOG_API_KEY=... tasklog import backlog --domain example.backlog.com -p PROJ</code></pre>
              <p class="text-xs text-muted" style="margin:0;">Backlog は株式会社ヌーラボの登録商標です。Tasklog は株式会社ヌーラボと提携・関係するものではありません。</p>
            </div>
          </div>

          <div class="card">
            <div class="card-header"><span>4. Jooto からの移行（ローカル CLI）</span></div>
            <div class="card-body">
              <p class="text-sm text-muted" style="margin-top:0;">Jooto の CSV や公開 API から新しいプロジェクトを作ります。リストは状態、タスクは課題になります。チェックリストとコメントも取り込めます。CSV には添付ファイル本体は含まれません。</p>
              <p class="text-sm text-muted">旧形式は CSV 1 つを指定します。新形式でコメントも移す場合は、タスクの CSV に続けてコメントの CSV を指定してください。</p>
              <div class="text-xs text-muted" style="margin:8px 0 4px;">先に件数と警告を確認し、JSON を保存して上の「JSONからインポート」で取り込む場合</div>
              <pre style="margin:0 0 10px;padding:10px;background:#f7f7f7;border:1px solid #e5e5e5;border-radius:4px;font-size:12px;overflow:auto;"><code>tasklog import jooto tasks.csv --dry-run
tasklog import jooto tasks.csv -o site.json</code></pre>
              <div class="text-xs text-muted" style="margin:0 0 4px;"><code>tasklog auth login</code> 済みの端末から直接取り込む場合（新形式の例）</div>
              <pre style="margin:0;padding:10px;background:#f7f7f7;border:1px solid #e5e5e5;border-radius:4px;font-size:12px;overflow:auto;"><code>tasklog import jooto tasks.csv comments.csv --target-key SITE</code></pre>
              <p class="text-sm text-muted" style="margin-bottom:0;">公開 API は環境変数 <code>JOOTO_API_KEY</code> を設定し、<code>tasklog import jooto --api --list-projects</code> で一覧を取得します。組織情報の SQLite・ZIP は実験的対応です。<code>tasklog import jooto --help</code> で手順を確認できます。</p>
            </div>
          </div>
        </div>
      `;
    }

    container.innerHTML = `
      <div class="settings-2pane">
        <aside class="settings-nav-pane">
          <div class="settings-nav-group-title">${ICONS.settings} プロジェクト設定</div>
          ${navItems
            .map(
              (n) =>
                `<button type="button" class="settings-nav-item ${tab === n.id ? 'active' : ''}" data-stab="${n.id}">${esc(n.label)}</button>`
            )
            .join('')}
        </aside>
        <div class="settings-content-pane">${bodyHtml}</div>
      </div>
    `;

    container.querySelectorAll<HTMLElement>('[data-stab]').forEach((b) => {
      b.onclick = () => {
        tab = b.dataset.stab!;
        void load();
      };
    });

    if (tab === 'recurring' || tab === 'share') {
      const pane = container.querySelector<HTMLElement>('.settings-content-pane')!;
      if (tab === 'recurring') await renderRecurringIssuesPanel(pane, projectKey, meta);
      else await renderProjectSharesPanel(pane, projectKey);
      return;
    }

    const reloadWithMeta = async () => {
      if (reloadMeta) await reloadMeta();
      await load();
    };

    // General form
    const genForm = container.querySelector<HTMLFormElement>('#proj-general-form');
    if (genForm) {
      genForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const fd = new FormData(genForm);
        const body: Record<string, unknown> = Object.fromEntries(fd.entries());
        for (const [name] of PROJECT_FEATURES) {
          body[name] = !!(genForm.elements.namedItem(name) as HTMLInputElement).checked;
        }
        await api(`/api/projects/${encodeURIComponent(projectKey)}`, { method: 'PATCH', body });
        toast('プロジェクト設定を保存しました');
        await refreshView(reloadWithMeta);
      };
      container.querySelector<HTMLElement>('#del-project-btn')!.onclick = async () => {
        if (!confirm(`プロジェクト ${projectKey} と全データを完全に削除しますか？`)) return;
        await api(`/api/projects/${encodeURIComponent(projectKey)}`, { method: 'DELETE' });
        toast('プロジェクトを削除しました');
        navigate('/');
      };
    }

    // Theme picker (instant save + live CSS update!)
    container.querySelectorAll<HTMLElement>('[data-pick-theme]').forEach((btn) => {
      btn.onclick = async () => {
        const theme = btn.dataset.pickTheme!;
        await api(`/api/projects/${encodeURIComponent(projectKey)}`, { method: 'PATCH', body: { theme } });
        const shell = document.querySelector('.app-shell');
        if (shell) shell.setAttribute('data-project-theme', theme);
        toast(`テーマを「${state.themes.find((t) => t.id === theme)?.name || theme}」に変更しました`);
        await refreshView(reloadWithMeta);
      };
    });

    const bindPost = (sel: string, path: string) => {
      const f = container.querySelector<HTMLFormElement>(sel);
      if (!f) return;
      f.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const body: Record<string, unknown> = Object.fromEntries(new FormData(f).entries());
        try {
          await api(path, { method: 'POST', body });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast('追加しました');
        f.reset();
        await refreshView(reloadWithMeta);
      };
    };

    bindPost('#add-member-form', `/api/projects/${encodeURIComponent(projectKey)}/members`);
    const addTeamForm = container.querySelector<HTMLFormElement>('#add-team-form');
    if (addTeamForm) {
      addTeamForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        let res: ApiData;
        try {
          res = await api(`/api/projects/${encodeURIComponent(projectKey)}/members`, {
            method: 'POST',
            body: { team_id: Number(addTeamForm.team_id.value) },
          });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast(res.added ? `${res.team} の ${res.added} 名を追加しました` : `${res.team} のメンバーは全員参加済みです`);
        await refreshView(reloadWithMeta);
      };
    }
    bindPost('#add-type-form', `/api/projects/${encodeURIComponent(projectKey)}/issue-types`);
    bindPost('#add-ms-form', `/api/projects/${encodeURIComponent(projectKey)}/milestones`);
    bindPost('#add-cf-form', `/api/projects/${encodeURIComponent(projectKey)}/custom-fields`);
    const cfTypeSel = container.querySelector<HTMLSelectElement>('#cf-type-sel');
    const cfOptionsIn = container.querySelector<HTMLTextAreaElement>('#cf-options-in');
    if (cfTypeSel && cfOptionsIn) {
      const showOptions = () => {
        const isSelect = cfTypeSel.value === 'select';
        cfOptionsIn.style.display = isSelect ? '' : 'none';
        cfOptionsIn.required = isSelect;
      };
      cfTypeSel.onchange = showOptions;
      // A reset changes the type without a change event, and only after its own event.
      cfTypeSel.form?.addEventListener('reset', () => setTimeout(showOptions));
    }
    bindPost('#add-template-form', `/api/projects/${encodeURIComponent(projectKey)}/templates`);

    // Outbound Webhook bindings
    const whForm = container.querySelector<HTMLFormElement>('#add-webhook-form');
    if (whForm) {
      whForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const fd = new FormData(whForm);
        const events = fd.getAll('events');
        const body: Record<string, unknown> = Object.fromEntries(fd.entries());
        body.events = events;
        try {
          await api(`/api/projects/${encodeURIComponent(projectKey)}/webhooks`, { method: 'POST', body });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast('Webhookを追加しました');
        whForm.reset();
        await refreshView(load);
      };
    }
    container.querySelectorAll<HTMLElement>('[data-test-wh]').forEach((b) => {
      b.onclick = async () => {
        toast('テスト送信を実行中...');
        let res: ApiData;
        try {
          res = await api(`/api/projects/${encodeURIComponent(projectKey)}/webhooks/${b.dataset.testWh}/test`, { method: 'POST' });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        const d = res.delivery;
        toast(
          d.ok ? `送信成功: HTTP ${d.status_code} (${d.duration_ms}ms)` : `送信失敗: HTTP ${d.status_code} ${d.response_excerpt || ''}`,
          d.ok ? 'success' : 'error'
        );
        await refreshView(load);
      };
    });
    container.querySelectorAll<HTMLElement>('[data-toggle-wh]').forEach((b) => {
      b.onclick = async () => {
        const nextActive = b.dataset.whActive !== '1';
        await api(`/api/projects/${encodeURIComponent(projectKey)}/webhooks/${b.dataset.toggleWh}`, {
          method: 'PATCH',
          body: { active: nextActive },
        });
        toast(nextActive ? 'Webhookを有効化しました' : 'Webhookを停止しました');
        await refreshView(load);
      };
    });
    container.querySelectorAll<HTMLElement>('[data-log-wh]').forEach((b) => {
      b.onclick = async () => {
        const res = await api(`/api/projects/${encodeURIComponent(projectKey)}/webhooks/${b.dataset.logWh}/deliveries`);
        const list = res.deliveries || [];
        openModal(
          'Webhook 送信履歴（直近20件）',
          list.length
            ? `<table class="data-table"><thead><tr><th>日時</th><th>イベント</th><th>結果</th><th>応答時間</th></tr></thead><tbody>${list
                .map(
                  (d: ApiData) =>
                    `<tr><td class="text-xs">${esc(formatDateTime(d.created_at))}</td><td><code>${esc(d.event)}</code></td><td style="color:${d.ok ? '#00836b' : '#d9383a'};font-weight:700;">${d.status_code ? `HTTP ${d.status_code}` : esc(d.response_excerpt || '結果不明')}${!d.status_code && d.delivery_id ? `<br><code>${esc(d.delivery_id)}</code>` : ''}</td><td class="text-xs">${d.duration_ms}ms</td></tr>`
                )
                .join('')}</tbody></table>`
            : '<div class="empty-state">送信履歴はまだありません</div>'
        );
      };
    });

    const bindDel = (attr: string, pathPrefix: string) => {
      container.querySelectorAll<HTMLElement>(`[data-${attr}]`).forEach((btn) => {
        btn.onclick = async () => {
          if (!confirm('削除しますか？')) return;
          await api(`${pathPrefix}/${btn.getAttribute(`data-${attr}`)}`, { method: 'DELETE' });
          toast('削除しました');
          await refreshView(reloadWithMeta);
        };
      });
    };
    bindDel('rm-mem', `/api/projects/${encodeURIComponent(projectKey)}/members`);
    bindDel('del-type', `/api/projects/${encodeURIComponent(projectKey)}/issue-types`);
    bindSettingsLists(container, projectKey, projectId);
    bindDel('del-ms', `/api/projects/${encodeURIComponent(projectKey)}/milestones`);
    bindDel('del-cf', `/api/projects/${encodeURIComponent(projectKey)}/custom-fields`);
    bindDel('del-tpl', `/api/projects/${encodeURIComponent(projectKey)}/templates`);
    bindDel('del-wh', `/api/projects/${encodeURIComponent(projectKey)}/webhooks`);

    // Migration handlers
    const jsonInput = container.querySelector<HTMLInputElement>('#mig-json-file');
    if (jsonInput) {
      jsonInput.onchange = async (e: Event) => {
        const input = e.target as HTMLInputElement;
        const file = input.files?.[0];
        if (!file) return;
        // Picking the same file again, after an import that was refused, has to fire this handler again.
        input.value = '';
        try {
          const parsed = JSON.parse(await file.text());
          const exported = exportedUsersOf(parsed);
          const picked =
            exported.length > 0 ? await chooseUserLinks(exported) : { userLinks: {}, expectedUserLinks: {}, overrideUserLinks: [] };
          if (!picked) return;
          const res = await api('/api/migration/json/import', { method: 'POST', body: importRequestBody(parsed, picked) });
          if (res.multiProject) {
            const invited = res.users?.invited ? `（招待待ち ${res.users.invited}人）` : '';
            toast(`${res.projects.length}プロジェクトを一括インポートしました！${invited}`);
            navigate('/');
          } else {
            toast(
              `インポート完了: ${res.project.project_key} (課題 ${res.counts.issues}件 / コメント ${res.counts.comments}件${invitedNote(res)})`
            );
            navigate(`/projects/${res.project.project_key}`);
          }
        } catch (err) {
          toast((err as Error).message, 'error');
        }
      };
    }

    const csvInput = container.querySelector<HTMLInputElement>('#mig-csv-file');
    if (csvInput) {
      csvInput.onchange = async (e: Event) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) return;
        try {
          const csv = decodeCsvBytes(await file.arrayBuffer());
          const res = await api(`/api/projects/${encodeURIComponent(projectKey)}/import/csv`, { method: 'POST', body: { csv } });
          toast(`CSVから ${res.imported} 件の課題を取り込みました${res.skipped ? `（${res.skipped}件は取り込めませんでした）` : ''}`);
          navigate(`/projects/${projectKey}/issues`);
          const notes: string[] = res.warnings;
          if (notes.length > 0 || res.ignoredColumns.length > 0) {
            openModal(
              'CSV取り込みの結果',
              `${notes.length > 0 ? `<ul class="text-sm" style="margin:0 0 12px;padding-left:20px;">${notes.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}${
                res.ignoredColumns.length > 0
                  ? `<p class="text-xs text-muted" style="margin:0;">読み込まなかった列: ${esc(res.ignoredColumns.join('、'))}</p>`
                  : ''
              }`
            );
          }
        } catch (err) {
          toast((err as Error).message, 'error');
        }
      };
    }
  }

  await load();
}

function showProjectShareUrl(url: string, withPassword: boolean): void {
  // Keep every one-time URL in its own top-layer dialog so a slow response never replaces another URL or open modal.
  let dlg = document.querySelector<HTMLDialogElement>('#pshare-result-dialog[open]');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'pshare-result-dialog';
    dlg.className = 'tasklog-dialog';
    dlg.setAttribute('closedby', 'any');
    dlg.innerHTML = `
      <div class="modal-header">
        <h1>共有リンクを作成しました</h1>
        <button type="button" class="icon-btn" id="pshare-result-close" aria-label="閉じる">${ICONS.close}</button>
      </div>
      <div class="modal-body"><div class="share-modal-body" id="pshare-result-list"></div></div>
    `;
    dlg.addEventListener('close', () => dlg!.remove());
    dlg.querySelector<HTMLElement>('#pshare-result-close')!.onclick = () => dlg!.close();
    document.body.appendChild(dlg);
    dlg.showModal();
  }
  const box = document.createElement('div');
  box.className = 'share-url-box';
  box.innerHTML = `
    <strong style="font-size:12px;color:#334155;">共有URL</strong>
    <div class="share-url-row">
      <input class="form-control" readonly value="${esc(url)}" aria-label="共有URL" />
      <button type="button" class="btn btn-sm">${ICONS.copy} コピー</button>
    </div>
    <div class="text-xs text-muted">このURLは今だけ表示されます。閉じると再表示できません。${withPassword ? 'パスワードは別の方法で伝えてください。' : ''}</div>
  `;
  box.querySelector<HTMLElement>('button')!.onclick = () => void copyText(url, '共有URLをコピーしました');
  dlg.querySelector<HTMLElement>('#pshare-result-list')!.appendChild(box);
}

async function renderProjectSharesPanel(pane: HTMLElement, projectKey: string): Promise<void> {
  const sharesPath = `/api/projects/${encodeURIComponent(projectKey)}/shares`;
  const { links }: { links: ApiData[] } = await api(sharesPath);
  const rows = links
    .map(
      (l) => `<tr>
        <td class="text-xs text-muted">#${l.id}</td>
        <td class="text-sm">${l.has_password ? `${ICONS.lock} パスワード` : 'リンクを知っている全員'}</td>
        <td class="text-xs text-muted">${esc(l.created_by_name || '')}<br>${esc(formatDateTime(l.created_at).slice(0, 16))}</td>
        <td><button type="button" class="btn btn-xs share-btn-danger" data-unshare="${l.id}">${ICONS.trash} 削除</button></td>
      </tr>`
    )
    .join('');
  pane.innerHTML = `
    <h2 style="margin:0 0 12px;font-size:17px;">共有リンク</h2>
    <p class="text-xs text-muted" style="margin-top:0;">ログインせずにこのプロジェクトを閲覧できる URL を作ります。URL は作成した直後にだけ表示されます。</p>
    <form id="add-share-form" class="card card-body mb-3 share-toggle-list" style="max-width:820px;">
      <div class="form-label">開ける人</div>
      <label class="share-toggle-item"><input type="radio" name="access" value="open" checked /><span>リンクを知っている全員</span></label>
      <label class="share-toggle-item"><input type="radio" name="access" value="password" /><span>パスワードを知っている人</span></label>
      <input class="form-control" type="password" name="password" placeholder="パスワード（8〜128文字）" maxlength="128" autocomplete="new-password" style="max-width:320px;" hidden />
      <div><button type="submit" class="btn btn-primary btn-sm">${ICONS.link} 共有リンクを作成</button></div>
    </form>
    ${
      links.length
        ? `<table class="data-table" style="max-width:820px;border:1px solid #e5e5e5;">
            <thead><tr><th style="width:60px;">ID</th><th>開ける人</th><th>作成者 / 作成日</th><th style="width:90px;"></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>`
        : '<div class="text-xs text-muted">共有リンクはまだありません。</div>'
    }
  `;
  const form = pane.querySelector<HTMLFormElement>('#add-share-form')!;
  const locked = () => (form.elements.namedItem('access') as RadioNodeList).value === 'password';
  form.onchange = () => {
    form.password.hidden = !locked();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const withPassword = locked();
    const button = form.querySelector('button')!;
    const userId = state.user?.id;
    button.disabled = true;
    try {
      const created = await api(sharesPath, { method: 'POST', body: withPassword ? { password: form.password.value } : {} });
      if (state.user?.id !== userId) return;
      showProjectShareUrl(`${location.origin}/${created.share_path}`, withPassword);
      await renderProjectSharesPanel(pane, projectKey);
    } catch (err) {
      button.disabled = false;
      toast((err as Error).message, 'error');
    }
  };
  pane.querySelectorAll<HTMLElement>('[data-unshare]').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm('この共有リンクを削除しますか？URLを知っている人も開けなくなります。')) return;
      try {
        await api(`${sharesPath}/${btn.dataset.unshare}`, { method: 'DELETE' });
        toast('共有リンクを削除しました');
        await renderProjectSharesPanel(pane, projectKey);
      } catch (err) {
        toast((err as Error).message, 'error');
      }
    };
  });
}

/** A person an export file names, as the user-linking dialog lists them. */
interface ExportedUser {
  ref: string;
  name: string;
  email: string;
}

export function exportedUsersOf(parsed: ApiData): ExportedUser[] {
  const bundles: ApiData[] = Array.isArray(parsed?.projects) ? parsed.projects : [parsed];
  const byRef = new Map<string, ExportedUser>();
  for (const bundle of bundles) {
    for (const list of [bundle?.users, bundle?.space_admins, bundle?.authors]) {
      if (!Array.isArray(list)) continue;
      for (const u of list) {
        const ref = String(u?.ref ?? '').trim();
        if (!ref || byRef.has(ref)) continue;
        byRef.set(ref, {
          ref,
          name: String(u.name || ref),
          email: String(u.email || '')
            .trim()
            .toLowerCase(),
        });
      }
    }
  }
  return [...byRef.values()];
}

export interface ChosenUserLinks {
  userLinks: Record<string, number | null>;
  expectedUserLinks: Record<string, number>;
  overrideUserLinks: string[];
}

export function importRequestBody(parsed: ApiData, picked: ChosenUserLinks): ApiData {
  return {
    ...parsed,
    user_links: picked.userLinks,
    expected_user_links: picked.expectedUserLinks,
    override_user_links: picked.overrideUserLinks,
  };
}

// The server invites only an address of this shape (`validEmail` in server/users.ts).
const INVITABLE_EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * Asks which Tasklog user each exported user stands for, preselecting the user with the same email address.
 * Returns explicit `userLinks` overrides, `overrideUserLinks` refs switched to another account in the dialog,
 * and `expectedUserLinks` for untouched email matches shown in the dialog (unmatched refs are linked by email
 * server-side or invited when missing), or null when cancelled.
 */
export async function chooseUserLinks(exported: ExportedUser[]): Promise<ChosenUserLinks | null> {
  const admin = isSpaceAdmin();
  const [active, invited] = await Promise.all([
    api('/api/users'),
    admin ? api('/api/users?status=invited') : Promise.resolve({ users: [] }),
  ]);
  const candidates: { id: number; name: string; email: string; invited: boolean }[] = [
    ...active.users.map((u: ApiData) => ({ id: u.id, name: u.name, email: u.email, invited: false })),
    ...invited.users.map((u: ApiData) => ({ id: u.id, name: u.name, email: u.email, invited: true })),
  ];
  const rows = exported
    .map((u) => {
      const normalizedEmail = (u.email || '').trim().toLowerCase();
      const match = candidates.find((cand) => normalizedEmail && cand.email.trim().toLowerCase() === normalizedEmail);
      const canInvite = admin && INVITABLE_EMAIL.test(normalizedEmail) && !match;
      const options = [
        canInvite ? '<option value="invite" selected>招待待ちとして追加</option>' : '',
        `<option value="none" ${!match && !canInvite ? 'selected' : ''}>割り当てない（担当者なし）</option>`,
        ...candidates.map(
          (cand) =>
            `<option value="${cand.id}" ${cand === match ? 'selected' : ''}>${esc(cand.name)}${cand.invited ? '（招待待ち）' : ''} (${esc(cand.email)})</option>`
        ),
      ].join('');
      return `<tr>
          <td><div>${esc(u.name)}</div><div class="text-xs text-muted">${esc(normalizedEmail)}</div></td>
          <td><select class="form-control" data-user-ref="${esc(u.ref)}" data-default-id="${match ? match.id : ''}">${options}</select></td>
        </tr>`;
    })
    .join('');

  return new Promise((resolve) => {
    let submitted = false;
    openModal(
      'ユーザーの割り当て',
      `<p class="text-sm text-muted" style="margin-top:0;">メールアドレスが一致する人は自動で選んであります。${admin ? '課題の担当者・登録者・コメントの投稿者に反映されます。' : '課題の担当者に反映されます。'}</p>
       ${admin ? '' : '<p class="text-sm">スペース管理者でないため新しいユーザーは追加できません。一致しない人は割り当てずに取り込みます。担当者は割り当てどおりになりますが、課題の登録者とコメントの投稿者はあなたになります。元の登録者・投稿者のまま取り込むときは、スペース管理者が実行してください。</p>'}
       <div style="max-height:55vh;overflow:auto;">
         <table class="data-table">
           <thead><tr><th>取り込み元のユーザー</th><th style="width:55%;">Tasklogのユーザー</th></tr></thead>
           <tbody>${rows}</tbody>
         </table>
       </div>
       <div class="flex gap-2" style="justify-content:flex-end;margin-top:14px;">
         <button type="button" class="btn" id="user-links-cancel">キャンセル</button>
         <button type="button" class="btn btn-primary" id="user-links-submit">取り込みを開始</button>
       </div>`,
      (dlg, close) => {
        dlg.addEventListener('close', () => {
          if (!submitted) resolve(null);
        });
        dlg.querySelector<HTMLElement>('#user-links-cancel')!.onclick = close;
        dlg.querySelector<HTMLElement>('#user-links-submit')!.onclick = () => {
          const userLinks: Record<string, number | null> = Object.create(null);
          const expectedUserLinks: Record<string, number> = Object.create(null);
          const overrideUserLinks: string[] = [];
          dlg.querySelectorAll<HTMLSelectElement>('[data-user-ref]').forEach((sel) => {
            const ref = sel.dataset.userRef!;
            if (sel.value === 'invite') return;
            if (sel.dataset.defaultId && sel.value === sel.dataset.defaultId) {
              expectedUserLinks[ref] = Number(sel.value);
              return;
            }
            const targetId = sel.value === 'none' ? null : Number(sel.value);
            userLinks[ref] = targetId;
            if (targetId !== null) overrideUserLinks.push(ref);
          });
          submitted = true;
          close();
          resolve({ userLinks, expectedUserLinks, overrideUserLinks });
        };
      }
    );
  });
}

/** The import toast's note on the accounts the import added. */
function invitedNote(res: ApiData): string {
  const n = res.users?.invited || 0;
  return n > 0 ? ` / 招待待ち ${n}人` : '';
}

const ADMIN_SPACE_TABS = new Set(['space', 'usage']);
const ROLE_LABELS: Record<string, string> = { admin: '管理者', member: '一般', guest: 'ゲスト' };
const ACCOUNT_SECURITY_TABS = new Set(['password', 'mfa', 'login-history']);

const SPACE_TABS = ['space', 'usage', 'users', 'teams', 'password', 'mfa', 'login-history', 'api', 'projects'];

export async function renderSpaceSettings(container: HTMLElement, initialTab = 'space') {
  let tab = SPACE_TABS.find((t) => t === initialTab) ?? 'space';

  async function load() {
    if (!isSpaceAdmin() && ADMIN_SPACE_TABS.has(tab)) tab = 'api';
    const [me, usersRes, teamsRes, projsRes, usage, spaceRes, apiKeysRes] = await Promise.all([
      api('/api/bootstrap'),
      tab === 'users' || tab === 'teams' ? api('/api/users') : Promise.resolve({ users: [] }),
      tab === 'teams' ? api('/api/teams').catch(() => ({ teams: [] })) : Promise.resolve({ teams: [] }),
      tab === 'projects' ? api('/api/projects') : Promise.resolve({ projects: [] }),
      tab === 'usage' ? api('/api/space/usage').catch(() => null) : Promise.resolve(null),
      tab === 'space' ? api('/api/space').catch(() => null) : Promise.resolve(null),
      tab === 'api' ? api('/api/users/me/api-keys') : Promise.resolve(null),
    ]);
    state.space = me.space;
    state.user = me.user;
    const isAdmin = isSpaceAdmin();
    if (!isAdmin && ADMIN_SPACE_TABS.has(tab)) tab = 'api';
    const space = spaceRes?.space || null;
    const users = usersRes.users || [];
    const teams = teamsRes.teams || [];
    const projects = projsRes.projects || [];
    const resolvedApiKeys = tab === 'api' ? (apiKeysRes ?? (await api('/api/users/me/api-keys'))).api_keys : [];
    // The key itself stays out of the command, so that copying it does not put a secret into the shell history.
    const mcpCommand = `claude mcp add --transport http tasklog ${location.origin}/api/mcp --header "Authorization: Bearer $TASKLOG_API_KEY"`;

    let bodyHtml = '';
    if (tab === 'space') {
      bodyHtml = `
        <h2 style="margin:0 0 12px;font-size:17px;">スペースの編集</h2>
        <div class="mb-3">
          <a href="/org" data-nav="/org" class="btn btn-sm" style="color:var(--link);">組織の管理はこちらから</a>
        </div>
        <form id="space-form" style="max-width:520px;">
          <div class="form-group">
            <label class="form-label">スペース名（ヘッダーとダッシュボードに表示）</label>
            <input class="form-control" name="space_name" value="${esc(space.space_name)}" maxlength="100" required />
          </div>
          <div class="form-group">
            <label class="form-label">デフォルトテーマ（プロジェクトの外の画面）</label>
            <select class="form-control" name="theme">
              ${optionsHtml(state.themes, space.theme)}
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">スペース共通 GitHub Personal Access Token（${space.has_github_token ? '設定済み' : '未設定'}）</label>
            <input class="form-control" type="password" name="github_default_token" placeholder="${space.has_github_token ? '変更する場合のみ入力' : 'ghp_...'}" />
            <div class="text-xs text-muted mt-2">スペース管理者が連携したリポジトリのうち、トークンを登録していないもので、GitHub API の呼び出しに使います。</div>
            ${
              space.has_github_token
                ? `<label class="flex items-center gap-2 mt-2" style="cursor:pointer;"><input type="checkbox" name="clear_github_default_token" /> 保存済みのトークンを削除する</label>`
                : ''
            }
          </div>
          <div class="form-group">
            <label class="flex items-center gap-2" style="cursor:pointer;">
              <input type="checkbox" name="allow_signup" ${space.allow_signup ? 'checked' : ''} /> 新規ユーザーのセルフ登録を許可する（登録後は管理者の承認が必要）
            </label>
          </div>
          <button type="submit" class="btn btn-primary" style="min-width:110px;">保存</button>
        </form>
      `;
    } else if (tab === 'usage') {
      const mb = (usage.storageBytes / (1024 * 1024)).toFixed(2);
      const pct = Math.min(100, (usage.storageBytes / usage.storageQuotaBytes) * 100).toFixed(2);
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">容量使用状況（Cloudflare D1 & R2）</h2>
        <div style="max-width:680px;">
          <div class="card card-body mb-3">
            <div class="flex justify-between mb-2">
              <strong>Cloudflare R2 ファイルストレージ</strong>
              <span><strong>${mb} MB</strong> / 10 GB（無料枠）</span>
            </div>
            <div style="height:10px;background:#e5e5e5;border-radius:5px;overflow:hidden;">
              <div style="height:100%;width:${Math.max(1, Number(pct))}%;background:var(--brand-primary);"></div>
            </div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(3, 1fr);gap:12px;">
            ${[
              ['プロジェクト', usage.projects],
              ['総課題数', usage.issues],
              ['コメント数', usage.comments],
              ['Wiki / ドキュメント', `${usage.wikis} / ${usage.documents}`],
              ['ユーザー数', usage.users],
              ['添付・共有ファイル', usage.files],
            ]
              .map(
                ([lbl, val]) =>
                  `<div class="card card-body" style="text-align:center;"><div class="text-xs text-muted">${lbl}</div><div style="font-size:24px;font-weight:700;color:var(--link);">${val}</div></div>`
              )
              .join('')}
          </div>
          <div class="auth-hint mt-3">
            <strong>運用コスト目安:</strong> Cloudflare Workers Paid プラン（月額 $5）で、1,000万リクエスト/月・D1 250億行読取/月・R2 10GB（転送料 $0）が利用でき、ユーザー数・プロジェクト数無制限で運用可能です。
          </div>
        </div>
      `;
    } else if (ACCOUNT_SECURITY_TABS.has(tab)) {
      bodyHtml = '<div id="account-security-pane"></div>';
    } else if (tab === 'users') {
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">ユーザー管理 (${users.length}名)</h2>
        ${
          state.user?.role === 'admin'
            ? `<form id="create-user-form" class="card card-body mb-3" style="max-width:740px;">
                <div style="font-weight:700;font-size:13px;margin-bottom:10px;">新しいユーザーを追加</div>
                <div class="flex gap-2" style="flex-wrap:wrap;">
                  <input class="form-control" name="name" required placeholder="氏名" style="width:150px;" />
                  <input class="form-control" name="email" type="email" required placeholder="メールアドレス" style="width:200px;" />
                  <input class="form-control" name="password" type="password" required minlength="${me.passwordMinLength || 8}" placeholder="初期パスワード(${me.passwordMinLength || 8}文字〜)" style="width:165px;" />
                  <select class="form-control" name="role" style="width:110px;">
                    <option value="member">メンバー</option>
                    <option value="admin">管理者</option>
                    <option value="guest">ゲスト</option>
                  </select>
                  <button type="submit" class="btn btn-primary">追加</button>
                </div>
              </form>`
            : ''
        }
        <table class="data-table" style="max-width:740px;border:1px solid #e5e5e5;">
          <thead><tr><th>氏名</th><th>ユーザーID</th><th>メール</th><th>権限</th></tr></thead>
          <tbody>
            ${users.map((u: ApiData) => `<tr><td><div class="flex items-center gap-2">${avatarHtml(u.name, u.avatar_color, 'avatar-sm')} <strong>${esc(u.name)}</strong></div></td><td><code>@${esc(u.user_id)}</code></td><td class="text-muted">${esc(u.email)}</td><td>${esc(ROLE_LABELS[u.role] || u.role)}</td></tr>`).join('')}
          </tbody>
        </table>
      `;
    } else if (tab === 'teams') {
      bodyHtml = `
        <h2 style="margin:0 0 6px;font-size:17px;">チーム管理 (${teams.length})</h2>
        <p class="text-xs text-muted" style="margin:0 0 14px;">チームは、プロジェクト設定の「参加ユーザー」でメンバーをまとめて追加するときに使います。</p>
        ${
          isAdmin
            ? `<form id="create-team-form" class="flex gap-2 mb-3" style="max-width:520px;">
                <input class="form-control" name="name" required placeholder="新しいチーム名（例: フロントエンドチーム）" />
                <button type="submit" class="btn btn-primary">追加</button>
              </form>`
            : ''
        }
        <div style="max-width:640px;display:flex;flex-direction:column;gap:10px;">
          ${
            teams.length
              ? teams
                  .map((t: ApiData) => {
                    const members: ApiData[] = t.members || [];
                    const memberIds = new Set(members.map((m) => m.id));
                    return `
                  <div class="card card-body">
                    <div class="flex justify-between items-center">
                      <strong>${esc(t.name)}</strong>
                      ${isAdmin ? `<button type="button" class="btn btn-xs" data-del-team="${t.id}">削除</button>` : ''}
                    </div>
                    <div class="flex gap-2 mt-2" style="flex-wrap:wrap;">
                      ${
                        members.length
                          ? members
                              .map(
                                (m) =>
                                  `<span class="team-member-chip">${esc(m.name)}${isAdmin ? `<button type="button" data-remove-member="${t.id}" data-member-id="${m.id}" title="チームから外す" aria-label="${esc(m.name)} をチームから外す">×</button>` : ''}</span>`
                              )
                              .join('')
                          : '<span class="text-xs text-muted">メンバー未設定</span>'
                      }
                    </div>
                    ${
                      isAdmin
                        ? `<select class="form-control mt-2" data-add-member="${t.id}" style="max-width:260px;">
                            <option value="">+ メンバーを追加</option>
                            ${users
                              .filter((u: ApiData) => !memberIds.has(u.id))
                              .map((u: ApiData) => `<option value="${u.id}">${esc(u.name)} (@${esc(u.user_id)})</option>`)
                              .join('')}
                          </select>`
                        : ''
                    }
                  </div>
                `;
                  })
                  .join('')
              : '<div class="text-sm text-muted">チームはまだ作成されていません</div>'
          }
        </div>
      `;
    } else if (tab === 'api') {
      const apiKeys: ApiData[] = resolvedApiKeys;
      const mcpCommand = `claude mcp add --transport http tasklog ${location.origin}/api/mcp --header "Authorization: Bearer $TASKLOG_API_KEY"`;
      const keyRows = apiKeys
        .map(
          (k) => `
            <tr>
              <td class="apikeys-key">${esc(k.api_key)}</td>
              <td><button type="button" class="btn btn-xs" data-copy-api-key="${esc(k.api_key)}" title="コピー" aria-label="APIキーをコピー">${ICONS.copy}</button></td>
              <td class="apikeys-memo-cell">${esc(k.memo)}</td>
              <td>${esc(formatDateTime(k.created_at).slice(0, 10))}</td>
              <td>${k.expires_at ? esc(formatDateTime(k.expires_at).slice(0, 16)) : '無期限'}${k.expired ? '<span class="apikeys-expired">期限切れ</span>' : ''}</td>
              <td>${k.last_used_at ? esc(formatDateTime(k.last_used_at).slice(0, 16)) : '-'}</td>
              <td><button type="button" class="btn btn-xs" data-del-api-key="${k.id}" data-memo="${esc(k.memo)}">削除</button></td>
            </tr>`
        )
        .join('');
      bodyHtml = `
        <h2 style="margin:0 0 10px;font-size:17px;">APIの設定</h2>
        <div class="card card-body mb-3" style="max-width:620px;">
          <div style="font-weight:700;margin-bottom:8px;display:flex;align-items:center;gap:6px;">${ICONS.mail} メール通知設定</div>
          <label class="flex items-center gap-2" style="cursor:pointer;">
            <input type="checkbox" id="my-email-notif-chk" ${state.user?.email_notifications !== 0 ? 'checked' : ''} />
            <span>担当割当・@メンション・コメント時にメール通知を受け取る</span>
          </label>
        </div>
        <p class="text-sm text-muted mb-3">APIキーを使うと、REST API・<code>tasklog</code> CLI・AIエージェント（MCP）からTasklogを操作できます。リクエストの <code>X-API-Key</code> または Bearer トークンとして送ってください。エンドポイントURL: <code>${esc(location.origin)}</code></p>
        <section class="apikeys-section">
          <h3 class="apikeys-heading">新しいAPIキーを発行</h3>
          <form id="api-key-form" class="apikeys-form">
            <div class="form-group">
              <label class="form-label" for="api-key-memo">メモ</label>
              <input class="form-control apikeys-memo" id="api-key-memo" name="memo" maxlength="100" />
            </div>
            <div class="form-group">
              <label class="form-label" for="api-key-expiry">有効期限</label>
              <select class="form-control" id="api-key-expiry" name="expiry">
                <option value="">無期限</option>
                <option value="30">30日</option>
                <option value="90">90日</option>
                <option value="180">180日</option>
                <option value="year">1年</option>
                <option value="date">日付を指定</option>
              </select>
            </div>
            <div class="form-group" id="api-key-date-group" hidden>
              <label class="form-label" for="api-key-date">有効期限日</label>
              <input class="form-control" type="date" id="api-key-date" name="expiry_date" />
            </div>
            <button type="submit" class="btn btn-primary">登録</button>
          </form>
        </section>
        <section class="apikeys-section">
          <h3 class="apikeys-heading">登録されたAPIキー</h3>
          <table class="data-table apikeys-table">
            <thead><tr><th>APIキー</th><th>コピー</th><th>メモ</th><th>登録日</th><th>有効期限</th><th>最終利用日</th><th>削除</th></tr></thead>
            <tbody>${keyRows || '<tr><td colspan="7" class="text-muted">登録されたAPIキーはありません</td></tr>'}</tbody>
          </table>
        </section>
        <div class="card card-body mt-3" style="max-width:620px;">
          <div style="font-weight:700;margin-bottom:8px;">API・CLI・AIエージェント連携</div>
          <ul class="text-sm" style="margin:0 0 10px;padding-left:18px;line-height:1.9;">
            <li><a href="/api/docs" target="_blank" rel="noopener">APIリファレンス</a>（<a href="/api/openapi.json" target="_blank" rel="noopener">OpenAPI 3.1</a>）</li>
            <li>CLI: 環境変数 <code>TASKLOG_URL</code> と <code>TASKLOG_API_KEY</code> を設定するか、<code>tasklog auth login</code> を実行します</li>
            <li>MCPサーバー: <code>${esc(location.origin)}/api/mcp</code>（Streamable HTTP、APIキーを Bearer トークンとして送ります）</li>
          </ul>
          <label class="form-label">Claude Code に MCP サーバーとして登録するコマンド</label>
          <div class="flex gap-2">
            <input class="form-control" id="mcp-command-in" readonly value="${esc(mcpCommand)}" data-select-on-click style="font-family:ui-monospace,Menlo,monospace;font-size:12px;" />
            <button type="button" class="btn" id="copy-mcp-command">コピー</button>
          </div>
          <div class="text-xs text-muted mt-2">実行する前に、環境変数 <code>TASKLOG_API_KEY</code> に上のAPIキーを設定してください。</div>
        </div>
      `;
    } else if (tab === 'projects') {
      bodyHtml = `
        <h2 style="margin:0 0 14px;font-size:17px;">プロジェクト一覧 (${projects.length})</h2>
        <table class="data-table" style="max-width:740px;border:1px solid #e5e5e5;">
          <thead><tr><th>プロジェクト</th><th>キー</th><th>テーマ</th><th>操作</th></tr></thead>
          <tbody>
            ${projects
              .map(
                (p: ApiData) => `
              <tr>
                <td><a href="/projects/${esc(p.project_key)}" data-nav="/projects/${esc(p.project_key)}" style="font-weight:700;">${esc(p.name)}</a></td>
                <td><code>${esc(p.project_key)}</code></td>
                <td class="text-xs text-muted">${esc(state.themes.find((t) => t.id === p.theme)?.name || p.theme || '')}</td>
                <td>${canManageProject(p) ? `<a href="/projects/${esc(p.project_key)}/settings" data-nav="/projects/${esc(p.project_key)}/settings" class="btn btn-xs">設定</a>` : ''}</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      `;
    }

    container.innerHTML = `
      <div class="settings-2pane">
        <aside class="settings-nav-pane">
          ${
            isAdmin
              ? `<div class="settings-nav-group-title">${ICONS.settings} 全体設定</div>
          <button type="button" class="settings-nav-item ${tab === 'space' ? 'active' : ''}" data-sp-tab="space">スペース</button>
          <button type="button" class="settings-nav-item ${tab === 'usage' ? 'active' : ''}" data-sp-tab="usage">容量使用状況</button>`
              : ''
          }

          <div class="settings-nav-group-title">${ICONS.me} ユーザー設定</div>
          <button type="button" class="settings-nav-item ${tab === 'users' ? 'active' : ''}" data-sp-tab="users">ユーザー</button>
          <button type="button" class="settings-nav-item ${tab === 'teams' ? 'active' : ''}" data-sp-tab="teams">チーム</button>

          <div class="settings-nav-group-title">${ICONS.key} 個人設定</div>
          <button type="button" class="settings-nav-item ${tab === 'password' ? 'active' : ''}" data-sp-tab="password">パスワード</button>
          <button type="button" class="settings-nav-item ${tab === 'mfa' ? 'active' : ''}" data-sp-tab="mfa">2段階認証</button>
          <button type="button" class="settings-nav-item ${tab === 'login-history' ? 'active' : ''}" data-sp-tab="login-history">ログイン履歴</button>
          <button type="button" class="settings-nav-item ${tab === 'api' ? 'active' : ''}" data-sp-tab="api">APIの設定</button>

          <div class="settings-nav-group-title">${ICONS.files} プロジェクト設定</div>
          <button type="button" class="settings-nav-item ${tab === 'projects' ? 'active' : ''}" data-sp-tab="projects">プロジェクト</button>
        </aside>
        <div class="settings-content-pane">${bodyHtml}</div>
      </div>
    `;

    container.querySelectorAll<HTMLElement>('[data-sp-tab]').forEach((b) => {
      b.onclick = () => {
        tab = b.dataset.spTab!;
        void load();
      };
    });

    const securityPane = container.querySelector<HTMLElement>('#account-security-pane');
    if (securityPane) {
      const sec = await import('./account-security.ts');
      if (tab === 'password') sec.renderPasswordTab(securityPane, me.passwordMinLength || 8);
      else if (tab === 'mfa') await sec.renderMfaTab(securityPane);
      else await sec.renderLoginHistoryTab(securityPane);
    }

    const spaceForm = container.querySelector<HTMLFormElement>('#space-form');
    if (spaceForm) {
      spaceForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const body: Record<string, unknown> = Object.fromEntries(new FormData(spaceForm).entries());
        body.allow_signup = spaceForm.allow_signup.checked;
        body.clear_github_default_token = !!spaceForm.querySelector<HTMLInputElement>('[name="clear_github_default_token"]')?.checked;
        if (!body.github_default_token) delete body.github_default_token;
        let res: ApiData;
        try {
          res = await api('/api/space', { method: 'PATCH', body });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        state.space = { ...state.space, ...res.space };
        document.querySelector('.app-shell')?.setAttribute('data-project-theme', res.space.theme);
        toast('スペース設定を保存しました');
        await refreshView(load);
      };
    }

    const userForm = container.querySelector<HTMLFormElement>('#create-user-form');
    if (userForm) {
      userForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const body: Record<string, unknown> = Object.fromEntries(new FormData(userForm).entries());
        try {
          await api('/api/users', { method: 'POST', body });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast('ユーザーを追加しました');
        userForm.reset();
        await refreshView(load);
      };
    }

    const teamForm = container.querySelector<HTMLFormElement>('#create-team-form');
    if (teamForm) {
      teamForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const body: Record<string, unknown> = Object.fromEntries(new FormData(teamForm).entries());
        try {
          await api('/api/teams', { method: 'POST', body });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast('チームを作成しました');
        teamForm.reset();
        await refreshView(load);
      };
    }
    container.querySelectorAll<HTMLSelectElement>('[data-add-member]').forEach((sel) => {
      sel.onchange = async () => {
        if (!sel.value) return;
        try {
          await api(`/api/teams/${sel.dataset.addMember}/members`, { method: 'POST', body: { user_id: Number(sel.value) } });
          toast('メンバーを追加しました');
        } catch (err) {
          toast((err as Error).message, 'error');
        }
        await refreshView(load);
      };
    });
    container.querySelectorAll<HTMLElement>('[data-remove-member]').forEach((b) => {
      b.onclick = async () => {
        await api(`/api/teams/${b.dataset.removeMember}/members/${b.dataset.memberId}`, { method: 'DELETE' });
        toast('チームから外しました');
        await refreshView(load);
      };
    });
    container.querySelectorAll<HTMLElement>('[data-del-team]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('チームを削除しますか？')) return;
        await api(`/api/teams/${b.dataset.delTeam}`, { method: 'DELETE' });
        toast('削除しました');
        await refreshView(load);
      };
    });

    bindSelectOnClick(container);
    const copyMcp = container.querySelector<HTMLElement>('#copy-mcp-command');
    if (copyMcp) {
      copyMcp.onclick = () => {
        if (!window.isSecureContext) {
          toast('この接続ではクリップボードを使えません。コマンド文字列を選択してコピーしてください', 'error');
          return;
        }
        void copyText(mcpCommand, 'コマンドをコピーしました');
      };
    }
    container.querySelectorAll<HTMLElement>('[data-copy-api-key]').forEach((b) => {
      b.onclick = () => {
        if (!window.isSecureContext) {
          toast('この接続ではクリップボードを使えません。APIキーの文字列を選択してコピーしてください', 'error');
          return;
        }
        void copyText(b.dataset.copyApiKey!, 'APIキーをコピーしました');
      };
    });
    container.querySelectorAll<HTMLElement>('[data-del-api-key]').forEach((b) => {
      b.onclick = async () => {
        const label = b.dataset.memo ? `「${b.dataset.memo}」` : '';
        if (!confirm(`APIキー${label}を削除しますか？このキーを使っているクライアントやスクリプトは使えなくなります。`)) return;
        try {
          await api(`/api/users/me/api-keys/${b.dataset.delApiKey}`, { method: 'DELETE' });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast('APIキーを削除しました');
        await refreshView(load);
      };
    });
    const apiKeyForm = container.querySelector<HTMLFormElement>('#api-key-form');
    if (apiKeyForm) {
      const expirySelect = apiKeyForm.querySelector<HTMLSelectElement>('#api-key-expiry')!;
      const dateGroup = apiKeyForm.querySelector<HTMLElement>('#api-key-date-group')!;
      const dateInput = apiKeyForm.querySelector<HTMLInputElement>('#api-key-date')!;
      expirySelect.onchange = () => {
        dateGroup.hidden = expirySelect.value !== 'date';
        const today = new Date();
        dateInput.min = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      };
      apiKeyForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        let expiresAt: Date | null = null;
        if (expirySelect.value === 'date') {
          if (!dateInput.value) {
            toast('有効期限の日付を選択してください', 'error');
            return;
          }
          expiresAt = new Date(`${dateInput.value}T23:59:59`);
          if (Number.isNaN(expiresAt.getTime())) {
            toast('有効期限の日付が正しくありません', 'error');
            return;
          }
        } else if (expirySelect.value === 'year') {
          expiresAt = new Date();
          expiresAt.setFullYear(expiresAt.getFullYear() + 1);
        } else if (expirySelect.value) {
          expiresAt = new Date(Date.now() + Number(expirySelect.value) * 24 * 60 * 60 * 1000);
        }
        try {
          await api('/api/users/me/api-keys', {
            method: 'POST',
            body: { memo: apiKeyForm.memo.value, expires_at: expiresAt ? expiresAt.toISOString() : null },
          });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast('APIキーを登録しました');
        apiKeyForm.reset();
        dateGroup.hidden = true;
        await refreshView(load);
      };
    }
    const emailNotifChk = container.querySelector<HTMLInputElement>('#my-email-notif-chk');
    if (emailNotifChk) {
      emailNotifChk.onchange = async () => {
        const res = await api('/api/users/me', {
          method: 'PATCH',
          body: { email_notifications: emailNotifChk.checked },
        });
        state.user = res.user;
        toast(emailNotifChk.checked ? 'メール通知を有効にしました' : 'メール通知を無効にしました');
      };
    }
  }

  await load();
}
