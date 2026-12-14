import '../css/share.css';
import { api, esc, ICONS, toast } from '../api.ts';
import type { ApiError } from '../api.ts';

const BADGE = 'プロジェクト共有';

function pageHtml(content: string): string {
  return `
    <div class="share-portal-page">
      <header class="share-portal-header">
        <div class="share-portal-brand">
          <span class="share-portal-logo">T</span>
          <strong>Tasklog</strong>
          <span class="share-portal-badge">${BADGE}</span>
        </div>
      </header>
      <main class="share-portal-main"><section class="share-portal-card">${content}</section></main>
    </div>
  `;
}

function renderShareUnlock(container: HTMLElement, unlock: (password: string) => Promise<void>): void {
  container.innerHTML = pageHtml(`
    <form class="share-modal-body" style="min-width:0;">
      <h1 class="share-portal-title" style="margin:0;">${ICONS.lock} パスワードを入力してください</h1>
      <div class="share-url-row">
        <input class="form-control" type="password" autocomplete="current-password" required aria-label="パスワード" />
        <button type="submit" class="btn btn-primary btn-sm">開く</button>
      </div>
    </form>
  `);
  const submit = container.querySelector('button')!;
  container.querySelector('form')!.onsubmit = (e) => {
    e.preventDefault();
    submit.disabled = true;
    unlock(container.querySelector('input')!.value).catch((err: ApiError) => {
      if (!container.isConnected) return;
      submit.disabled = false;
      toast(err.message, 'error');
    });
  };
}

export async function renderProjectShareEntry(
  container: HTMLElement,
  token: string,
  onOpen: (projectKey: string) => Promise<void>
): Promise<void> {
  const open = async (password?: string) =>
    onOpen((await api('/api/auth/share-link', { method: 'POST', body: { token, password } })).project_key);
  try {
    await open();
  } catch (err) {
    if ((err as ApiError).code === 'PASSWORD_REQUIRED') {
      renderShareUnlock(container, open);
      return;
    }
    container.innerHTML = pageHtml(
      `<h2 style="margin:0 0 8px;font-size:17px;color:#0f172a;">共有リンクを表示できません</h2>
       <p style="margin:0;">${esc((err as ApiError).message)}</p>
       ${(err as ApiError).code === 'SIGNED_IN' ? '<button type="button" class="btn btn-primary btn-sm" style="margin-top:12px;">ログアウトして開く</button>' : ''}`
    );
    container.querySelector('button')?.addEventListener('click', async () => {
      await api('/api/auth/logout', { method: 'POST' });
      await renderProjectShareEntry(container, token, onOpen);
    });
  }
}
