import { renderSVG } from 'uqr';
import { api, copyText, esc, formatDateTime, openModal, toast, type ApiData, type ApiError } from '../api.ts';
import '../css/mfa.css';

function showError(err: unknown): void {
  toast((err as ApiError).message, 'error');
}

/** The base32 key in groups of four, the way authenticator apps show keys typed in by hand. */
function groupedKey(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

function recoveryCodesHtml(codes: string[]): string {
  return `
    <div class="mfa-recovery">
      <div class="mfa-recovery-title">リカバリーコード</div>
      <p class="text-sm">スマートフォンをなくしたときなど、認証アプリを使えないときは、確認コードの代わりにリカバリーコードでログインできます。各コードは1回だけ使えます。</p>
      <p class="text-sm mfa-warning">このコードは今しか表示されません。印刷するかダウンロードして、安全な場所に保管してください。</p>
      <ul class="mfa-recovery-list">${codes.map((code) => `<li><code>${esc(code)}</code></li>`).join('')}</ul>
      <div class="flex gap-2 mfa-recovery-actions">
        <button type="button" class="btn btn-sm" id="mfa-codes-copy">コピー</button>
        <button type="button" class="btn btn-sm" id="mfa-codes-download">ダウンロード</button>
        <button type="button" class="btn btn-primary btn-sm" id="mfa-codes-done">保管しました</button>
      </div>
    </div>
  `;
}

/** Shows freshly issued recovery codes once, with ways to keep them, until the user confirms they stored them. */
function showRecoveryCodes(container: HTMLElement, codes: string[], onDone: () => void): void {
  container.innerHTML = recoveryCodesHtml(codes);
  const text = `Tasklog リカバリーコード\n\n${codes.join('\n')}\n`;
  container.querySelector<HTMLElement>('#mfa-codes-copy')!.onclick = () => {
    void copyText(text, 'リカバリーコードをコピーしました');
  };
  container.querySelector<HTMLElement>('#mfa-codes-download')!.onclick = () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    link.download = 'tasklog-recovery-codes.txt';
    link.click();
    URL.revokeObjectURL(link.href);
  };
  container.querySelector<HTMLElement>('#mfa-codes-done')!.onclick = onDone;
}

/**
 * Enrolment: a QR code and the key for the authenticator app, then the first code from it, then the
 * recovery codes once. `onDone` runs after the user has seen the codes.
 */
export async function renderMfaEnrolment(container: HTMLElement, onDone: () => void, onCancel?: () => void): Promise<void> {
  let setup: ApiData;
  try {
    setup = await api('/api/users/me/mfa/setup', { method: 'POST' });
  } catch (err) {
    container.innerHTML = `<div class="auth-notice" role="alert">${esc((err as ApiError).message)}</div>`;
    return;
  }
  container.innerHTML = `
    <ol class="mfa-steps">
      <li>
        <div class="mfa-step-title">認証アプリでQRコードを読み取る</div>
        <p class="text-sm text-muted">Google Authenticator や Microsoft Authenticator などの認証アプリで、次のQRコードを読み取ってください。</p>
        <div class="mfa-qr" role="img" aria-label="認証アプリ用のQRコード">${renderSVG(setup.otpauth_uri, { pixelSize: 4, border: 2 })}</div>
        <details class="mfa-manual">
          <summary>QRコードを読み取れない場合</summary>
          <p class="text-xs text-muted">認証アプリで「キーを入力」を選び、次のキーを時間ベースで登録してください。</p>
          <code class="mfa-secret">${esc(groupedKey(setup.secret))}</code>
        </details>
      </li>
      <li>
        <div class="mfa-step-title">認証アプリに表示された6桁の確認コードを入力する</div>
        <form id="mfa-enable-form" class="mfa-code-form">
          <input class="form-control mfa-code-input" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required placeholder="123456" aria-label="確認コード" />
          <button type="submit" class="btn btn-primary">2段階認証を有効にする</button>
          ${onCancel ? '<button type="button" class="btn" id="mfa-enrol-cancel">キャンセル</button>' : ''}
        </form>
      </li>
    </ol>
  `;
  const form = container.querySelector<HTMLFormElement>('#mfa-enable-form')!;
  form.onsubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    try {
      const res = await api('/api/users/me/mfa/enable', { method: 'POST', body: { code: form.code.value } });
      toast('2段階認証を有効にしました');
      showRecoveryCodes(container, res.recovery_codes, onDone);
    } catch (err) {
      showError(err);
      form.code.select();
    }
  };
  const cancel = container.querySelector<HTMLElement>('#mfa-enrol-cancel');
  if (cancel && onCancel) cancel.onclick = onCancel;
}

/** Asks for the password in a dialog, then runs `action` with it. The dialog stays open on failure. */
function askPassword(title: string, note: string, submitLabel: string, action: (password: string) => Promise<void>): void {
  openModal(
    title,
    `
      <form id="mfa-password-form">
        <p class="text-sm">${esc(note)}</p>
        <div class="form-group">
          <label class="form-label" for="mfa-password-input">パスワード</label>
          <input class="form-control" id="mfa-password-input" name="password" type="password" required autocomplete="current-password" />
        </div>
        <div class="flex gap-2" style="justify-content:flex-end;">
          <button type="submit" class="btn btn-primary">${esc(submitLabel)}</button>
        </div>
      </form>
    `,
    (dlg, close) => {
      const form = dlg.querySelector<HTMLFormElement>('#mfa-password-form')!;
      form.password.focus();
      form.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        try {
          await action(form.password.value);
          close();
        } catch (err) {
          showError(err);
        }
      };
    }
  );
}

/** The 2段階認証 tab of the personal settings. */
export async function renderMfaTab(pane: HTMLElement): Promise<void> {
  const status = await api('/api/users/me/mfa');
  const reload = () => renderMfaTab(pane);
  if (!status.enabled) {
    pane.innerHTML = `
      <h2 class="account-security-title">2段階認証</h2>
      <p class="text-sm">アカウントのセキュリティを強化するために2段階認証を有効にしてください。</p>
      ${status.required ? '<div class="auth-notice" role="status">組織の設定により、2段階認証の設定が必要です。</div>' : ''}
      <div class="card card-body mfa-status-card">
        <div class="mfa-status mfa-status-off">2段階認証は無効です。</div>
        <p class="text-xs text-muted">ログインのときに、パスワードに加えて認証アプリの確認コードを入力します。</p>
        <button type="button" class="btn btn-primary" id="mfa-start">2段階認証を設定する</button>
      </div>
      <div id="mfa-enrolment"></div>
    `;
    pane.querySelector<HTMLElement>('#mfa-start')!.onclick = () => {
      pane.querySelector<HTMLElement>('.mfa-status-card')!.hidden = true;
      void renderMfaEnrolment(pane.querySelector<HTMLElement>('#mfa-enrolment')!, reload, reload);
    };
    return;
  }
  pane.innerHTML = `
    <h2 class="account-security-title">2段階認証</h2>
    <div class="card card-body mfa-status-card">
      <div class="mfa-status mfa-status-on">2段階認証は有効です。</div>
      <dl class="mfa-facts">
        <dt>有効にした日時</dt><dd>${esc(formatDateTime(status.enabled_at))}</dd>
        <dt>未使用のリカバリーコード</dt><dd>${status.recovery_codes_remaining}個</dd>
      </dl>
      <div class="flex gap-2">
        <button type="button" class="btn btn-sm" id="mfa-regenerate">リカバリーコードを再発行</button>
        <button type="button" class="btn btn-sm" id="mfa-disable" ${status.required ? 'disabled' : ''}>2段階認証を無効にする</button>
      </div>
      ${status.required ? '<p class="text-xs text-muted mt-2">組織の設定で2段階認証が必須のため、無効にできません。</p>' : ''}
    </div>
    <div id="mfa-new-codes"></div>
  `;
  pane.querySelector<HTMLElement>('#mfa-regenerate')!.onclick = () =>
    askPassword('リカバリーコードを再発行', '今までのリカバリーコードはすべて使えなくなります。', '再発行', async (password) => {
      const res = await api('/api/users/me/mfa/recovery-codes', { method: 'POST', body: { password } });
      pane.querySelector<HTMLElement>('.mfa-status-card')!.hidden = true;
      showRecoveryCodes(pane.querySelector<HTMLElement>('#mfa-new-codes')!, res.recovery_codes, reload);
    });
  const disable = pane.querySelector<HTMLButtonElement>('#mfa-disable')!;
  if (!disable.disabled) {
    disable.onclick = () =>
      askPassword('2段階認証を無効にする', 'ログインのときに確認コードを求めなくなります。', '無効にする', async (password) => {
        await api('/api/users/me/mfa/disable', { method: 'POST', body: { password } });
        toast('2段階認証を無効にしました');
        await reload();
      });
  }
}

/** The パスワード tab of the personal settings. */
export function renderPasswordTab(pane: HTMLElement, minLength: number): void {
  pane.innerHTML = `
    <h2 class="account-security-title">パスワード</h2>
    <form id="password-change-form" class="account-security-form">
      <div class="form-group">
        <label class="form-label" for="pw-current">現在のパスワード</label>
        <input class="form-control" id="pw-current" name="current_password" type="password" required autocomplete="current-password" />
      </div>
      <div class="form-group">
        <label class="form-label" for="pw-new">新しいパスワード</label>
        <input class="form-control" id="pw-new" name="password" type="password" required minlength="${minLength}" autocomplete="new-password" placeholder="${minLength}文字以上" />
      </div>
      <div class="form-group">
        <label class="form-label" for="pw-confirm">新しいパスワード（確認）</label>
        <input class="form-control" id="pw-confirm" name="password_confirm" type="password" required minlength="${minLength}" autocomplete="new-password" />
      </div>
      <p class="text-xs text-muted">変更すると、このブラウザー以外でのログインはすべて解除されます。</p>
      <button type="submit" class="btn btn-primary">パスワードを変更する</button>
    </form>
  `;
  const form = pane.querySelector<HTMLFormElement>('#password-change-form')!;
  form.onsubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (form.password.value !== form.password_confirm.value) {
      toast('新しいパスワードが確認欄と一致しません', 'error');
      return;
    }
    try {
      await api('/api/users/me', {
        method: 'PATCH',
        body: { current_password: form.current_password.value, password: form.password.value },
      });
      form.reset();
      toast('パスワードを変更しました');
    } catch (err) {
      showError(err);
    }
  };
}

const OPERATING_SYSTEMS: [RegExp, string][] = [
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'Mac OS X'],
  [/CrOS/, 'Chrome OS'],
  [/Linux/, 'Linux'],
];

// Order matters: Edge and Opera also say Chrome, and Chrome also says Safari.
const BROWSERS: [RegExp, string][] = [
  [/Edg\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\/|FxiOS/, 'Firefox'],
  [/Chrome\/|CriOS/, 'Chrome'],
  [/Safari\//, 'Safari'],
];

/** "Mac OS X (Chrome)" from a User-Agent header, the way login histories usually name the browser. */
export function describeUserAgent(ua: string | null | undefined): string {
  if (!ua) return '-';
  const os = OPERATING_SYSTEMS.find(([pattern]) => pattern.test(ua))?.[1];
  const browser = BROWSERS.find(([pattern]) => pattern.test(ua))?.[1];
  if (os && browser) return `${os} (${browser})`;
  return os || browser || ua.slice(0, 60);
}

/** The ログイン履歴 tab of the personal settings. */
export async function renderLoginHistoryTab(pane: HTMLElement): Promise<void> {
  const { events } = await api('/api/users/me/login-history');
  pane.innerHTML = `
    <h2 class="account-security-title">ログイン履歴</h2>
    <p class="text-sm">過去一か月間の情報が表示されます。地域は IP アドレスから推測したおおよそのものです。</p>
    <p class="text-sm">覚えのないログインを見つけた際は、<a href="/space-settings?tab=password" data-nav="/space-settings?tab=password">パスワードを変更</a>してアカウントを保護してください。</p>
    <table class="data-table login-history-table">
      <thead><tr><th>イベント</th><th>ブラウザー</th><th>地域</th><th>日付</th></tr></thead>
      <tbody>
        ${
          events.length
            ? events
                .map(
                  (e: ApiData) => `
              <tr>
                <td>${esc(e.action)}</td>
                <td>${esc(describeUserAgent(e.user_agent))}</td>
                <td title="${esc(e.ip_address || '')}">${esc(e.location || '-')}</td>
                <td>${esc(formatDateTime(e.created_at))}</td>
              </tr>`
                )
                .join('')
            : '<tr><td colspan="4" class="text-muted">過去一か月間のログインはありません</td></tr>'
        }
      </tbody>
    </table>
  `;
}
