import '../css/share.css';
import { api, copyText, esc, formatDateTime, ICONS, openModal, toast } from '../api.ts';

type FileShareStatus = 'active' | 'disabled' | 'expired';

export interface FileShareTarget {
  id: number;
  filename: string;
  is_folder: number | boolean;
}

interface ManagedShareLink {
  id: number;
  label: string;
  token_prefix: string;
  status: FileShareStatus;
  enabled: boolean;
  expires_at: string | null;
  has_password: boolean;
  allow_download: boolean;
  file_count: number;
  access_count: number;
  last_accessed_at: string | null;
  created_by_name: string;
}

interface IssuedShareResponse {
  link: ManagedShareLink;
  share_url: string;
}

interface UpdateShareResponse {
  link: ManagedShareLink;
  share_url?: string;
}

interface ListSharesResponse {
  links: ManagedShareLink[];
}

/** The expiry choices of the dialogs, in days from now; null is no expiry. */
const LIFETIMES: readonly { label: string; days: number | null }[] = [
  { label: '1 日', days: 1 },
  { label: '7 日', days: 7 },
  { label: '30 日', days: 30 },
  { label: '90 日', days: 90 },
  { label: '無期限', days: null },
];
const DEFAULT_LIFETIME_DAYS = 7;
const PASSWORD_MIN = 8;
const PREVIEW_ONLY_NOTE =
  'ダウンロードボタンを表示せず、画像・動画・PDF などブラウザで表示できる形式だけを見せます。閲覧者による保存を完全に防ぐものではありません。';
const URL_ONCE_NOTE = 'この URL は再表示できません。必要なら管理画面から URL を再発行してください。';

const STATUS_CHIPS: Record<FileShareStatus, string> = {
  active: '<span class="share-approval-chip is-approved">有効</span>',
  disabled: '<span class="share-approval-chip is-paused">無効</span>',
  expired: '<span class="share-approval-chip is-changes">期限切れ</span>',
};

const sharesPath = (projectKey: string) => `/api/projects/${encodeURIComponent(projectKey)}/files/shares`;

function errorStatus(err: unknown): number | null {
  return typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number' ? err.status : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function targetElement(target: EventTarget | null): Element | null {
  return target !== null && 'closest' in target ? (target as Element) : null;
}

function lifetimeOptionsHtml(selectedDays: number | null | undefined): string {
  return LIFETIMES.map(
    ({ label, days }) => `<option value="${days ?? 'none'}" ${days === selectedDays ? 'selected' : ''}>${esc(label)}</option>`
  ).join('');
}

/** The `expires_at` of the API for an option value of the expiry select. */
function expiresAtOf(optionValue: string): string | null {
  return optionValue === 'none' ? null : new Date(Date.now() + Number(optionValue) * 86_400_000).toISOString();
}

/** The issued URL, with the warning that it is shown only now. */
function issuedUrlHtml(url: string, hasPassword: boolean): string {
  return `
    <div class="share-url-box">
      <strong style="font-size:12px;color:#334155;">共有 URL</strong>
      <div class="share-url-row">
        <input class="form-control" id="fshare-url" readonly value="${esc(url)}" />
        <button type="button" class="btn btn-sm" id="fshare-copy">${ICONS.copy} コピー</button>
      </div>
      <div class="text-xs text-muted">${esc(URL_ONCE_NOTE)}</div>
      ${hasPassword ? '<div class="text-xs text-muted">パスワードは別の経路で伝えてください。</div>' : ''}
    </div>
  `;
}

/** Asks for the options of a new link to the selected files and folders, issues it and shows its URL. */
export function openFileShareCreateDialog(projectKey: string, selected: readonly FileShareTarget[]): void {
  const targetsHtml = selected
    .map(
      (item) => `
        <li>
          <span class="file-share-target-name">${item.is_folder ? ICONS.folder : ICONS.file}${esc(item.filename)}</span>
          ${
            item.is_folder
              ? '<div class="text-xs text-muted">フォルダ内のファイルをすべて含みます。発行後にこのフォルダへ追加したファイルは共有されません。</div>'
              : ''
          }
        </li>
      `
    )
    .join('');

  openModal(
    '共有リンクを作成',
    `
      <div class="share-modal-body" id="fshare-create">
        <div>
          <div class="form-label">共有するもの（${selected.length} 件）</div>
          <ul class="file-share-targets">${targetsHtml}</ul>
        </div>
        <div class="form-group">
          <label class="form-label" for="fshare-label">ラベル（任意）</label>
          <input class="form-control" id="fshare-label" maxlength="100" placeholder="空欄なら先頭のファイル名が付きます" />
        </div>
        <div class="form-group">
          <label class="form-label" for="fshare-expiry">有効期限</label>
          <select class="form-control" id="fshare-expiry">${lifetimeOptionsHtml(DEFAULT_LIFETIME_DAYS)}</select>
        </div>
        <div class="form-group">
          <label class="form-label" for="fshare-password">パスワード（任意、8〜128 文字）</label>
          <input class="form-control" type="password" id="fshare-password" maxlength="128" autocomplete="new-password" />
        </div>
        <div class="share-toggle-list">
          <label class="share-toggle-item">
            <input type="checkbox" id="fshare-download" checked />
            <span>ダウンロードを許可する</span>
          </label>
          <div class="text-xs text-muted" id="fshare-download-note" hidden>${esc(PREVIEW_ONLY_NOTE)}</div>
        </div>
        <div class="share-modal-actions">
          <button type="button" class="btn btn-sm" id="fshare-cancel">閉じる</button>
          <button type="button" class="btn btn-primary btn-sm" id="fshare-submit">${ICONS.link} 共有リンクを作成</button>
        </div>
      </div>
    `,
    (dlg, close) => {
      const body = dlg.querySelector<HTMLElement>('#fshare-create')!;
      const downloadBox = body.querySelector<HTMLInputElement>('#fshare-download')!;
      downloadBox.onchange = () => {
        body.querySelector<HTMLElement>('#fshare-download-note')!.hidden = downloadBox.checked;
      };
      body.querySelector<HTMLElement>('#fshare-cancel')!.onclick = close;

      const submit = body.querySelector<HTMLButtonElement>('#fshare-submit')!;
      submit.onclick = async () => {
        const password = body.querySelector<HTMLInputElement>('#fshare-password')!.value;
        if (password && password.length < PASSWORD_MIN) {
          toast(`パスワードは${PASSWORD_MIN}文字以上で入力してください`, 'error');
          return;
        }
        submit.disabled = true;
        try {
          const created: IssuedShareResponse = await api(sharesPath(projectKey), {
            method: 'POST',
            body: {
              attachment_ids: selected.map((item) => item.id),
              label: body.querySelector<HTMLInputElement>('#fshare-label')!.value,
              expires_at: expiresAtOf(body.querySelector<HTMLSelectElement>('#fshare-expiry')!.value),
              ...(password ? { password } : {}),
              allow_download: downloadBox.checked,
            },
          });
          toast('共有リンクを作成しました');
          body.innerHTML = `
            <p class="text-sm" style="margin:0;">「${esc(created.link.label)}」（${created.link.file_count} ファイル）の共有リンクを作成しました。</p>
            ${issuedUrlHtml(created.share_url, created.link.has_password)}
            <div class="share-modal-actions"><span></span><button type="button" class="btn btn-sm" id="fshare-done">閉じる</button></div>
          `;
          body.querySelector<HTMLButtonElement>('#fshare-copy')!.onclick = () =>
            void copyText(created.share_url, '共有 URL をコピーしました');
          body.querySelector<HTMLElement>('#fshare-done')!.onclick = close;
        } catch (err) {
          submit.disabled = false;
          toast(errorMessage(err), 'error');
        }
      };
    }
  );
}

function linkRowHtml(link: ManagedShareLink): string {
  return `
    <tr>
      <td class="file-share-label">${esc(link.label)}</td>
      <td><code>${esc(link.token_prefix)}…</code></td>
      <td class="text-right">${link.file_count}</td>
      <td class="text-xs">${link.expires_at ? esc(formatDateTime(link.expires_at).slice(0, 16)) : '無期限'}</td>
      <td>${STATUS_CHIPS[link.status]}</td>
      <td>${link.has_password ? 'あり' : 'なし'}</td>
      <td>${link.allow_download ? '可' : '不可'}</td>
      <td class="text-right">${link.access_count}</td>
      <td class="text-xs">${link.last_accessed_at ? esc(formatDateTime(link.last_accessed_at).slice(0, 16)) : '-'}</td>
      <td class="text-sm">${esc(link.created_by_name)}</td>
      <td>
        <div class="file-share-actions">
          <button type="button" class="btn btn-xs" data-fshare-toggle="${link.id}">${link.enabled ? '無効にする' : '有効にする'}</button>
          <select class="form-control file-share-expiry" data-fshare-expiry="${link.id}" aria-label="期限を変更">
            <option value="" selected>期限を変更…</option>
            ${lifetimeOptionsHtml(undefined)}
          </select>
          <button type="button" class="btn btn-xs" data-fshare-regen="${link.id}">URL を再発行</button>
          <button type="button" class="btn btn-xs share-btn-danger" data-fshare-delete="${link.id}">削除</button>
        </div>
      </td>
    </tr>
  `;
}

/** Lists the project's share links and lets a member disable, extend, reissue or delete them. */
export function openFileShareManageDialog(projectKey: string): void {
  openModal(
    '共有リンク',
    '<div class="file-share-manage" id="fshare-manage"><div class="empty-state">読み込み中です...</div></div>',
    (dlg) => {
      dlg.classList.add('file-share-manage-dialog');
      const body = dlg.querySelector<HTMLElement>('#fshare-manage')!;
      let links: ManagedShareLink[] = [];
      let byId = new Map<string, ManagedShareLink>();
      let reissued: { id: number; label: string; url: string; hasPassword: boolean } | null = null;
      let busy = false;

      function draw(): void {
        byId = new Map(links.map((link) => [String(link.id), link]));
        body.innerHTML = `
          ${reissued ? `<p class="text-sm" style="margin:0 0 6px;">「${esc(reissued.label)}」の URL を再発行しました。</p>${issuedUrlHtml(reissued.url, reissued.hasPassword)}` : ''}
          <p class="text-xs text-muted" style="margin:0;">URL はハッシュしか保存しないため、ここでは再表示できません。ラベルと URL の先頭 6 文字で見分けてください。</p>
          ${
            links.length === 0
              ? '<div class="empty-state">共有リンクはまだありません</div>'
              : `<div class="table-scroll-region">
                  <table class="data-table file-share-table">
                    <thead>
                      <tr>
                        <th>ラベル</th><th>URL の先頭</th><th>ファイル数</th><th>有効期限</th><th>状態</th><th>パスワード</th>
                        <th>ダウンロード</th><th>閲覧回数</th><th>最終閲覧</th><th>作成者</th><th>操作</th>
                      </tr>
                    </thead>
                    <tbody>${links.map(linkRowHtml).join('')}</tbody>
                  </table>
                </div>`
          }
        `;
      }

      async function load(): Promise<void> {
        try {
          const res: ListSharesResponse = await api(sharesPath(projectKey));
          links = res.links;
        } catch (err) {
          body.innerHTML = `<div class="empty-state">${esc(errorMessage(err))}</div>`;
          return;
        }
        draw();
      }

      async function runMutation(control: HTMLButtonElement | HTMLSelectElement, work: () => Promise<void>): Promise<void> {
        if (busy) return;
        busy = true;
        control.disabled = true;
        try {
          await work();
          draw();
        } catch (err) {
          toast(errorMessage(err), 'error');
          if (errorStatus(err) === 404) await load();
          else draw();
        } finally {
          busy = false;
        }
      }

      const patchLink = (control: HTMLButtonElement | HTMLSelectElement, id: string, payload: Record<string, unknown>, done: string) =>
        runMutation(control, async () => {
          const res: UpdateShareResponse = await api(`${sharesPath(projectKey)}/${id}`, { method: 'PATCH', body: payload });
          links = links.map((item) => (item.id === res.link.id ? res.link : item));
          if (res.share_url) {
            reissued = { id: res.link.id, label: res.link.label, url: res.share_url, hasPassword: res.link.has_password };
          }
          toast(done);
        });

      body.onclick = (e) => {
        const target = targetElement(e.target);
        if (!target) return;
        if (target.closest('#fshare-copy')) {
          if (reissued) void copyText(reissued.url, '共有 URL をコピーしました');
          return;
        }
        const toggleBtn = target.closest<HTMLButtonElement>('[data-fshare-toggle]');
        if (toggleBtn) {
          const id = toggleBtn.dataset.fshareToggle ?? '';
          const link = byId.get(id);
          if (!link) return;
          void patchLink(
            toggleBtn,
            id,
            { enabled: !link.enabled },
            link.enabled ? '共有リンクを無効にしました' : '共有リンクを有効にしました'
          );
          return;
        }
        const regenBtn = target.closest<HTMLButtonElement>('[data-fshare-regen]');
        if (regenBtn) {
          const id = regenBtn.dataset.fshareRegen ?? '';
          if (!id || !confirm('URL を再発行すると、これまでの URL は使えなくなります。続行しますか？')) return;
          void patchLink(regenBtn, id, { regenerate: true }, 'URL を再発行しました');
          return;
        }
        const deleteBtn = target.closest<HTMLButtonElement>('[data-fshare-delete]');
        if (deleteBtn) {
          const link = byId.get(deleteBtn.dataset.fshareDelete ?? '');
          if (!link || !confirm(`共有リンク「${link.label}」を削除しますか？この URL では閲覧できなくなります。`)) return;
          void runMutation(deleteBtn, async () => {
            await api(`${sharesPath(projectKey)}/${link.id}`, { method: 'DELETE' });
            links = links.filter((item) => item.id !== link.id);
            if (reissued?.id === link.id) reissued = null;
            toast('共有リンクを削除しました');
          });
        }
      };

      body.onchange = (e) => {
        const select = targetElement(e.target)?.closest<HTMLSelectElement>('select[data-fshare-expiry]');
        if (!select || !select.dataset.fshareExpiry || !select.value) return;
        void patchLink(select, select.dataset.fshareExpiry, { expires_at: expiresAtOf(select.value) }, '有効期限を変更しました');
      };

      void load();
    }
  );
}
