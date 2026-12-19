import { api, bindSelectOnClick, state, esc, refreshView, toast, navigate, formatDateTime, ICONS } from '../api.ts';
import type { ApiData } from '../api.ts';
import '../css/email.css';
import '../css/org.css';
import { showUpdates } from '../updates.ts';
import { workersAiModels } from '../../spec/workers-ai.ts';

const PROVIDER_LABELS: Record<string, string> = {
  'dev-inbox': 'ローカル受信箱（開発サーバー）',
  'cloudflare-email': 'Cloudflare Email Service',
  'void-platform': 'Void プラットフォーム',
  resend: 'Resend',
};

function toggleSwitch(name: string, checked: unknown, label: string, hint = '') {
  return `
    <div class="toggle-row">
      <div>
        <div style="font-weight:600;color:#222;">${esc(label)}</div>
        ${hint ? `<div class="text-xs text-muted">${esc(hint)}</div>` : ''}
      </div>
      <label class="toggle-switch">
        <input type="checkbox" name="${esc(name)}" ${checked ? 'checked' : ''} />
        <span class="toggle-slider"></span>
      </label>
    </div>
  `;
}

export async function renderOrgSettings(container: HTMLElement, initialSection = 'access') {
  const navItems = [
    { id: 'access', label: 'アクセス管理' },
    { id: 'sso', label: 'シングルサインオン' },
    { id: 'users', label: 'ユーザー' },
    { id: 'provisioning', label: 'プロビジョニング' },
    { id: 'audit', label: '監査ログ' },
    { id: 'email', label: 'メールセキュリティ設定' },
    { id: 'ai', label: 'AIアシスタント' },
    { id: 'memory', label: '共有範囲・記憶の確認' },
    ...(state.canUpdate ? [{ id: 'updates', label: 'バージョンと更新' }] : []),
  ];
  let section = navItems.some((n) => n.id === initialSection) ? initialSection : 'access';
  let loadSeq = 0;

  async function saveOrgPatch(payload: Record<string, unknown>) {
    try {
      const res = await api('/api/org', { method: 'PATCH', body: payload });
      toast('組織設定を保存しました');
      return res.org;
    } catch (err) {
      toast((err as Error).message, 'error');
      return null;
    }
  }

  async function load() {
    const req = ++loadSeq;
    const currentSection = section;
    const [orgRes, spaceRes, usersRes, pendingRes, invitedRes, suspendedRes, emailStatus, failedMemories] = await Promise.all([
      api('/api/org'),
      currentSection === 'access' ? api('/api/space') : Promise.resolve({ space: state.space }),
      currentSection === 'users' ? api('/api/users') : Promise.resolve({ users: [] }),
      api('/api/users?status=pending'),
      currentSection === 'users' ? api('/api/users?status=invited') : Promise.resolve({ users: [] }),
      currentSection === 'users' ? api('/api/users?status=suspended') : Promise.resolve({ users: [] }),
      currentSection === 'email' ? api('/api/org/email-status') : Promise.resolve(null),
      currentSection === 'memory' ? api('/api/memories?status=all&sync_state=failed&limit=20') : Promise.resolve(null),
    ]);
    if (req !== loadSeq || container.isConnected === false) return;
    const org = orgRes.org;
    const space = spaceRes.space;
    const users = usersRes.users || [];
    const pendingUsers = pendingRes.users || [];
    const invitedUsers = invitedRes.users || [];
    const suspendedUsers = suspendedRes.users || [];
    state.pendingUsers = pendingUsers.length;

    let contentHtml = '';

    if (section === 'access') {
      contentHtml = `
        <h2 class="org-section-title">アクセス管理</h2>
        <form id="org-access-form" class="card">
          <div class="card-header"><span>アクセス制御・パスワードポリシー</span></div>
          <div class="card-body">
            ${toggleSwitch('ip_restriction_enabled', org.ip_restriction_enabled, 'IPアドレス制限を有効にする', '許可リストにないIPアドレスからは、ログインもAPIも使えなくなります')}
            <div class="form-group mt-2">
              <label class="form-label">許可するIPアドレス / CIDR（1行に1つ。IPv4・IPv6）</label>
              <textarea class="form-control" name="allowed_ips" style="min-height:80px;font-family:monospace;" placeholder="203.0.113.0/24&#10;198.51.100.42&#10;2001:db8::/32">${esc((org.allowed_ips || []).join('\n'))}</textarea>
              <div class="text-xs text-muted mt-2">いまの接続元: <code>${esc(orgRes.client_ip || '')}</code>。この接続元を含まない許可リストは保存できません。</div>
            </div>
            ${toggleSwitch('require_mfa', org.require_mfa, '2段階認証（MFA）を全メンバーに強制する', '2段階認証を設定していないメンバーは、設定が終わるまで Tasklog を使えません（SSO でのログインと API キーは対象外）')}
            ${toggleSwitch('allow_signup', space.allow_signup, '新規アカウントのセルフ登録を許可する', '無効にすると管理者招待またはSCIMプロビジョニングのみ許可されます')}
            <div class="flex gap-3 mt-3" style="flex-wrap:wrap;">
              <div class="form-group" style="width:200px;">
                <label class="form-label">パスワード最小文字数</label>
                <input class="form-control" type="number" min="6" max="32" name="password_min_length" value="${org.password_min_length || 8}" />
              </div>
              <div class="form-group" style="width:200px;">
                <label class="form-label">セッション有効期間（日）</label>
                <input class="form-control" type="number" min="1" max="365" name="session_timeout_days" value="${org.session_timeout_days || 30}" />
              </div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">アクセス設定を保存</button>
          </div>
        </form>
      `;
    } else if (section === 'sso') {
      contentHtml = `
        <h2 class="org-section-title">シングルサインオン</h2>
        <form id="org-sso-form" class="card">
          <div class="card-header"><span>OpenID Connect (SSO)</span></div>
          <div class="card-body">
            ${toggleSwitch('sso_enabled', org.sso_enabled, 'シングルサインオン（SSO）を有効にする', 'ログイン画面に IdP でのログインボタンを表示します。ログインできるのは、IdP が確認したメールアドレスと同じアドレスの有効なアカウントだけです')}
            ${toggleSwitch('sso_enforce', org.sso_enforce, 'SSOログインを強制する（管理者以外）', '管理者以外はパスワードでログインできなくなります。管理者は IdP の障害に備えてパスワードでもログインできます')}
            <div class="auth-hint mt-3 mb-3">
              <div><strong>リダイレクト URI（IdP に登録）:</strong> <code>${esc(location.origin)}/api/auth/sso/callback</code></div>
              <div class="text-xs text-muted mt-2">認可コードフロー（PKCE・nonce 付き）で連携します。スコープは openid email profile です。</div>
            </div>
            <div class="form-group">
              <label class="form-label">IdP プロバイダー名（ログインボタンに表示）</label>
              <input class="form-control" name="sso_provider_name" value="${esc(org.sso_provider_name)}" placeholder="例: Google Workspace / Okta / Entra ID" />
            </div>
            <div class="form-group">
              <label class="form-label">Issuer（ID トークンの iss と一致する値）*</label>
              <input class="form-control" name="sso_issuer" value="${esc(org.sso_issuer)}" placeholder="https://accounts.google.com" />
            </div>
            <div class="form-group">
              <label class="form-label">認可エンドポイント *</label>
              <input class="form-control" name="sso_login_url" value="${esc(org.sso_login_url)}" placeholder="https://accounts.google.com/o/oauth2/v2/auth" />
            </div>
            <div class="flex gap-3" style="flex-wrap:wrap;">
              <div class="form-group" style="flex:1;min-width:220px;">
                <label class="form-label">トークンエンドポイント *</label>
                <input class="form-control" name="sso_token_url" value="${esc(org.sso_token_url)}" placeholder="https://oauth2.googleapis.com/token" />
              </div>
              <div class="form-group" style="flex:1;min-width:220px;">
                <label class="form-label">UserInfo エンドポイント（ID トークンにメールがない IdP のみ）</label>
                <input class="form-control" name="sso_userinfo_url" value="${esc(org.sso_userinfo_url)}" placeholder="https://openidconnect.googleapis.com/v1/userinfo" />
              </div>
            </div>
            <div class="flex gap-3" style="flex-wrap:wrap;">
              <div class="form-group" style="flex:1;min-width:200px;">
                <label class="form-label">Client ID *</label>
                <input class="form-control" name="sso_client_id" value="${esc(org.sso_client_id)}" placeholder="client_id..." />
              </div>
              <div class="form-group" style="flex:1;min-width:200px;">
                <label class="form-label">Client Secret ${org.has_sso_client_secret ? '(設定済み)' : ''}</label>
                <input class="form-control" name="sso_client_secret" type="password" placeholder="${org.has_sso_client_secret ? '変更する場合のみ入力' : 'client_secret...'}" />
              </div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">SSO設定を保存</button>
          </div>
        </form>
      `;
    } else if (section === 'users') {
      const queueCard = (
        title: string,
        desc: string,
        list: ApiData[],
        extraCol: string,
        actionWidth: string,
        renderRow: (u: ApiData) => string
      ) =>
        list.length
          ? `<div class="card mb-3">
              <div class="card-header"><span>${esc(title)} (${list.length}人)</span></div>
              <div class="card-body">
                <p class="text-xs text-muted mb-3">${esc(desc)}</p>
                <table class="data-table">
                  <thead><tr><th>氏名</th><th>ユーザーID</th><th>メール</th>${extraCol}<th style="width:${actionWidth};">操作</th></tr></thead>
                  <tbody>
                    ${list
                      .map(
                        (u: ApiData) => `
                      <tr>
                        <td><strong>${esc(u.name)}</strong></td>
                        <td>@${esc(u.user_id)}</td>
                        <td class="text-muted">${esc(u.email)}</td>
                        ${renderRow(u)}
                      </tr>`
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>`
          : '';
      contentHtml = `
        <h2 class="org-section-title">ユーザー (${users.length}名)</h2>
        ${queueCard(
          '承認待ちのユーザー',
          '新規登録したユーザーは、承認するまでログインできません。',
          pendingUsers,
          '<th>登録日時</th>',
          '140px',
          (u) => `<td class="text-muted">${esc(formatDateTime(u.created_at))}</td>
            <td class="flex gap-2">
              <button type="button" class="btn btn-primary btn-xs" data-approve-user="${u.id}">承認</button>
              <button type="button" class="btn btn-xs" data-reject-user="${u.id}" style="color:#D9534F;">拒否</button>
            </td>`
        )}
        ${queueCard(
          '招待待ちのユーザー',
          '招待リンクを発行すると本人のメールアドレスに送り、同じリンクをコピーします。本人がリンクからパスワードを決めるとログインできます。有効期限は7日間で、再発行すると前のリンクは使えなくなります。',
          invitedUsers,
          '',
          '220px',
          (u) => `<td class="flex gap-2">
            <button type="button" class="btn btn-primary btn-xs" data-invite-user="${u.id}">招待リンクを送信・コピー</button>
            <button type="button" class="btn btn-xs" data-del-user="${u.id}" style="color:#D9534F;">削除</button>
          </td>`
        )}
        ${queueCard(
          '停止中のユーザー',
          'IdP が SCIM で無効化したユーザーです。ログインできず、API キーも使えません。IdP で有効に戻すか、ここで停止を解除するとログインできます。',
          suspendedUsers,
          '',
          '160px',
          (u) => `<td class="flex gap-2">
            <button type="button" class="btn btn-primary btn-xs" data-resume-user="${u.id}">停止を解除</button>
            <button type="button" class="btn btn-xs" data-del-user="${u.id}" style="color:#D9534F;">削除</button>
          </td>`
        )}
        <div class="card">
          <div class="card-header"><span>組織メンバー管理</span></div>
          <div class="card-body">
            <form id="org-invite-form" class="flex gap-2 mb-3" style="flex-wrap:wrap;">
              <input class="form-control" name="name" placeholder="氏名" required style="max-width:150px;" />
              <input class="form-control" name="email" type="email" placeholder="メールアドレス" required style="max-width:210px;" />
              <input class="form-control" name="password" type="password" placeholder="初期パスワード" required style="max-width:140px;" />
              <select class="form-control" name="role" style="width:120px;">
                <option value="member">一般</option>
                <option value="admin">管理者</option>
                <option value="guest">ゲスト</option>
              </select>
              <button type="submit" class="btn btn-primary btn-sm">+ ユーザー追加</button>
            </form>
            <table class="data-table">
              <thead><tr><th>氏名</th><th>ユーザーID</th><th>メール</th><th>権限</th><th style="width:150px;">2段階認証</th><th style="width:80px;">操作</th></tr></thead>
              <tbody>
                ${users
                  .map(
                    (u: ApiData) => `
                  <tr>
                    <td><strong>${esc(u.name)}</strong></td>
                    <td>@${esc(u.user_id)}</td>
                    <td class="text-muted">${esc(u.email)}</td>
                    <td>
                      <select class="form-control" data-user-role="${u.id}" ${u.id === state.user.id ? 'disabled title="自分の権限は変更できません"' : ''} style="width:110px;padding:3px 26px 3px 6px;">
                        <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>管理者</option>
                        <option value="member" ${u.role === 'member' ? 'selected' : ''}>一般</option>
                        <option value="guest" ${u.role === 'guest' ? 'selected' : ''}>ゲスト</option>
                      </select>
                    </td>
                    <td>${
                      u.two_step
                        ? `有効${u.id !== state.user.id ? ` <button type="button" class="btn btn-xs" data-reset-mfa="${u.id}" data-user-name="${esc(u.name)}">リセット</button>` : ''}`
                        : '<span class="text-muted">未設定</span>'
                    }</td>
                    <td>${u.id !== state.user.id ? `<button class="btn btn-xs" data-del-user="${u.id}" style="color:#D9534F;">削除</button>` : '<span class="text-xs text-muted">自分</span>'}</td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    } else if (section === 'provisioning') {
      const scimUrl = `${location.origin}/api/scim/v2`;
      contentHtml = `
        <h2 class="org-section-title">プロビジョニング (SCIM 2.0)</h2>
        <div class="card">
          <div class="card-header"><span>ユーザープロビジョニング設定</span></div>
          <div class="card-body">
            <form id="org-scim-form">
              ${toggleSwitch('scim_enabled', org.scim_enabled, 'SCIM 2.0 ユーザープロビジョニングを有効にする', 'Okta / Microsoft Entra ID 等から、ユーザーの作成・更新・無効化・削除を同期します')}
              <div class="auth-hint mt-3">
                <div>IdP 側の userName にはメールアドレスを割り当ててください。Tasklog はメールアドレスでユーザーを識別します。</div>
                <div class="mt-2">対応する操作: <code>GET /Users</code>（<code>filter=userName eq "..."</code>）、<code>GET /Users/{id}</code>、<code>POST /Users</code>、<code>PUT</code> / <code>PATCH /Users/{id}</code>、<code>DELETE /Users/{id}</code></div>
                <div class="mt-2"><code>active: false</code> にするとそのユーザーのセッションが切れ、ログインも API キーも使えなくなります。SCIM で作成したユーザーは SSO でログインします。</div>
              </div>
              <div class="form-group mt-3">
                <label class="form-label">SCIM ベースURL</label>
                <input class="form-control" readonly value="${esc(scimUrl)}" data-select-on-click style="font-family:monospace;" />
              </div>
              <div class="form-group">
                <label class="form-label">SCIM Bearer トークン</label>
                <div class="flex gap-2 items-center">
                  <input class="form-control" id="scim-token-display" readonly value="${org.has_scim_token ? esc(org.scim_token_prefix) : '未発行'}" style="max-width:320px;font-family:monospace;" />
                  <button type="button" class="btn btn-primary btn-sm" id="gen-scim-token-btn">トークンを発行 / 再発行</button>
                </div>
                <div class="text-xs text-muted mt-2">発行すると SCIM が有効になり、前のトークンは使えなくなります。トークンはこの画面で一度だけ表示されます。</div>
              </div>
              <button type="submit" class="btn btn-sm">有効化設定を保存</button>
            </form>
          </div>
        </div>
      `;
    } else if (section === 'audit') {
      contentHtml = `
        <h2 class="org-section-title">監査ログ</h2>
        <div id="org-audit-root"><div class="empty-state">読み込み中...</div></div>
      `;
    } else if (section === 'email') {
      const { transport, preview } = emailStatus;
      const restricted = !!org.email_restrict_content;
      contentHtml = `
        <h2 class="org-section-title">メール通知・セキュリティ設定</h2>
        <div class="card mb-3">
          <div class="card-header"><span>送信状況</span></div>
          <div class="card-body">
            <div class="email-status ${transport.ready ? 'is-ready' : 'is-blocked'}">
              <strong>${transport.ready ? 'メールを送信できます' : 'メールを送信できません'}</strong>
              ${transport.provider ? `<span class="email-status-provider">${esc(PROVIDER_LABELS[transport.provider] || transport.provider)}</span>` : ''}
            </div>
            <p class="text-sm" style="margin:8px 0 12px;">${esc(transport.ready ? transport.summary : transport.problem)}</p>
            <button type="button" class="btn btn-sm" id="send-test-email-btn">${ICONS.send} 自分 (${esc(state.user?.email || '')}) へテストメール送信</button>
          </div>
        </div>
        <form id="org-email-form" class="card">
          <div class="card-header"><span>送信プロバイダー &amp; 情報漏洩防止設定</span></div>
          <div class="card-body">
            <div class="flex gap-3 mb-3" style="flex-wrap:wrap;">
              <div class="form-group" style="flex:1;min-width:200px;">
                <label class="form-label">メール送信プロバイダー</label>
                <select class="form-control" name="email_provider">
                  <option value="cloudflare" ${org.email_provider !== 'resend' ? 'selected' : ''}>Cloudflare Email（void.config.ts の email.from。開発サーバーではローカル受信箱）</option>
                  <option value="resend" ${org.email_provider === 'resend' ? 'selected' : ''}>Resend HTTP API</option>
                </select>
              </div>
              <div class="form-group" style="flex:1;min-width:220px;">
                <label class="form-label">Resend APIキー ${org.has_resend_api_key ? '(設定済み)' : '(Resend利用時)'}</label>
                <input class="form-control" name="resend_api_key" type="password" autocomplete="off" placeholder="${org.has_resend_api_key ? '変更する場合のみ入力' : 're_...'}" />
              </div>
              <div class="form-group" style="flex:1;min-width:220px;">
                <label class="form-label">Resend の送信元アドレス</label>
                <input class="form-control" name="resend_from" value="${esc(org.resend_from || '')}" placeholder="Tasklog &lt;noreply@mail.example.com&gt;" />
              </div>
            </div>
            ${toggleSwitch('email_restrict_content', org.email_restrict_content, '通知メールの内容を必要最低限に制限する', 'オンの間は、下の2つの設定に関係なく、課題の件名・詳細・変更内容・コメントをメールに記載しません。課題キーとリンクだけを送ります。')}
            ${toggleSwitch('email_hide_issue_body', org.email_hide_issue_body, '課題の件名・詳細本文をメールから除外する', 'メールの件名には課題キーと操作だけを記載します')}
            ${toggleSwitch('email_hide_comment_body', org.email_hide_comment_body, 'コメント本文をメールから除外する')}
            <div class="form-group mt-3">
              <label class="form-label">メールを送信してよい宛先ドメイン（1行に1ドメイン、完全一致。空欄なら制限なし）</label>
              <textarea class="form-control" name="email_allowed_domains" style="min-height:70px;font-family:monospace;" placeholder="example.co.jp&#10;partner.co.jp">${esc((org.email_allowed_domains || []).join('\n'))}</textarea>
              <div class="text-xs text-muted mt-1">ここにないドメインのアドレスには、通知・招待・アカウント案内を含めて一切メールを送りません。</div>
            </div>
            <div class="email-preview mb-3">
              <div class="text-xs text-muted">保存済みの設定で、課題へのコメントを通知するとこのメールになります${restricted ? '（内容制限 ON）' : ''}。</div>
              <pre><strong>件名: ${esc(preview.subject)}</strong>\n\n${esc(preview.text)}</pre>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">メール設定を保存</button>
          </div>
        </form>
      `;
    } else if (section === 'ai') {
      const isOpenAi = org.ai_provider === 'openai';
      const defaultModel =
        workersAiModels.find((entry) => entry.id === orgRes.default_workers_ai_model)?.name ?? orgRes.default_workers_ai_model;
      contentHtml = `
        <h2 class="org-section-title">AIアシスタント</h2>
        <form id="org-ai-form" class="card">
          <div class="card-header"><span style="display:inline-flex;align-items:center;gap:6px;">${ICONS.sparkle} AIアシスタント設定</span></div>
          <div class="card-body">
            ${toggleSwitch('ai_enabled', org.ai_enabled, 'AIアシスタントを有効にする', '課題のAI要約、AIレビュー、AIチャット、作図ボードのAI作図を使えるようにします。無効にすると画面からも消えます')}
            <div class="auth-hint mt-3">現在の状態: <strong>${orgRes.ai_available ? '利用できます' : '利用できません'}</strong>${
              orgRes.ai_available || !org.ai_enabled
                ? ''
                : isOpenAi
                  ? '（API キーを設定してください）'
                  : '（Workers AI は Cloudflare にデプロイした環境でだけ動きます）'
            }</div>
            <div class="form-group mt-3" style="max-width:420px;">
              <label class="form-label" for="org-ai-provider">AIプロバイダー</label>
              <select class="form-control" name="ai_provider" id="org-ai-provider">
                <option value="cloudflare" ${isOpenAi ? '' : 'selected'}>Cloudflare Workers AI（AI バインディング）</option>
                <option value="openai" ${isOpenAi ? 'selected' : ''}>OpenAI 互換 Chat Completions API</option>
              </select>
            </div>
            <div data-ai-cloudflare ${isOpenAi ? 'hidden' : ''}>
              <div class="form-group" style="max-width:420px;">
                <label class="form-label" for="workers-ai-model">Workers AIのモデル</label>
                <select class="form-control" name="workers_ai_model" id="workers-ai-model" aria-describedby="workers-ai-price workers-ai-help">
                  <option value="">環境の既定（${esc(defaultModel)}）</option>
                  ${workersAiModels.map(({ id, name }) => `<option value="${esc(id)}" ${org.workers_ai_model === id ? 'selected' : ''}>${esc(name)}</option>`).join('')}
                </select>
              </div>
              <p class="text-sm" id="workers-ai-price" aria-live="polite"></p>
              <p class="text-xs text-muted" id="workers-ai-help">このスペースのチャット・作図・課題要約・レビューに適用します。<br>
                <a href="https://developers.cloudflare.com/workers-ai/platform/pricing/" target="_blank" rel="noopener noreferrer">Cloudflareの最新料金を確認</a>
              </p>
            </div>
            <div data-ai-openai ${isOpenAi ? '' : 'hidden'}>
              <div class="form-group">
                <label class="form-label">エンドポイント URL（空欄なら OpenAI）</label>
                <input class="form-control" name="ai_api_url" value="${esc(org.ai_api_url)}" placeholder="https://api.openai.com/v1/chat/completions" />
                <div class="text-xs text-muted mt-2">Chat Completions 形式（<code>POST {model, messages}</code>、Bearer 認証）で送ります。Gemini や Cloudflare AI Gateway の OpenAI 互換エンドポイントも指定できます。</div>
              </div>
              <div class="flex gap-3" style="flex-wrap:wrap;">
                <div class="form-group" style="flex:1;min-width:180px;">
                  <label class="form-label">モデル名</label>
                  <input class="form-control" name="ai_model" value="${esc(org.ai_model || 'gpt-4o-mini')}" />
                </div>
                <div class="form-group" style="flex:1;min-width:180px;">
                  <label class="form-label">API キー（${org.has_ai_api_key ? '設定済み' : '未設定'}）</label>
                  <input class="form-control" type="password" name="ai_api_key" placeholder="${org.has_ai_api_key ? '変更する場合のみ入力' : 'sk-...'}" />
                </div>
              </div>
            </div>
            <button type="submit" class="btn btn-primary btn-sm">AI設定を保存</button>
          </div>
        </form>
      `;
    } else if (section === 'memory') {
      const bound = (on: unknown) => (on ? '接続済み' : '未接続');
      const failed: ApiData[] = failedMemories.memories;
      contentHtml = `
        <h2 class="org-section-title">共有範囲・記憶の確認</h2>
        <div class="card mb-3">
          <div class="card-header"><span>だれが読めるか</span></div>
          <div class="card-body text-sm">
            <ul style="margin:0 0 8px;padding-left:18px;line-height:1.8;">
              <li><strong>個人</strong> 登録した本人だけ。</li>
              <li><strong>社内共通</strong> ゲストを除くスペースの全員。AI 連携からは読めません。</li>
              <li><strong>プロジェクト</strong> そのプロジェクトのメンバー。AI 連携は「共有メモリの閲覧」を許可した接続だけが読めます。</li>
              <li><strong>プロジェクトの社内限定</strong> ゲストを除くメンバー。社内限定の Wiki を出典にすると自動でここになり、AI 連携からは読めません。</li>
              <li><strong>AI 連携専用</strong> 1つの接続だけ。接続を解除するか、プロジェクトの共有を外すと失効します。</li>
            </ul>
            <p class="text-xs text-muted">検索に使われるのは承認済みで期限内の現行版だけです。権限の確認は検索の前後に Tasklog のデータベースで行います。</p>
          </div>
        </div>
        <form id="org-memory-form" class="card mb-3">
          <div class="card-header"><span>Cloudflare の検索と保存</span></div>
          <div class="card-body">
            <p class="text-sm">AI Search: <strong>${bound(orgRes.memory_ai_search_bound)}</strong> ・ Agent Memory: <strong>${bound(orgRes.memory_agent_memory_bound)}</strong> ・ R2: <strong>${bound(orgRes.memory_r2_bound)}</strong></p>
            <p class="text-xs text-muted">Wiki・課題・ドキュメントからの自動取り込み、Workers AI・Vectorize・Agent Memory の利用と同意、1 日の上限は <a href="/brain?tab=settings" data-nav="/brain?tab=settings">ナレッジの設定</a>で行います。</p>
            ${toggleSwitch('memory_ai_search_enabled', org.memory_ai_search_enabled, '共有メモリの検索に AI Search を使う', '共有メモリの検索で AI Search を使うかを切り替えます（ナレッジ設定での外部サービス同意後に有効になります）。Vectorize や Agent Memory の設定はナレッジ設定で個別に管理します')}
            ${toggleSwitch('memory_r2_sync_enabled', org.memory_r2_sync_enabled, '承認済みのメモリを R2 に書き出す', 'AI Search の索引に載せるためのコピーです。オフにすると既存のコピーも次の更新時に消します')}
            <div class="form-group mt-3" style="max-width:240px;">
              <label class="form-label" for="memory-threshold">一致のしきい値（0.1〜0.95）</label>
              <input class="form-control" type="number" id="memory-threshold" name="memory_match_threshold" min="0.1" max="0.95" step="any" value="${esc(org.memory_match_threshold)}" />
            </div>
            <button type="submit" class="btn btn-primary btn-sm">保存</button>
          </div>
        </form>
        <div class="card">
          <div class="card-header"><span>同期に失敗したメモリ (${failed.length})</span></div>
          <div class="card-body">${
            failed.length
              ? failed
                  .map(
                    (m) =>
                      `<div class="flex justify-between items-center gap-2 mb-2"><span class="text-sm">${esc(m.title)} <small class="text-muted">${esc(m.sync_error || '')}</small></span>
                      <button type="button" class="btn btn-xs" data-memory-sync="${m.id}">再同期</button></div>`
                  )
                  .join('')
              : '<p class="text-sm text-muted">ありません。</p>'
          }</div>
        </div>
      `;
    }

    container.innerHTML = `
      <div class="org-layout">
        <aside class="org-sidebar card">
          <div class="org-sidebar-title">組織設定</div>
          ${navItems
            .map(
              (n) =>
                `<button class="org-nav-item ${section === n.id ? 'active' : ''}" data-org-nav="${n.id}">${esc(n.label)}${
                  n.id === 'users' && pendingUsers.length ? ` <span class="nav-count-badge">${pendingUsers.length}</span>` : ''
                }</button>`
            )
            .join('')}
        </aside>
        <div class="org-main">${contentHtml}</div>
      </div>
    `;

    container.querySelectorAll<HTMLElement>('[data-org-nav]').forEach((b) => {
      b.onclick = () => {
        section = b.dataset.orgNav!;
        void load();
      };
    });

    if (section === 'updates') showUpdates(container.querySelector<HTMLElement>('.org-main')!, true);

    // Bind forms per section
    const aiForm = container.querySelector<HTMLFormElement>('#org-ai-form');
    if (aiForm) {
      const providerSel = aiForm.querySelector<HTMLSelectElement>('[name="ai_provider"]')!;
      const modelSel = aiForm.querySelector<HTMLSelectElement>('[name="workers_ai_model"]')!;
      const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
      const showPrice = () => {
        const model = workersAiModels.find((entry) => entry.id === (modelSel.value || orgRes.default_workers_ai_model));
        aiForm.querySelector<HTMLElement>('#workers-ai-price')!.textContent = model
          ? `100万トークンあたり 入力 ${usd.format(model.input)} ／ 出力 ${usd.format(model.output)}（無料枠を除く参考単価・2026年12月）`
          : '環境で指定されたモデルの料金を確認してください。';
      };
      showPrice();
      modelSel.onchange = showPrice;
      providerSel.onchange = () => {
        aiForm.querySelector<HTMLElement>('[data-ai-openai]')!.hidden = providerSel.value !== 'openai';
        aiForm.querySelector<HTMLElement>('[data-ai-cloudflare]')!.hidden = providerSel.value !== 'cloudflare';
      };
      aiForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const fd: Record<string, unknown> = Object.fromEntries(new FormData(aiForm).entries());
        fd.ai_enabled = aiForm.ai_enabled.checked;
        if (providerSel.value === 'cloudflare') {
          delete fd.ai_model;
          delete fd.ai_api_url;
          delete fd.ai_api_key;
        } else delete fd.workers_ai_model;
        if (await saveOrgPatch(fd)) {
          document.body.dataset.ai = (await api('/api/bootstrap')).aiAvailable ? 'on' : 'off';
          await load();
        }
      };
    }

    const memoryForm = container.querySelector<HTMLFormElement>('#org-memory-form');
    if (memoryForm) {
      memoryForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const saved = await saveOrgPatch({
          memory_ai_search_enabled: memoryForm.memory_ai_search_enabled.checked,
          memory_r2_sync_enabled: memoryForm.memory_r2_sync_enabled.checked,
          memory_match_threshold: Number(memoryForm.memory_match_threshold.value),
        });
        if (saved) await load();
      };
      container.querySelectorAll<HTMLButtonElement>('[data-memory-sync]').forEach((b) => {
        b.onclick = async () => {
          b.disabled = true;
          try {
            const res = await api(`/api/memories/${b.dataset.memorySync}/sync`, { method: 'POST' });
            const syncState = res?.memory?.sync_state;
            if (syncState === 'synced') toast('再同期しました');
            else if (syncState === 'local_only') toast(res.memory.sync_error || '設定または確認待ちのため D1 のみに保持しています');
            else toast(res?.memory?.sync_error || '再同期に失敗しました', 'error');
            await load();
          } catch (err) {
            toast((err as Error).message, 'error');
            b.disabled = false;
          }
        };
      });
    }

    const accessForm = container.querySelector<HTMLFormElement>('#org-access-form');
    if (accessForm) {
      accessForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const fd: Record<string, unknown> = Object.fromEntries(new FormData(accessForm).entries());
        fd.ip_restriction_enabled = accessForm.ip_restriction_enabled.checked;
        fd.require_mfa = accessForm.require_mfa.checked;
        delete fd.allow_signup;
        // The organization settings can be refused; self-signup is saved only once they are in, so the form saves as one.
        if (!(await saveOrgPatch(fd))) return;
        try {
          await api('/api/space', { method: 'PATCH', body: { allow_signup: accessForm.allow_signup.checked } });
        } catch (err) {
          toast((err as Error).message, 'error');
        }
        await load();
      };
    }

    const ssoForm = container.querySelector<HTMLFormElement>('#org-sso-form');
    if (ssoForm) {
      ssoForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const fd: Record<string, unknown> = Object.fromEntries(new FormData(ssoForm).entries());
        fd.sso_enabled = ssoForm.sso_enabled.checked;
        fd.sso_enforce = ssoForm.sso_enforce.checked;
        if (await saveOrgPatch(fd)) await load();
      };
    }

    container.querySelectorAll<HTMLElement>('[data-invite-user]').forEach((btn) => {
      btn.onclick = () => {
        const issued: Promise<ApiData> = api(`/api/org/users/${btn.dataset.inviteUser}/invite`, { method: 'POST' });
        const link = issued.then((res) => `${location.origin}/invite?token=${res.token}`);
        // The clipboard write starts inside the click and waits for the link, so Safari still counts it as the user's action.
        const copied = window.isSecureContext
          ? navigator.clipboard.write([new ClipboardItem({ 'text/plain': link.then((url) => new Blob([url], { type: 'text/plain' })) })])
          : Promise.reject(new Error('clipboard unavailable'));
        copied
          .then(async () => toast(`招待リンクをコピーしました。${(await issued).mail.message}`))
          .catch(async () => window.prompt(`招待リンク（${(await issued).mail.message}）`, await link));
      };
    });
    container.querySelectorAll<HTMLElement>('[data-approve-user]').forEach((btn) => {
      btn.onclick = async () => {
        const res = await api(`/api/org/users/${btn.dataset.approveUser}`, { method: 'PATCH', body: { status: 'active' } });
        toast(`ユーザーを承認しました。${res.mail?.message ?? ''}`);
        state.pendingUsers = Math.max(0, state.pendingUsers - 1);
        navigate('/org?section=users');
      };
    });
    container.querySelectorAll<HTMLElement>('[data-resume-user]').forEach((btn) => {
      btn.onclick = async () => {
        await api(`/api/org/users/${btn.dataset.resumeUser}`, { method: 'PATCH', body: { status: 'active' } });
        toast('ユーザーの停止を解除しました。');
        navigate('/org?section=users');
      };
    });
    container.querySelectorAll<HTMLElement>('[data-reject-user]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('このユーザーの登録を拒否しますか？拒否するとアカウントは削除されます。')) return;
        await api(`/api/org/users/${btn.dataset.rejectUser}`, { method: 'DELETE' });
        toast('登録を拒否してアカウントを削除しました。');
        state.pendingUsers = Math.max(0, state.pendingUsers - 1);
        navigate('/org?section=users');
      };
    });

    const invForm = container.querySelector<HTMLFormElement>('#org-invite-form');
    if (invForm) {
      invForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        let res: ApiData;
        try {
          res = await api('/api/users', { method: 'POST', body: Object.fromEntries(new FormData(invForm).entries()) });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast(`ユーザーを追加しました。${res.mail.message}`);
        invForm.reset();
        await refreshView(load);
      };
    }
    container.querySelectorAll<HTMLSelectElement>('[data-user-role]').forEach((sel) => {
      sel.onchange = async () => {
        try {
          await api(`/api/org/users/${sel.dataset.userRole}`, { method: 'PATCH', body: { role: sel.value } });
          toast('権限を変更しました');
        } catch (err) {
          toast((err as Error).message, 'error');
          await refreshView(load);
        }
      };
    });
    container.querySelectorAll<HTMLElement>('[data-reset-mfa]').forEach((btn) => {
      btn.onclick = async () => {
        const message = `${btn.dataset.userName} さんの2段階認証をリセットしますか？\n認証アプリとリカバリーコードが無効になり、次回はパスワードだけでログインします。`;
        if (!confirm(message)) return;
        try {
          await api(`/api/org/users/${btn.dataset.resetMfa}/mfa`, { method: 'DELETE' });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast('2段階認証をリセットしました');
        await refreshView(load);
      };
    });
    container.querySelectorAll<HTMLElement>('[data-del-user]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('このユーザーを削除しますか？')) return;
        const path = '/api/org/users/' + btn.dataset.delUser;
        try {
          await api(path, { method: 'DELETE' });
        } catch (err) {
          if (!(err instanceof Error && 'code' in err && err.code === 'DIAGRAM_SPACE_OWNER')) {
            toast((err as Error).message, 'error');
            return;
          }
          if (
            !confirm(
              'このユーザーは図のスペースを所有しています。個人図はあなたのみが見られる別チームに移し、共有チームはメンバーを維持します。すべての所有権をあなたが引き継ぎ、ユーザーを削除しますか？'
            )
          )
            return;
          try {
            await api(path + '?transfer_diagrams_to=' + state.user.id, { method: 'DELETE' });
          } catch (retry) {
            toast((retry as Error).message, 'error');
            return;
          }
        }
        toast('ユーザーを削除しました');
        await load();
      };
    });

    const scimForm = container.querySelector<HTMLFormElement>('#org-scim-form');
    if (scimForm) {
      bindSelectOnClick(scimForm);
      scimForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        if (await saveOrgPatch({ scim_enabled: scimForm.scim_enabled.checked })) await load();
      };
      container.querySelector<HTMLElement>('#gen-scim-token-btn')!.onclick = async () => {
        const res = await api('/api/org/scim-token', { method: 'POST' });
        container.querySelector<HTMLInputElement>('#scim-token-display')!.value = res.token;
        (scimForm.scim_enabled as HTMLInputElement).checked = true;
        toast('SCIMトークンを発行しました（この画面でコピーしてください）');
      };
    }

    const auditRoot = container.querySelector<HTMLElement>('#org-audit-root');
    if (auditRoot) {
      const { renderAuditLog } = await import('./org-audit.ts');
      await renderAuditLog(auditRoot);
    }

    const emailForm = container.querySelector<HTMLFormElement>('#org-email-form');
    if (emailForm) {
      const restrictBox = emailForm.email_restrict_content as HTMLInputElement;
      const syncDependents = () => {
        emailForm.email_hide_issue_body.disabled = restrictBox.checked;
        emailForm.email_hide_comment_body.disabled = restrictBox.checked;
      };
      restrictBox.onchange = syncDependents;
      syncDependents();
      emailForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const fd: Record<string, unknown> = Object.fromEntries(new FormData(emailForm).entries());
        fd.email_restrict_content = restrictBox.checked;
        fd.email_hide_issue_body = emailForm.email_hide_issue_body.checked;
        fd.email_hide_comment_body = emailForm.email_hide_comment_body.checked;
        await saveOrgPatch(fd);
        await load();
      };
    }
    const testEmailBtn = container.querySelector<HTMLElement>('#send-test-email-btn');
    if (testEmailBtn) {
      testEmailBtn.onclick = async () => {
        toast('テストメールを送信中...');
        try {
          const res = await api('/api/org/email-test', { method: 'POST', body: { to: state.user?.email } });
          toast(res.message);
        } catch (err) {
          toast((err as Error).message, 'error');
        }
      };
    }
  }

  await load();
}
