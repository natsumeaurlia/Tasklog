import { api, state, esc, toast, formatDateTime, optionsHtml, ICONS } from '../api.ts';
import type { ApiData } from '../api.ts';
import { openFileShareCreateDialog, openFileShareManageDialog } from './file-share-dialog.ts';

function fileBadgeHtml(filename: string | null | undefined, isFolder: boolean): string {
  if (isFolder) {
    return `<span style="display:inline-flex;vertical-align:-3px;margin-right:6px;color:#eab308;">${ICONS.folder}</span>`;
  }
  const ext = (filename || '').split('.').pop()!.toLowerCase();
  const map: Partial<Record<string, { bg: string; lbl: string }>> = {
    pdf: { bg: '#d9383a', lbl: 'PDF' },
    xlsx: { bg: '#15803d', lbl: 'XLS' },
    xls: { bg: '#15803d', lbl: 'XLS' },
    csv: { bg: '#15803d', lbl: 'CSV' },
    docx: { bg: '#3b82f6', lbl: 'DOC' },
    doc: { bg: '#3b82f6', lbl: 'DOC' },
    png: { bg: '#8b5cf6', lbl: 'IMG' },
    jpg: { bg: '#8b5cf6', lbl: 'IMG' },
    jpeg: { bg: '#8b5cf6', lbl: 'IMG' },
    zip: { bg: '#f59e0b', lbl: 'ZIP' },
  };
  const info = map[ext] || { bg: '#64748b', lbl: 'FILE' };
  return `<span style="display:inline-flex;align-items:center;justify-content:center;width:28px;height:18px;border-radius:3px;background:${info.bg};color:#fff;font-size:9px;font-weight:700;margin-right:7px;vertical-align:1px;">${info.lbl}</span>`;
}

export async function renderFiles(container: HTMLElement, projectKey: string) {
  const meta = state.projectMeta;
  let currentFolder = '/';
  let searchQ = '';
  let uploaderId = '';
  let selectedIds = new Set<number>();
  const canShare = !(state.user?.role === 'guest' || meta?.project?.my_role === 'guest');

  async function load() {
    const q = new URLSearchParams({ folder: currentFolder });
    if (searchQ) q.set('q', searchQ);
    if (uploaderId) q.set('uploaderId', uploaderId);

    const data = await api(`/api/projects/${encodeURIComponent(projectKey)}/files?${q.toString()}`);
    const items = data.items || [];
    const recentFiles = data.recentFiles || [];

    const crumbs = currentFolder === '/' ? [''] : ['', ...currentFolder.split('/').filter(Boolean)];
    const crumbHtml = crumbs
      .map((part, idx) => {
        const path = idx === 0 ? '/' : '/' + crumbs.slice(1, idx + 1).join('/');
        if (idx === 0 && crumbs.length === 1) return `<span style="color:#222;">ファイル</span>`;
        return `<a href="#" data-folder="${esc(path)}" style="font-weight:700;${idx === 0 ? 'color:#222;' : ''}">${idx === 0 ? 'ファイル' : esc(part)}</a>`;
      })
      .join(' / ');

    const bulkBarHtml = (pos: string) => `
      <div class="flex justify-between items-center" style="padding:10px 14px;${pos === 'top' ? 'border-bottom:1px solid #e6e6e6;' : 'border-top:1px solid #e6e6e6;'}flex-wrap:wrap;gap:8px;">
        <label class="flex items-center gap-2 text-sm" style="cursor:pointer;">
          <input type="checkbox" class="file-chk-all" ${items.length > 0 && selectedIds.size === items.length ? 'checked' : ''} /> すべて選択
        </label>
        <div class="flex items-center gap-2">
          <span class="text-xs text-muted">チェックした項目の</span>
          <button type="button" class="btn btn-xs file-act-rename" ${selectedIds.size !== 1 ? 'disabled' : ''}>名前を変更</button>
          <button type="button" class="btn btn-xs file-act-delete" ${selectedIds.size === 0 ? 'disabled' : ''}>削除</button>
          <button type="button" class="btn btn-xs file-act-download" ${selectedIds.size === 0 ? 'disabled' : ''}>ダウンロード</button>
          ${canShare ? `<button type="button" class="btn btn-xs file-act-share" ${selectedIds.size === 0 ? 'disabled' : ''}>${ICONS.link} 共有リンクを作成</button>` : ''}
        </div>
      </div>
    `;

    container.innerHTML = `
      <div class="files-layout">
        <div>
          <div class="bl-section-head">
            <div style="font-size:15px;font-weight:700;">${crumbHtml}</div>
            <div class="flex gap-2">
              ${canShare ? `<button type="button" class="btn-pill" id="file-share-links">${ICONS.link} 共有リンク</button>` : ''}
              <button type="button" class="btn-pill" id="file-new-folder">${ICONS.folderPlus} 新しいフォルダ</button>
              <label class="btn-pill" style="cursor:pointer;">
                ${ICONS.filePlus} 新しいファイル
                <input type="file" id="file-upload-input" style="display:none;" />
              </label>
            </div>
          </div>

          <div class="card">
            ${bulkBarHtml('top')}
            <div class="table-scroll-region">
              <table class="data-table">
                <thead>
                  <tr>
                    <th style="width:34px;"></th>
                    <th>名前</th>
                    <th style="width:96px;">サイズ</th>
                    <th style="width:120px;">登録者</th>
                    <th style="width:136px;">登録日時</th>
                  </tr>
                </thead>
                <tbody>
                  ${
                    currentFolder !== '/' && !searchQ
                      ? `<tr><td></td><td colspan="4"><a href="#" id="file-go-up" style="font-weight:600;display:inline-flex;align-items:center;gap:4px;">${ICONS.arrowUp} 上の階層へ</a></td></tr>`
                      : ''
                  }
                  ${
                    items.length
                      ? items
                          .map((it: ApiData) => {
                            if (it.is_folder) {
                              const parentPath = it.folder_path || '/';
                              const nextPath = parentPath === '/' ? `/${it.filename}` : `${parentPath}/${it.filename}`;
                              return `
                                <tr>
                                  <td style="text-align:center;"><input type="checkbox" class="file-chk" data-fid="${it.id}" ${selectedIds.has(it.id) ? 'checked' : ''} /></td>
                                  <td>${fileBadgeHtml(it.filename, true)}<a href="#" data-folder="${esc(nextPath)}" style="font-weight:600;">${esc(it.filename)}</a></td>
                                  <td class="text-muted">-</td>
                                  <td class="text-sm">${esc(it.uploader_name || '')}</td>
                                  <td class="text-xs text-muted">${esc(formatDateTime(it.created_at).slice(0, 16))}</td>
                                </tr>
                              `;
                            }
                            return `
                              <tr>
                                <td style="text-align:center;"><input type="checkbox" class="file-chk" data-fid="${it.id}" ${selectedIds.has(it.id) ? 'checked' : ''} /></td>
                                <td>${fileBadgeHtml(it.filename, false)}<a href="/api/attachments/${it.id}/download" target="_blank" rel="noopener" style="font-weight:600;">${esc(it.filename)}</a></td>
                                <td class="text-sm text-muted">${Math.max(1, Math.round((it.size_bytes || 0) / 1024))} KB</td>
                                <td class="text-sm">${esc(it.uploader_name || '')}</td>
                                <td class="text-xs text-muted">${esc(formatDateTime(it.created_at).slice(0, 16))}</td>
                              </tr>
                            `;
                          })
                          .join('')
                      : '<tr><td colspan="5"><div class="empty-state">このフォルダにファイルはありません（Cloudflare R2に保存されます）</div></td></tr>'
                  }
                </tbody>
              </table>
            </div>
            ${bulkBarHtml('bottom')}
          </div>
        </div>

        <!-- Right Sidebar -->
        <div class="flex" style="flex-direction:column;gap:18px;">
          <section>
            <div class="bl-section-head"><strong style="font-size:13px;">最近追加されたファイル</strong></div>
            <div class="card">
              ${
                recentFiles.length
                  ? recentFiles
                      .map(
                        (f: ApiData) => `
                      <div style="padding:10px 14px;border-bottom:1px solid #ececec;">
                        <div>${fileBadgeHtml(f.filename, false)}<a href="/api/attachments/${f.id}/download" target="_blank" rel="noopener" style="font-size:12px;font-weight:600;">${esc(f.filename)}</a></div>
                        <div class="text-xs text-muted" style="text-align:right;margin-top:3px;">${esc(formatDateTime(f.created_at).slice(0, 16))} / ${esc(f.uploader_name || '')}</div>
                      </div>
                    `
                      )
                      .join('')
                  : '<div class="empty-state" style="padding:20px;">最近追加されたファイルはありません</div>'
              }
            </div>
          </section>

          <section>
            <div class="bl-section-head"><strong style="font-size:13px;">ファイルを検索</strong></div>
            <div class="card card-body" style="padding:14px;">
              <form id="files-search-form">
                <div class="form-group">
                  <label class="form-label">登録者</label>
                  <div class="assignee-filter-wrap">
                    <select class="form-control" id="files-uploader-sel">
                      <option value=""></option>
                      ${optionsHtml(meta?.members || [], uploaderId)}
                    </select>
                    <button type="button" class="btn-circle ${String(uploaderId) === String(state.user?.id) ? 'active' : ''}" id="files-uploader-me" title="自分が更新">${ICONS.me}</button>
                  </div>
                </div>
                <div class="form-group mb-2">
                  <label class="form-label">キーワード</label>
                  <input class="form-control" id="files-kw-input" value="${esc(searchQ)}" placeholder="ファイル名を入力" />
                </div>
                <div class="flex justify-between">
                  <button type="button" class="btn btn-xs" id="files-search-clear">クリア</button>
                  <button type="submit" class="btn btn-dark btn-sm">検索</button>
                </div>
              </form>
            </div>
          </section>
        </div>
      </div>
    `;

    // Folder navigation
    container.querySelectorAll<HTMLElement>('[data-folder]').forEach((a) => {
      a.onclick = (e) => {
        e.preventDefault();
        currentFolder = a.dataset.folder!;
        searchQ = '';
        selectedIds.clear();
        load();
      };
    });
    const up = container.querySelector<HTMLElement>('#file-go-up');
    if (up) {
      up.onclick = (e) => {
        e.preventDefault();
        const parts = currentFolder.split('/').filter(Boolean);
        parts.pop();
        currentFolder = parts.length ? '/' + parts.join('/') : '/';
        selectedIds.clear();
        load();
      };
    }

    // Checkboxes & Bulk actions
    container.querySelectorAll<HTMLInputElement>('.file-chk-all').forEach((cb) => {
      cb.onchange = () => {
        if (cb.checked) items.forEach((it: ApiData) => selectedIds.add(it.id));
        else selectedIds.clear();
        load();
      };
    });
    container.querySelectorAll<HTMLInputElement>('.file-chk').forEach((cb) => {
      cb.onchange = () => {
        const id = Number(cb.dataset.fid);
        if (cb.checked) selectedIds.add(id);
        else selectedIds.delete(id);
        load();
      };
    });

    container.querySelectorAll<HTMLElement>('.file-act-rename').forEach((btn) => {
      btn.onclick = async () => {
        const [id] = [...selectedIds];
        const target = items.find((x: ApiData) => x.id === id);
        if (!target) return;
        const nextName = prompt('新しい名前を入力してください', target.filename);
        if (!nextName || nextName === target.filename) return;
        await api(`/api/attachments/${id}`, { method: 'PATCH', body: { filename: nextName } });
        toast('名前を変更しました');
        selectedIds.clear();
        load();
      };
    });
    container.querySelectorAll<HTMLElement>('.file-act-delete').forEach((btn) => {
      btn.onclick = async () => {
        const folders = items.filter((x: ApiData) => selectedIds.has(x.id) && x.is_folder).length;
        const note = folders > 0 ? `\nフォルダ ${folders} 件は中のファイルもすべて削除されます。` : '';
        if (!confirm(`選択中の ${selectedIds.size} 件を削除しますか？${note}`)) return;
        const results = await Promise.all([...selectedIds].map((id) => api(`/api/attachments/${id}`, { method: 'DELETE' })));
        const deleted = results.reduce((sum, r) => sum + Number(r.deleted || 0), 0);
        toast(`${deleted} 件を削除しました`);
        selectedIds.clear();
        load();
      };
    });
    container.querySelectorAll<HTMLElement>('.file-act-download').forEach((btn) => {
      btn.onclick = () => {
        const files = items.filter((x: ApiData) => selectedIds.has(x.id) && !x.is_folder);
        if (files.length === 0) {
          toast('フォルダはダウンロードできません。ファイルを選択してください', 'error');
          return;
        }
        // Download links, unlike new windows, are not stopped by the popup blocker after the first one.
        for (const item of files) {
          const link = document.createElement('a');
          link.href = `/api/attachments/${item.id}/download?download=1`;
          link.download = item.filename;
          link.click();
        }
        if (files.length < selectedIds.size) toast('選択中のフォルダはダウンロードの対象外です');
      };
    });

    container.querySelectorAll<HTMLElement>('.file-act-share').forEach((btn) => {
      btn.onclick = () =>
        openFileShareCreateDialog(
          projectKey,
          items.filter((x: ApiData) => selectedIds.has(x.id))
        );
    });
    const shareLinksBtn = container.querySelector<HTMLElement>('#file-share-links');
    if (shareLinksBtn) shareLinksBtn.onclick = () => openFileShareManageDialog(projectKey);

    // Create folder & upload
    container.querySelector<HTMLElement>('#file-new-folder')!.onclick = async () => {
      const name = prompt('作成するフォルダ名を入力してください');
      if (!name) return;
      await api(`/api/projects/${encodeURIComponent(projectKey)}/files/folder`, {
        method: 'POST',
        body: { name, folder: currentFolder },
      });
      toast(`フォルダ「${name}」を作成しました`);
      load();
    };
    container.querySelector<HTMLInputElement>('#file-upload-input')!.onchange = async (e: Event) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const fd = new FormData();
      fd.append('file', file);
      fd.append('folder', currentFolder);
      try {
        await api(`/api/projects/${encodeURIComponent(projectKey)}/files/upload`, { method: 'POST', body: fd });
        toast(`${file.name} をアップロードしました`);
        load();
      } catch (err) {
        toast((err as Error).message, 'error');
      }
    };

    // Search sidebar
    container.querySelector<HTMLFormElement>('#files-search-form')!.onsubmit = (e) => {
      e.preventDefault();
      searchQ = container.querySelector<HTMLInputElement>('#files-kw-input')!.value.trim();
      uploaderId = container.querySelector<HTMLSelectElement>('#files-uploader-sel')!.value;
      selectedIds.clear();
      load();
    };
    container.querySelector<HTMLElement>('#files-uploader-me')!.onclick = () => {
      const myId = String(state.user?.id || '');
      uploaderId = String(uploaderId) === myId ? '' : myId;
      selectedIds.clear();
      load();
    };
    container.querySelector<HTMLElement>('#files-search-clear')!.onclick = () => {
      searchQ = '';
      uploaderId = '';
      selectedIds.clear();
      load();
    };
  }

  await load();
}
