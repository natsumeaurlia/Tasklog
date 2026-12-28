import '../css/share.css';
import '../css/drafts-conflict.css';
import {
  api,
  asText,
  bindStarButtons,
  copyText,
  esc,
  formatDateTime,
  ICONS,
  isShareLink,
  state,
  toast,
  toggleAnchoredMenu,
} from '../api.ts';
import type { ApiData } from '../api.ts';
import { isConflictError, openConflictModal } from '../conflict-modal.ts';
import {
  createDraftSession,
  draftBannerHtml,
  draftStatusHtml,
  draftStore,
  setDraftStatus,
  type DraftRecord,
  type DraftSession,
} from '../drafts.ts';
import { bindMarkdownToolbar, renderMarkdown, renderMarkdownToolbarHtml } from '../markdown.ts';
import { mountMemories, openHandoff } from './memory-ui.ts';

interface WikiDraftData {
  name: string;
  tags: string;
  content: string;
}

function isWikiDraftDirty(cur: WikiDraftData, base: WikiDraftData): boolean {
  return cur.name !== base.name || cur.tags !== base.tags || cur.content !== base.content;
}

export async function renderWiki(container: HTMLElement, projectKey: string) {
  const userId = state.user?.id;
  const sp = new URLSearchParams(location.search);
  let activePageName = sp.get('page') || 'Home';
  let linkedPageName = sp.get('page');
  let newPageName = '';
  let searchQ = '';
  let activeTag = '';
  let mode = 'view'; // view | edit | new | history
  let tagsOpen = true;
  let pagesOpen = true;
  let currentWiki: ApiData = null;
  let currentRevisions: ApiData[] = [];
  let currentAttachments: ApiData[] = [];
  let draftSession: DraftSession | null = null;

  async function load() {
    draftSession?.dispose();
    draftSession = null;
    const listQuery = new URLSearchParams();
    if (searchQ) listQuery.set('q', searchQ);
    if (activeTag) listQuery.set('tag', activeTag);
    const listData = await api(`/api/projects/${encodeURIComponent(projectKey)}/wikis?${listQuery.toString()}`);
    const wikis = listData.wikis || [];
    const tags = listData.tags || [];

    if (linkedPageName && !isShareLink() && !wikis.some((w: ApiData) => w.name === linkedPageName)) {
      mode = 'new';
      newPageName = linkedPageName;
    }
    linkedPageName = null;

    if (mode !== 'new') {
      const target = wikis.find((w: ApiData) => w.name === activePageName) || wikis[0];
      if (target) {
        activePageName = target.name;
        const detail = await api(`/api/projects/${encodeURIComponent(projectKey)}/wikis/${encodeURIComponent(target.name)}`);
        currentWiki = detail.wiki;
        currentRevisions = detail.revisions || [];
        currentAttachments = detail.attachments || [];
      } else {
        currentWiki = null;
      }
    }

    const isGuest = state.user?.role === 'guest' || state.projectMeta?.project?.my_role === 'guest';

    let mainHtml = '';
    let editScope = '';
    let editBase: WikiDraftData = { name: '', tags: '', content: '' };
    let editInitial: WikiDraftData = { name: '', tags: '', content: '' };
    let restoredDraft: DraftRecord<WikiDraftData> | null = null;
    let serverChangedSinceDraft = false;
    let lockVersion: number | undefined;
    let lockUpdatedAt: string | undefined;

    if (mode === 'new' || (mode === 'edit' && currentWiki)) {
      const isNew = mode === 'new';
      editScope = isNew ? `wiki-new:${projectKey}` : `wiki-edit:${currentWiki.id}`;
      editBase = isNew
        ? { name: newPageName, tags: '', content: '' }
        : {
            name: String(currentWiki.name || ''),
            tags: (currentWiki.tags || []).join(', '),
            content: String(currentWiki.content || ''),
          };
      editInitial = { ...editBase };
      if (!isNew) {
        lockVersion = currentWiki.version;
        lockUpdatedAt = currentWiki.updated_at;
      }

      const saved = await draftStore.load<WikiDraftData>(userId, editScope);
      if (saved) {
        const merged: WikiDraftData = {
          name: typeof saved.data.name === 'string' ? saved.data.name : editBase.name,
          tags: typeof saved.data.tags === 'string' ? saved.data.tags : editBase.tags,
          content: typeof saved.data.content === 'string' ? saved.data.content : editBase.content,
        };
        if (isWikiDraftDirty(merged, editBase)) {
          restoredDraft = saved;
          editInitial = merged;
          if (!isNew) {
            const versionMoved = saved.baseVersion !== undefined && saved.baseVersion !== currentWiki.version;
            const timeMoved = saved.baseUpdatedAt !== undefined && saved.baseUpdatedAt !== currentWiki.updated_at;
            serverChangedSinceDraft = versionMoved || timeMoved;
            if (saved.baseVersion !== undefined) lockVersion = saved.baseVersion;
            if (saved.baseUpdatedAt !== undefined) lockUpdatedAt = saved.baseUpdatedAt;
          }
        } else {
          await draftStore.clear(userId, editScope);
        }
      }

      mainHtml = `
        <div class="card">
          <div class="card-header">
            <span>${isNew ? '新しいWikiページの作成' : `Wiki編集: ${esc(currentWiki.name)}`}</span>
            ${draftStatusHtml('wiki-draft-status')}
          </div>
          <form id="wiki-edit-form" class="card-body">
            ${restoredDraft ? draftBannerHtml({ savedAt: restoredDraft.savedAt, serverChanged: serverChangedSinceDraft, discardBtnId: 'wiki-draft-discard-btn' }) : ''}
            <div class="form-group">
              <label class="form-label">ページ名 *（スラッシュ区切りで階層表示可能 例: 設計/API仕様）</label>
              <input class="form-control" name="name" required value="${esc(editInitial.name)}" placeholder="例: 開発環境セットアップ" />
            </div>
            <div class="form-group">
              <label class="form-label">タグ（カンマ区切り）</label>
              <input class="form-control" name="tags" value="${esc(editInitial.tags)}" placeholder="例: 設計, インフラ, オンボーディング" />
            </div>
            ${
              !isGuest
                ? `<div class="form-group">
                    <label class="share-toggle-item">
                      <input type="checkbox" name="is_internal" value="1" ${!isNew && currentWiki.is_internal ? 'checked' : ''} />
                      <span>${ICONS.lock} 社内限定にする（ゲストユーザーから非表示）</span>
                    </label>
                  </div>`
                : ''
            }
            <div class="form-group">
              <label class="form-label">本文（Markdown記法）</label>
              <div class="md-editor-box" id="wiki-md-editor">
                <textarea name="content" id="wiki-content-ta" style="min-height:360px;font-family:ui-monospace,Menlo,monospace;">${esc(editInitial.content)}</textarea>
                <div id="wiki-preview-box" class="md-body" style="display:none;padding:16px;min-height:360px;background:#fafafa;"></div>
                ${renderMarkdownToolbarHtml('wiki', { mention: false })}
              </div>
            </div>
            <div class="flex justify-between">
              <button type="button" class="btn" id="wiki-cancel-btn">キャンセル</button>
              <button type="submit" class="btn btn-primary" style="min-width:96px;">保存する</button>
            </div>
          </form>
        </div>
      `;
    } else if (mode === 'history' && currentWiki) {
      mainHtml = `
        <div class="card">
          <div class="card-header">
            <span>変更履歴: ${esc(currentWiki.name)}</span>
            <button type="button" class="btn-pill" id="wiki-back-view">ページに戻る</button>
          </div>
          <div>
            ${currentRevisions
              .map(
                (r) => `
              <div style="padding:14px 18px;border-bottom:1px solid #ececec;">
                <div class="flex justify-between items-center mb-2">
                  <strong>v${r.version} - ${esc(r.name)}</strong>
                  <span class="text-xs text-muted">${esc(r.updated_by_name || '')} / ${esc(formatDateTime(r.created_at))}</span>
                </div>
                <pre style="margin:0;padding:10px;background:#f7f7f7;border:1px solid #e5e5e5;border-radius:4px;font-size:11px;max-height:160px;overflow:auto;">${esc((r.content || '').slice(0, 700))}</pre>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      `;
    } else if (currentWiki) {
      mainHtml = `
        <div>
          <div class="flex justify-between items-center" style="margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid #dcdcdc;flex-wrap:wrap;gap:10px;">
            <div class="flex items-center gap-2">
              <h2 style="margin:0;font-size:17px;font-weight:700;color:#222;">${esc(currentWiki.name)}</h2>
              ${currentWiki.is_internal ? `<span class="wiki-internal-badge">${ICONS.lock} 社内限定</span>` : ''}
              <button type="button" class="btn-circle" id="wiki-copy-btn" title="ページ名とURLをコピー">${ICONS.copy}</button>
              <button type="button" class="star-btn ${currentWiki.star_count > 0 ? 'starred' : ''}" data-star-type="wiki" data-needs="member" data-star-id="${currentWiki.id}">
                ${currentWiki.star_count > 0 ? ICONS.starFilled : ICONS.star} <span>${currentWiki.star_count || 0}</span>
              </button>
            </div>
          </div>

          <div class="flex justify-end items-center gap-2 mb-3" style="position:relative;">
            <button type="button" class="btn-pill" id="wiki-edit-btn" data-needs="member">${ICONS.edit} 編集</button>
            ${isShareLink() ? '' : `<button type="button" class="btn-pill" id="wiki-handoff-btn">${ICONS.pin} メモリに残す</button>`}
            <label class="btn-pill" data-needs="member" style="cursor:pointer;">
              ${ICONS.paperclip} ファイルを添付
              <input type="file" id="wiki-attach-input" style="display:none;" />
            </label>
            <button type="button" class="btn-circle" id="wiki-more-btn" data-needs="member" title="履歴・削除">${ICONS.dots}</button>
          </div>

          <div class="card">
            <div class="card-body" style="padding:24px 28px;">
              ${
                currentWiki.tags?.length
                  ? `<div class="flex gap-2 mb-3">${currentWiki.tags.map((t: ApiData) => `<span class="bl-chip" style="background:color-mix(in srgb, var(--link) 9%, #fff);color:var(--link);">#${esc(t)}</span>`).join('')}</div>`
                  : ''
              }
              <div class="md-body">${renderMarkdown(currentWiki.content, { diagrams: true })}</div>
              ${
                currentAttachments.length
                  ? `<div class="mt-3" style="padding-top:14px;border-top:1px solid #ececec;">
                      <strong class="text-xs text-muted">添付ファイル (${currentAttachments.length})</strong>
                      <div class="flex gap-2 mt-2" style="flex-wrap:wrap;">
                        ${currentAttachments.map((a) => `<a href="/api/attachments/${a.id}/download" target="_blank" rel="noopener" class="btn-pill" style="height:26px;font-size:11px;">${ICONS.paperclip} ${esc(a.filename)}</a>`).join('')}
                      </div>
                    </div>`
                  : ''
              }
              <div class="text-xs text-muted mt-3" style="padding-top:12px;border-top:1px solid #ececec;">
                最終更新: ${esc(currentWiki.updated_by_name || '')} (${esc(formatDateTime(currentWiki.updated_at))}) ・ v${currentWiki.version || 1}
              </div>
            </div>
          </div>
          ${isShareLink() ? '' : '<div id="wiki-memories-host" class="mt-3"></div>'}
        </div>
      `;
    } else {
      mainHtml =
        searchQ || activeTag
          ? `<div class="card"><div class="empty-state">条件に一致するWikiページはありません。</div></div>`
          : `<div class="card"><div class="empty-state">Wikiページがまだありません。「+ Wikiの追加」から作成してください。</div></div>`;
    }

    container.innerHTML = `
      <div class="wiki-layout">
        <div>
          <div class="bl-section-head">
            <strong style="font-size:15px;">Wiki</strong>
            <button type="button" class="btn-pill" id="wiki-new-btn" data-needs="member">+ Wikiの追加</button>
          </div>
          ${mainHtml}
        </div>

        <!-- Right Sidebar -->
        <div class="flex" style="flex-direction:column;gap:18px;">
          <section>
            <div class="bl-section-head"><strong style="font-size:13px;">Wiki検索</strong></div>
            <div class="card card-body" style="padding:12px;">
              <form id="wiki-search-form" class="flex gap-2">
                <input class="form-control" id="wiki-search-input" value="${esc(searchQ)}" style="height:32px;" />
                <button type="submit" class="btn btn-dark btn-sm" style="height:32px;">Wiki検索</button>
              </form>
            </div>
          </section>

          <section>
            <div class="bl-section-head">
              <button type="button" class="bl-section-title" style="font-size:13px;" id="wiki-toggle-tags">
                <span>${tagsOpen ? '⌃' : '⌄'}</span> タグ一覧 (${tags.length})
              </button>
            </div>
            <div class="card card-body" style="padding:12px;${tagsOpen ? '' : 'display:none;'}">
              ${
                tags.length
                  ? `<div class="filter-strip">
                      ${activeTag ? `<button type="button" class="bl-chip" data-wiki-tag="">すべて</button>` : ''}
                      ${tags.map((t: ApiData) => `<button type="button" class="bl-chip-green ${activeTag === t.name ? 'active' : ''}" data-wiki-tag="${esc(t.name)}">${esc(t.name)} (${t.count})</button>`).join('')}
                    </div>`
                  : '<span class="text-xs text-muted">タグがまだつけられていません。</span>'
              }
            </div>
          </section>

          <section>
            <div class="bl-section-head">
              <button type="button" class="bl-section-title" style="font-size:13px;" id="wiki-toggle-pages">
                <span>${pagesOpen ? '⌃' : '⌄'}</span> ページ一覧 (${wikis.length})
              </button>
            </div>
            <div class="card" style="padding:8px;${pagesOpen ? '' : 'display:none;'}">
              ${wikis
                .map((w: ApiData) => {
                  const depth = (w.name.match(/\//g) || []).length;
                  return `
                    <a href="#" class="wiki-page-item ${w.name === activePageName && mode === 'view' ? 'active' : ''}" style="padding-left:${12 + depth * 14}px;" data-wiki-page="${esc(w.name)}">
                      ${esc(w.name)}${w.is_internal ? ` <span class="wiki-internal-badge" style="margin-left:4px;">社内限定</span>` : ''}
                    </a>
                  `;
                })
                .join('')}
            </div>
          </section>
        </div>
      </div>
    `;

    // Bind sidebar events
    container.querySelector<HTMLElement>('#wiki-toggle-tags')!.onclick = () => {
      tagsOpen = !tagsOpen;
      void load();
    };
    container.querySelector<HTMLElement>('#wiki-toggle-pages')!.onclick = () => {
      pagesOpen = !pagesOpen;
      void load();
    };
    container.querySelector<HTMLFormElement>('#wiki-search-form')!.onsubmit = (e) => {
      e.preventDefault();
      searchQ = container.querySelector<HTMLInputElement>('#wiki-search-input')!.value.trim();
      mode = 'view';
      void load();
    };
    container.querySelectorAll<HTMLElement>('[data-wiki-tag]').forEach((btn) => {
      btn.onclick = () => {
        activeTag = btn.dataset.wikiTag!;
        mode = 'view';
        void load();
      };
    });
    container.querySelectorAll<HTMLElement>('[data-wiki-page]').forEach((a) => {
      a.onclick = (e) => {
        e.preventDefault();
        activePageName = a.dataset.wikiPage!;
        mode = 'view';
        void load();
      };
    });
    container.querySelector<HTMLElement>('#wiki-new-btn')!.onclick = () => {
      mode = 'new';
      newPageName = '';
      void load();
    };

    // View mode actions
    const copyBtn = container.querySelector<HTMLElement>('#wiki-copy-btn');
    if (copyBtn && currentWiki) {
      copyBtn.onclick = () => {
        void copyText(
          `${currentWiki.name} ${location.origin}/projects/${encodeURIComponent(projectKey)}/wiki?page=${encodeURIComponent(currentWiki.name)}`,
          'Wikiページ情報をコピーしました'
        );
      };
    }
    const memoriesHost = container.querySelector<HTMLElement>('#wiki-memories-host');
    if (memoriesHost && currentWiki) {
      const wiki = { id: currentWiki.id, name: currentWiki.name, version: currentWiki.version || 1, internal: !!currentWiki.is_internal };
      const empty = 'このページを出典にした共有メモリはまだありません。判断の要点は「メモリに残す」から登録できます。';
      const memories = mountMemories(memoriesHost, 'この判断の根拠・関連メモリ', { source_wiki_id: String(wiki.id) }, empty);
      container.querySelector<HTMLButtonElement>('#wiki-handoff-btn')!.onclick = () =>
        openHandoff({ projectKey, guest: isGuest, wiki }, () => void memories.then((reload) => reload()));
    }
    const editBtn = container.querySelector<HTMLElement>('#wiki-edit-btn');
    if (editBtn)
      editBtn.onclick = () => {
        mode = 'edit';
        void load();
      };
    const backBtn = container.querySelector<HTMLElement>('#wiki-back-view');
    if (backBtn)
      backBtn.onclick = () => {
        mode = 'view';
        void load();
      };

    const moreBtn = container.querySelector<HTMLElement>('#wiki-more-btn');
    if (moreBtn && currentWiki) {
      moreBtn.onclick = (e: MouseEvent) => {
        const menu = toggleAnchoredMenu(
          e,
          `<div class="dropdown-item" id="wm-hist"><span class="dd-icon">${ICONS.clock}</span>更新履歴 (v${currentWiki.version || 1})</div>
          ${currentWiki.name !== 'Home' ? `<div class="dropdown-divider"></div><div class="dropdown-item" id="wm-del" style="color:#d9383a;"><span class="dd-icon">${ICONS.trash}</span>ページを削除</div>` : ''}`,
          '170px'
        );
        if (!menu) return;
        menu.querySelector<HTMLElement>('#wm-hist')!.onclick = () => {
          menu.remove();
          mode = 'history';
          void load();
        };
        const delEl = menu.querySelector<HTMLElement>('#wm-del');
        if (delEl) {
          delEl.onclick = async () => {
            menu.remove();
            if (!confirm(`Wikiページ「${currentWiki.name}」を削除しますか？`)) return;
            await api(`/api/projects/${encodeURIComponent(projectKey)}/wikis/${currentWiki.id}`, { method: 'DELETE' });
            toast('Wikiページを削除しました');
            activePageName = 'Home';
            await load();
          };
        }
      };
    }

    const attInput = container.querySelector<HTMLInputElement>('#wiki-attach-input');
    if (attInput && currentWiki) {
      attInput.onchange = async (e: Event) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) return;
        const fd = new FormData();
        fd.append('file', file);
        fd.append('wiki_id', String(currentWiki.id));
        await api(`/api/projects/${encodeURIComponent(projectKey)}/files/upload`, { method: 'POST', body: fd });
        toast('Wikiにファイルを添付しました');
        await load();
      };
    }

    // Edit/New form
    const form = container.querySelector<HTMLFormElement>('#wiki-edit-form');
    if (form) {
      const ta = container.querySelector<HTMLTextAreaElement>('#wiki-content-ta')!;
      const prev = container.querySelector<HTMLElement>('#wiki-preview-box');
      const statusEl = container.querySelector<HTMLElement>('#wiki-draft-status');
      bindMarkdownToolbar(container.querySelector<HTMLElement>('#wiki-md-editor')!, ta, prev, 'wiki', [], {
        projectKey,
        wikiId: mode === 'edit' ? currentWiki?.id || null : null,
      });

      const readWikiDraft = (): WikiDraftData => {
        const raw = Object.fromEntries(new FormData(form).entries());
        return {
          name: asText(raw.name),
          tags: asText(raw.tags),
          content: asText(raw.content),
        };
      };

      const session = createDraftSession<WikiDraftData>({
        userId,
        scope: editScope,
        getData: readWikiDraft,
        isDirty: (data) => isWikiDraftDirty(data, editBase),
        getMeta: () => ({
          ...(lockUpdatedAt ? { baseUpdatedAt: lockUpdatedAt } : undefined),
          ...(lockVersion !== undefined ? { baseVersion: lockVersion } : undefined),
        }),
        onSaved: () => setDraftStatus(statusEl, 'saved'),
        onCleared: () => setDraftStatus(statusEl, 'idle'),
      });
      draftSession = session;
      if (restoredDraft) setDraftStatus(statusEl, 'saved');

      form.addEventListener('input', () => session.schedule());
      form.addEventListener('change', () => session.schedule());

      const discardBtn = container.querySelector<HTMLElement>('#wiki-draft-discard-btn');
      if (discardBtn) {
        discardBtn.onclick = async () => {
          session.dispose();
          await draftStore.clear(userId, editScope);
          toast('下書きを破棄して最新の内容に戻しました');
          await load();
        };
      }

      container.querySelector<HTMLElement>('#wiki-cancel-btn')!.onclick = () => {
        session.dispose();
        mode = 'view';
        void load();
      };

      const saveExistingWiki = async (
        body: Record<string, unknown>,
        expectedVersion: number | undefined,
        expectedUpdatedAt: string | undefined
      ): Promise<void> => {
        const reqBody: Record<string, unknown> = { ...body };
        if (expectedVersion !== undefined) reqBody.expected_version = expectedVersion;
        if (expectedUpdatedAt) reqBody.expected_updated_at = expectedUpdatedAt;
        try {
          const res = await api(`/api/projects/${encodeURIComponent(projectKey)}/wikis/${currentWiki.id}`, {
            method: 'PATCH',
            body: reqBody,
          });
          session.dispose();
          await draftStore.clear(userId, editScope);
          activePageName = res.wiki.name;
          toast('Wikiを保存しました');
          mode = 'view';
          await load();
        } catch (err) {
          if (isConflictError(err)) {
            const serverTags = Array.isArray(err.current.tags) ? err.current.tags.join(', ') : '';
            openConflictModal({
              entityLabel: `Wiki「${currentWiki.name}」`,
              titleLabel: 'ページ名',
              localTitle: asText(body.name),
              serverTitle: String(err.current.name || ''),
              bodyLabel: '本文',
              localBody: asText(body.content),
              serverBody: String(err.current.content || ''),
              extraFields: [{ label: 'タグ', localValue: asText(body.tags), serverValue: serverTags }],
              serverUpdatedAt: err.current.updated_at,
              serverUpdatedBy: err.current.updated_by_name,
              serverVersion: err.current.version,
              onReloadLatest: async () => {
                session.dispose();
                await draftStore.clear(userId, editScope);
                if (err.current.name) activePageName = err.current.name;
                toast('最新の内容を読み込みました');
                await load();
              },
              onOverwrite: async () => {
                await saveExistingWiki(body, err.current.version, err.current.updated_at);
              },
            });
            return;
          }
          toast((err as Error).message, 'error');
        }
      };

      form.onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        const body: Record<string, unknown> = Object.fromEntries(fd.entries());
        if (!isGuest) {
          body.is_internal = fd.get('is_internal') === '1';
        }
        if (mode === 'new') {
          try {
            const res = await api(`/api/projects/${encodeURIComponent(projectKey)}/wikis`, { method: 'POST', body });
            session.dispose();
            await draftStore.clear(userId, editScope);
            activePageName = res.wiki.name;
            toast(`Wiki「${res.wiki.name}」を作成しました`);
            mode = 'view';
            await load();
          } catch (err) {
            toast((err as Error).message, 'error');
          }
          return;
        }
        await saveExistingWiki(body, lockVersion, lockUpdatedAt);
      };
    }

    bindStarButtons(container);
  }

  await load();
}
