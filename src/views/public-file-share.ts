import '../css/share.css';
import { api, esc, ICONS, toast } from '../api.ts';
import type { ApiData, ApiError } from '../api.ts';

function pageHtml(content: string): string {
  return `
    <div class="share-portal-page">
      <header class="share-portal-header">
        <div class="share-portal-brand">
          <span class="share-portal-logo">T</span>
          <strong>Tasklog</strong>
          <span class="share-portal-badge">ファイル共有</span>
        </div>
      </header>
      <main class="share-portal-main"><section class="share-portal-card">${content}</section></main>
    </div>
  `;
}

export async function renderPublicFileShare(container: HTMLElement, token: string, isStale: () => boolean = () => false): Promise<void> {
  const base = `/api/share/files/${encodeURIComponent(token)}`;
  container.innerHTML = pageHtml('<div class="share-portal-empty">読み込み中です...</div>');
  let data: ApiData;
  try {
    data = await api(base);
  } catch (err) {
    if (isStale()) return;
    container.innerHTML = pageHtml(`
      <h2 style="margin:0 0 8px;font-size:17px;color:#0f172a;">共有リンクを表示できません</h2>
      <p style="margin:0;">${esc((err as ApiError).message)}</p>
      <p class="text-xs text-muted" style="margin-top:8px;">URLが正しいか、共有が削除されていないかを共有した人へご確認ください。</p>
    `);
    return;
  }
  if (isStale()) return;

  if (data.locked) {
    container.innerHTML = pageHtml(`
      <form id="fshare-unlock" class="share-modal-body" style="min-width:0;">
        <h1 class="share-portal-title" style="margin:0;">${ICONS.lock} パスワードを入力してください</h1>
        <div class="share-url-row">
          <input class="form-control" type="password" id="fshare-password" autocomplete="current-password" required aria-label="パスワード" />
          <button type="submit" class="btn btn-primary btn-sm">開く</button>
        </div>
      </form>
    `);
    const form = container.querySelector<HTMLFormElement>('#fshare-unlock')!;
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    form.onsubmit = async (e) => {
      e.preventDefault();
      submit.disabled = true;
      try {
        await api(`${base}/unlock`, {
          method: 'POST',
          body: { password: form.querySelector<HTMLInputElement>('#fshare-password')!.value },
        });
        if (isStale()) return;
        await renderPublicFileShare(container, token, isStale);
      } catch (err) {
        if (isStale()) return;
        submit.disabled = false;
        toast((err as ApiError).message, 'error');
      }
    };
    return;
  }

  const rows = data.files.map(
    (f: ApiData) => `
      <tr>
        <td>${f.previewable ? `<a href="${base}/items/${f.id}" target="_blank" rel="noopener" style="font-weight:600;">${esc(f.filename)}</a>` : esc(f.filename)}</td>
        <td class="text-sm text-muted">${Math.max(1, Math.round(f.size_bytes / 1024))} KB</td>
        <td><a class="btn btn-xs" href="${base}/items/${f.id}?download=1" download="${esc(f.filename)}">${ICONS.download} ダウンロード</a></td>
      </tr>
    `
  );
  container.innerHTML = pageHtml(`
    <h1 class="share-portal-title">共有されたファイル</h1>
    ${rows.length ? `<table class="data-table"><tbody>${rows.join('')}</tbody></table>` : '<div class="share-portal-empty">共有されているファイルはありません。</div>'}
  `);
}
