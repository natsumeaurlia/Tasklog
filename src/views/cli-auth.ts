import { api, esc, formatDateTime, navigate, state } from '../api.ts';
import type { ApiError } from '../api.ts';

interface CliAuthRequest {
  client_name: string;
  client_version: string;
  requester_ip: string;
  requester_location: string;
  created_at: string;
  expires_at: string;
  status: 'pending' | 'approved' | 'denied' | 'consumed';
}

/** The lifetimes the server accepts for the key, in days, with the one selected first. */
const LIFETIMES: readonly { value: string; label: string }[] = [
  { value: '30', label: '30日' },
  { value: '90', label: '90日' },
  { value: '365', label: '1年' },
  { value: '', label: '無期限' },
];
const DEFAULT_LIFETIME = '90';
const RESTART = 'ターミナルで <code>tasklog auth login</code> をやり直してください。';
const ACCOUNT_CHANGED =
  '別のタブでログインし直したため、表示中のアカウントが変わりました。まだ許可も拒否もしていません。このアカウントでよいか確かめて、もう一度選んでください。';

function errorDetails(err: unknown): { status?: number; message: string } {
  const status = typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number' ? err.status : undefined;
  const message = err instanceof Error && err.message ? err.message : '通信エラーが発生しました';
  return { status, message };
}

/** A user code as typed, in any case and with or without the hyphen, as `WDJB-MJHT`; null when it cannot be one. */
function readCode(input: string): string | null {
  const letters = input.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return /^[A-Z]{8}$/.test(letters) ? `${letters.slice(0, 4)}-${letters.slice(4)}` : null;
}

function drawCard(container: HTMLElement, body: string): void {
  container.innerHTML = `
    <div class="auth-page">
      <div class="auth-card auth-card-wide">
        <div class="auth-brand">
          <div class="auth-brand-icon">T</div>
          <h1>Tasklog</h1>
        </div>
        ${body}
      </div>
    </div>`;
}

function drawMessage(container: HTMLElement, heading: string, message: string): void {
  drawCard(container, `<h2 class="auth-heading">${esc(heading)}</h2><p class="text-sm" style="margin:0;line-height:1.8;">${message}</p>`);
}

function drawCodeForm(container: HTMLElement): void {
  drawCard(
    container,
    `
      <h2 class="auth-heading">CLI のログイン</h2>
      <p class="text-sm" style="margin:0 0 14px;">ターミナルに表示された確認コードを入力してください。</p>
      <form id="cli-auth-code-form">
        <div class="form-group">
          <label class="form-label" for="cli-auth-code">確認コード</label>
          <input class="form-control cli-auth-code-input" id="cli-auth-code" name="code" required autocomplete="off" placeholder="XXXX-XXXX" maxlength="16" />
        </div>
        <button type="submit" class="btn btn-primary" style="width:100%;height:38px;font-size:14px;">次へ</button>
      </form>`
  );
  const form = container.querySelector<HTMLFormElement>('#cli-auth-code-form')!;
  const input = container.querySelector<HTMLInputElement>('#cli-auth-code')!;
  input.focus();
  form.onsubmit = (e: SubmitEvent) => {
    e.preventDefault();
    const code = readCode(input.value);
    if (!code) {
      input.setCustomValidity('確認コードは英字 8 文字です（例: WDJB-MJHT）');
      input.reportValidity();
      return;
    }
    navigate(`/cli-auth?code=${code}`);
  };
  input.oninput = () => input.setCustomValidity('');
}

function factRow(label: string, value: string): string {
  return `<dt>${esc(label)}</dt><dd>${value || '<span class="text-muted">不明</span>'}</dd>`;
}

function drawApproval(container: HTMLElement, code: string, request: CliAuthRequest, isCurrent: () => boolean, notice = ''): void {
  // The decision names the account drawn here, so that one signed in since in another tab is refused rather than used.
  const shownUserId = state.user?.user_id ?? '';
  const client = [request.client_name, request.client_version ? `tasklog ${request.client_version}` : '']
    .filter(Boolean)
    .map((part) => esc(part))
    .join(' / ');
  drawCard(
    container,
    `
      <h2 class="auth-heading">CLI のログインを許可しますか？</h2>
      ${notice ? `<div class="auth-notice" role="alert">${esc(notice)}</div>` : ''}
      <p class="text-sm" style="margin:0 0 12px;">
        許可すると、<strong>${esc(state.user?.name)}（${esc(shownUserId)}）</strong>として Tasklog を操作できる API キーを、この CLI に発行します。
      </p>
      <div class="cli-auth-code" aria-label="確認コード">${esc(code)}</div>
      <div class="auth-notice" role="note">
        ターミナルに表示されたコードと同じであることを確認してください。自分で <code>tasklog auth login</code> を実行していない場合は、拒否してください。
      </div>
      <dl class="cli-auth-facts">
        ${factRow('要求元の IP アドレス', esc(request.requester_ip))}
        ${factRow('おおよその場所', esc(request.requester_location))}
        ${factRow('端末（CLI の申告）', client)}
        ${factRow('要求の作成時刻', esc(formatDateTime(request.created_at)))}
      </dl>
      <form id="cli-auth-decision">
        <div class="form-group">
          <label class="form-label" for="cli-auth-lifetime">API キーの有効期限</label>
          <select class="form-control" id="cli-auth-lifetime" name="lifetime">
            ${LIFETIMES.map(({ value, label }) => `<option value="${value}" ${value === DEFAULT_LIFETIME ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
        </div>
        <div class="cli-auth-actions">
          <button type="button" class="btn" id="cli-auth-deny">拒否</button>
          <button type="submit" class="btn btn-primary" id="cli-auth-approve">この CLI を許可</button>
        </div>
      </form>`
  );

  const form = container.querySelector<HTMLFormElement>('#cli-auth-decision')!;
  const lifetimeSelect = form.querySelector<HTMLSelectElement>('#cli-auth-lifetime')!;
  const controls: (HTMLButtonElement | HTMLSelectElement)[] = [...form.querySelectorAll<HTMLButtonElement>('button'), lifetimeSelect];
  let submitting = false;
  async function decide(action: 'approve' | 'deny'): Promise<void> {
    if (submitting) return;
    submitting = true;
    const lifetime = lifetimeSelect.value;
    const body =
      action === 'approve'
        ? { action, user_id: shownUserId, expires_in_days: lifetime === '' ? null : Number(lifetime) }
        : { action, user_id: shownUserId };
    for (const control of controls) control.disabled = true;
    try {
      await api(`/api/cli-auth/requests/${encodeURIComponent(code)}`, { method: 'POST', body });
    } catch (err) {
      if (!isCurrent()) return;
      if ((err as Partial<ApiError>).code === 'CLI_AUTH_ACCOUNT_CHANGED') {
        await redrawForSignedInAccount(container, code, request, isCurrent);
        return;
      }
      const { message } = errorDetails(err);
      drawMessage(container, '処理できませんでした', `${esc(message)}。${RESTART}`);
      return;
    }
    if (!isCurrent()) return;
    if (action === 'approve') drawMessage(container, '許可しました', 'ターミナルに戻ってください。このタブは閉じて構いません。');
    else drawMessage(container, '拒否しました', 'この CLI にはログインさせません。');
  }
  form.onsubmit = (e: SubmitEvent) => {
    e.preventDefault();
    void decide('approve');
  };
  container.querySelector<HTMLButtonElement>('#cli-auth-deny')!.onclick = () => {
    void decide('deny');
  };
}

/** Draws the approval again for the account the browser is signed in as now, and asks for the decision again. */
async function redrawForSignedInAccount(
  container: HTMLElement,
  code: string,
  request: CliAuthRequest,
  isCurrent: () => boolean
): Promise<void> {
  let me: { user: typeof state.user };
  try {
    me = await api('/api/auth/me');
  } catch (err) {
    if (!isCurrent()) return;
    drawMessage(container, '読み込めませんでした', esc(errorDetails(err).message));
    return;
  }
  if (!isCurrent()) return;
  if (!me.user) {
    // Signed out in the meantime: loading the page again leads through sign-in back to this screen.
    location.reload();
    return;
  }
  state.user = me.user;
  drawApproval(container, code, request, isCurrent, ACCOUNT_CHANGED);
}

/** `/cli-auth?code=XXXX-XXXX`: shows a sign-in the tasklog CLI started, and lets the signed-in user approve or deny it. */
export async function renderCliAuth(container: HTMLElement, isCurrent: () => boolean = () => true): Promise<void> {
  const code = readCode(new URLSearchParams(location.search).get('code') ?? '');
  if (!code) {
    drawCodeForm(container);
    return;
  }
  drawMessage(container, 'CLI のログイン', '読み込み中です...');
  let request: CliAuthRequest;
  try {
    const data: { request: CliAuthRequest } = await api(`/api/cli-auth/requests/${encodeURIComponent(code)}`);
    request = data.request;
  } catch (err) {
    if (!isCurrent()) return;
    const { status, message } = errorDetails(err);
    if (status === 404) drawMessage(container, '確認コードが見つかりません', `この確認コードは無効か、期限が切れています。${RESTART}`);
    else drawMessage(container, '読み込めませんでした', esc(message));
    return;
  }
  if (!isCurrent()) return;
  if (request.status !== 'pending') {
    drawMessage(container, 'このログイン要求は処理済みです', `既に許可または拒否されています。${RESTART}`);
    return;
  }
  drawApproval(container, code, request, isCurrent);
}
