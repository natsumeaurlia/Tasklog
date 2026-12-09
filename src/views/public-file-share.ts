import '../css/share.css';
import { api, esc, formatDateTime, ICONS, openModal } from '../api.ts';

interface PublicShareMeta {
  label: string;
  allow_download: boolean;
  expires_at: string | null;
  file_count: number;
  total_bytes: number;
}

interface PublicShareFile {
  id: number;
  filename: string;
  size_bytes: number;
  content_type: string;
  display_dir: string;
  previewable: boolean;
  created_at: string;
}

type PublicShareResponse = { locked: true } | { locked?: false; share: PublicShareMeta; files: PublicShareFile[] };

const UNAVAILABLE = '共有リンクを表示できません。URL が正しいか、共有が停止されていないかを担当者へご確認ください。';

function errorStatus(err: unknown): number | null {
  return typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number' ? err.status : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function targetElement(target: EventTarget | null): Element | null {
  return target !== null && 'closest' in target ? (target as Element) : null;
}

/** The page lives at a URL fragment of the app's own page, so only a meta tag can keep it out of search engines. */
function keepOutOfSearch(): void {
  if (document.head.querySelector('meta[name="robots"]')) return;
  const meta = document.createElement('meta');
  meta.name = 'robots';
  meta.content = 'noindex, nofollow';
  document.head.appendChild(meta);
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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
      <main class="share-portal-main">${content}</main>
    </div>
  `;
}

const messageHtml = (text: string) => pageHtml(`<div class="share-portal-card share-portal-empty">${esc(text)}</div>`);

function previewKind(contentType: string): 'image' | 'video' | 'audio' | 'tab' {
  const lower = contentType.trim().toLowerCase();
  if (lower.startsWith('image/')) return 'image';
  if (lower.startsWith('video/')) return 'video';
  if (lower.startsWith('audio/')) return 'audio';
  return 'tab';
}

function openPreview(file: PublicShareFile, url: string): void {
  const kind = previewKind(file.content_type);
  const media =
    kind === 'image'
      ? `<img src="${esc(url)}" alt="${esc(file.filename)}" />`
      : kind === 'video'
        ? `<video src="${esc(url)}" controls preload="metadata"></video>`
        : `<audio src="${esc(url)}" controls preload="metadata"></audio>`;
  openModal(file.filename, `<div class="file-share-preview">${media}</div>`, (dlg) => dlg.classList.add('file-share-preview-dialog'));
}

function fileRowHtml(file: PublicShareFile, url: string, allowDownload: boolean): string {
  const preview = !file.previewable
    ? ''
    : previewKind(file.content_type) === 'tab'
      ? `<a class="btn btn-xs" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${ICONS.externalLink} プレビュー</a>`
      : `<button type="button" class="btn btn-xs" data-preview="${file.id}">${ICONS.eye} プレビュー</button>`;
  const download = allowDownload
    ? `<a class="btn btn-xs" href="${esc(url)}?download=1" download="${esc(file.filename)}" data-download="${file.id}">${ICONS.download} ダウンロード</a>`
    : '';
  const unavailable =
    !allowDownload && !file.previewable ? '<span class="text-xs text-muted">このファイルはプレビューできません</span>' : '';
  return `
    <li class="file-share-file">
      <div class="file-share-file-name">${ICONS.file}<span>${esc(file.filename)}</span></div>
      <span class="text-xs text-muted file-share-file-size">${esc(formatSize(file.size_bytes))}</span>
      <div class="file-share-file-actions">${preview}${download}${unavailable}</div>
    </li>
  `;
}

/** The login-less page of a file share link at `#/share/files/<token>`. */
export async function renderPublicFileShare(container: HTMLElement, token: string): Promise<void> {
  // The page draws only into its own element. Once the router draws another screen into `container`, that element
  // is gone from it, and answers that arrive late have nowhere to go.
  const root = document.createElement('div');
  container.replaceChildren(root);
  const left = () => root.parentNode !== container;
  keepOutOfSearch();
  // Opening another link in the same tab must not leave the previous link's preview on screen.
  document.getElementById('modal-root')?.replaceChildren();
  const base = `/api/share/files/${encodeURIComponent(token)}`;
  const itemUrl = (id: number) => `${base}/items/${id}`;

  async function load(): Promise<void> {
    root.innerHTML = messageHtml('読み込み中です...');
    let data: PublicShareResponse;
    try {
      data = await api(base);
    } catch (err) {
      if (left()) return;
      root.innerHTML = messageHtml(errorStatus(err) === 404 ? UNAVAILABLE : errorMessage(err));
      return;
    }
    if (left()) return;
    if (data.locked) renderLocked();
    else renderFiles(data.share, data.files);
  }

  function renderLocked(): void {
    root.innerHTML = pageHtml(`
      <form class="share-portal-card file-share-unlock" id="fshare-unlock">
        <div style="display:flex;align-items:center;gap:8px;font-weight:700;">${ICONS.lock} パスワードが必要です</div>
        <p class="text-sm text-muted" style="margin:0;">共有した担当者から伝えられたパスワードを入力してください。</p>
        <div class="file-share-unlock-row">
          <input class="form-control" type="password" id="fshare-password" autocomplete="current-password" required aria-label="パスワード" />
          <button type="submit" class="btn btn-primary">開く</button>
        </div>
        <div class="text-xs file-share-unlock-error" id="fshare-unlock-error" role="alert"></div>
      </form>
    `);
    const form = root.querySelector<HTMLFormElement>('#fshare-unlock')!;
    const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (submitBtn.disabled) return;
      const errorEl = root.querySelector<HTMLElement>('#fshare-unlock-error')!;
      submitBtn.disabled = true;
      errorEl.textContent = '';
      try {
        await api(`${base}/unlock`, {
          method: 'POST',
          body: { password: root.querySelector<HTMLInputElement>('#fshare-password')!.value },
        });
        if (left()) return;
        await load();
      } catch (err) {
        if (left()) return;
        if (errorStatus(err) === 404) {
          root.innerHTML = messageHtml(UNAVAILABLE);
          return;
        }
        submitBtn.disabled = false;
        errorEl.textContent = errorMessage(err);
      }
    };
  }

  function renderFiles(share: PublicShareMeta, files: PublicShareFile[]): void {
    const groups = new Map<string, PublicShareFile[]>();
    for (const file of files) {
      let inDir = groups.get(file.display_dir);
      if (!inDir) {
        inDir = [];
        groups.set(file.display_dir, inDir);
      }
      inDir.push(file);
    }

    const listHtml = files.length
      ? [...groups]
          .map(
            ([dir, inDir]) => `
              ${dir ? `<h3 class="file-share-dir">${ICONS.folder}<span>${esc(dir)}</span></h3>` : ''}
              <ul class="file-share-files">${inDir.map((file) => fileRowHtml(file, itemUrl(file.id), share.allow_download)).join('')}</ul>
            `
          )
          .join('')
      : '<div class="share-portal-empty">共有されているファイルはありません。</div>';

    root.innerHTML = pageHtml(`
      <section class="share-portal-card">
        <div class="file-share-head">
          <h2 class="share-portal-title" style="margin:0;">${esc(share.label)}</h2>
          ${share.allow_download && files.length >= 2 ? `<button type="button" class="btn btn-primary btn-sm" id="fshare-download-all">${ICONS.download} すべてダウンロード</button>` : ''}
        </div>
        <div class="share-portal-meta">
          <span>ファイル <strong>${share.file_count}</strong> 件</span>
          <span>合計 <strong>${esc(formatSize(share.total_bytes))}</strong></span>
          <span>有効期限 <strong>${share.expires_at ? esc(formatDateTime(share.expires_at).slice(0, 16)) : '無期限'}</strong></span>
        </div>
        ${listHtml}
      </section>
    `);

    const byId = new Map(files.map((file) => [String(file.id), file]));
    const card = root.querySelector<HTMLElement>('.share-portal-card')!;
    card.onclick = (e) => {
      const btn = targetElement(e.target)?.closest<HTMLButtonElement>('[data-preview]');
      if (!btn) return;
      const file = byId.get(btn.dataset.preview ?? '');
      if (file) openPreview(file, itemUrl(file.id));
    };
    const downloadAll = root.querySelector<HTMLButtonElement>('#fshare-download-all');
    if (downloadAll) {
      // Download links, unlike new windows, are not stopped by the popup blocker after the first one.
      downloadAll.onclick = () => root.querySelectorAll<HTMLAnchorElement>('a[data-download]').forEach((link) => link.click());
    }
  }

  await load();
}
