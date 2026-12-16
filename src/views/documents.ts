import '../css/drafts-conflict.css';
import { api, asText, esc, toast, formatDateTime, ICONS, icon, state } from '../api.ts';
import type { ApiData, ApiError } from '../api.ts';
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
import type { IconName } from '../icons.ts';
import { isImeComposing } from '../ime.ts';
import { bindMarkdownToolbar, renderMarkdown, renderMarkdownToolbarHtml } from '../markdown.ts';

export interface DocDraftData {
  icon: string;
  title: string;
  content: string;
}

export interface DocumentEditFormRenderOptions {
  initial: DocDraftData;
  restoredDraft: DraftRecord<DocDraftData> | null;
  serverChangedSinceDraft: boolean;
}

export interface DocumentPreviewElements {
  form: HTMLElement;
  switchBtn: HTMLElement;
  editPane: HTMLElement;
  previewBox: HTMLElement;
  textarea: HTMLTextAreaElement;
  titleInput: HTMLInputElement;
  iconSelect: HTMLSelectElement;
}

export interface DocumentPreviewController {
  show(): void;
  dispose(): void;
}

function isDocDraftDirty(cur: DocDraftData, base: DocDraftData): boolean {
  return cur.icon !== base.icon || cur.title !== base.title || cur.content !== base.content;
}

const DOC_ICONS: readonly IconName[] = ['file', 'folder', 'wiki', 'docs', 'git', 'settings', 'flag', 'calendar', 'checkSquare', 'package'];
const DOC_PICKER_ICONS: readonly IconName[] = ['file', 'docs', 'wiki', 'folder', 'git', 'flag', 'calendar', 'package'];

function docIconHtml(name: string, size = 15): string {
  return icon(DOC_ICONS.find((allowed) => allowed === name) ?? 'file', size);
}

/** Renders the Edit/Preview toggle switch button for the document editor header. */
export function renderDocumentPreviewSwitchHtml(): string {
  return `
    <button
      type="button"
      class="doc-preview-switch"
      id="doc-preview-switch"
      role="switch"
      aria-checked="false"
      aria-label="プレビュー表示を切替"
      title="プレビュー表示を切替 (Cmd/Ctrl+Shift+P)"
    >
      <span class="doc-preview-switch-track" aria-hidden="true">
        <span class="doc-preview-switch-thumb"></span>
        <span class="doc-preview-switch-icon is-edit">${icon('edit', 13)}</span>
        <span class="doc-preview-switch-icon is-preview">${icon('eye', 14)}</span>
      </span>
      <span class="doc-preview-switch-label">プレビュー</span>
    </button>
  `;
}

/** Renders the live preview body containing the current icon, title, and sanitized Markdown. */
export function renderDocumentPreviewHtml(input: DocDraftData): string {
  const displayTitle = input.title.trim() || '無題のドキュメント';
  const bodySource = input.content.trim() ? input.content : '（内容なし）';
  return `
    <header class="doc-preview-header">
      <span class="icon-inline doc-preview-icon">${docIconHtml(input.icon, 20)}</span>
      <h2 class="doc-preview-title">${esc(displayTitle)}</h2>
    </header>
    <div class="md-body doc-preview-body">${renderMarkdown(bodySource, { diagrams: true })}</div>
  `;
}

/** Renders the document editor form card with the header preview switch and Markdown editor pane. */
export function renderDocumentEditFormHtml({ initial, restoredDraft, serverChangedSinceDraft }: DocumentEditFormRenderOptions): string {
  return `
    <form id="doc-edit-form" class="card doc-edit-card">
      <div class="card-header doc-edit-header">
        <div class="doc-edit-header-main">
          <span>ドキュメントを編集</span>
          ${renderDocumentPreviewSwitchHtml()}
        </div>
        <div class="doc-edit-header-actions">
          ${draftStatusHtml('doc-draft-status')}
          <button type="button" class="btn btn-sm" id="doc-cancel-btn">キャンセル</button>
          <button type="submit" class="btn btn-primary btn-sm">保存</button>
        </div>
      </div>
      <div class="card-body doc-edit-body">
        ${restoredDraft ? draftBannerHtml({ savedAt: restoredDraft.savedAt, serverChanged: serverChangedSinceDraft, discardBtnId: 'doc-draft-discard-btn' }) : ''}
        <div class="doc-edit-pane" id="doc-edit-pane">
          <div class="doc-meta-row">
            <select class="form-control doc-icon-select" name="icon" id="doc-icon-select" aria-label="アイコン">
              ${DOC_PICKER_ICONS.map((k) => `<option value="${k}" ${initial.icon === k ? 'selected' : ''}>${k}</option>`).join('')}
            </select>
            <input class="form-control doc-title-input" name="title" id="doc-title-input" value="${esc(initial.title)}" required placeholder="タイトル" />
          </div>
          <div class="md-editor-box" id="doc-md-editor">
            <textarea name="content" id="doc-content-ta" class="doc-content-textarea" placeholder="Markdownでドキュメントを記述...（画像貼付/D&D対応）">${esc(initial.content)}</textarea>
            ${renderMarkdownToolbarHtml('doc', { mention: false, showPreviewButton: false })}
          </div>
        </div>
        <article id="doc-preview-box" class="doc-preview-pane" tabindex="-1" hidden></article>
      </div>
    </form>
  `;
}

/** Returns true when a keydown event matches Cmd/Ctrl + Shift + P without Alt or key repeat. */
export function isDocumentPreviewShortcut(
  e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'key' | 'repeat'>
): boolean {
  if (e.repeat) return false;
  return (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p';
}

/** Binds the preview switch and Cmd/Ctrl+Shift+P shortcut inside the document editor form. */
export function bindDocumentPreviewSwitch(elements: DocumentPreviewElements): DocumentPreviewController {
  const { form, switchBtn, editPane, previewBox, textarea, titleInput, iconSelect } = elements;
  let previewMode = switchBtn.getAttribute('aria-checked') === 'true';

  const renderPreview = () => {
    previewBox.innerHTML = renderDocumentPreviewHtml({
      icon: iconSelect.value,
      title: titleInput.value,
      content: textarea.value,
    });
  };

  const applyState = (next: boolean, focusTarget: 'switch' | 'textarea' | 'none' = 'none') => {
    previewMode = next;
    switchBtn.setAttribute('aria-checked', next ? 'true' : 'false');
    form.classList.toggle('is-preview', next);
    editPane.hidden = next;
    previewBox.hidden = !next;
    if (next) renderPreview();
    else previewBox.innerHTML = '';
    if (focusTarget === 'switch') {
      switchBtn.focus();
    } else if (focusTarget === 'textarea') {
      textarea.focus();
    }
  };

  const onSwitchClick = () => {
    applyState(!previewMode, 'none');
  };

  const onTextareaInput = () => {
    if (previewMode) renderPreview();
  };

  const onFormKeyDown = (e: KeyboardEvent) => {
    if (isImeComposing(e)) return;
    if (!isDocumentPreviewShortcut(e)) return;
    e.preventDefault();
    applyState(!previewMode, previewMode ? 'textarea' : 'switch');
  };

  const onFormInvalid = () => {
    if (previewMode) applyState(false, 'none');
  };

  switchBtn.addEventListener('click', onSwitchClick);
  textarea.addEventListener('input', onTextareaInput);
  form.addEventListener('keydown', onFormKeyDown);
  form.addEventListener('invalid', onFormInvalid, true);

  return {
    show: () => applyState(true),
    dispose: () => {
      switchBtn.removeEventListener('click', onSwitchClick);
      textarea.removeEventListener('input', onTextareaInput);
      form.removeEventListener('keydown', onFormKeyDown);
      form.removeEventListener('invalid', onFormInvalid, true);
    },
  };
}

export async function renderDocuments(container: HTMLElement, projectKey: string) {
  const userId = state.user?.id;
  let docs: ApiData[] = [];
  const requestedDocId = Number(new URLSearchParams(location.search).get('doc')) || null;
  let activeId: number | null = requestedDocId;
  let editMode = false;
  let loadSeq = 0;
  let draftSession: DraftSession | null = null;
  let previewController: DocumentPreviewController | null = null;

  const disposeEditorBindings = () => {
    previewController?.dispose();
    previewController = null;
    draftSession?.dispose();
    draftSession = null;
  };

  async function load() {
    const seq = ++loadSeq;
    disposeEditorBindings();
    const res = await api(`/api/projects/${encodeURIComponent(projectKey)}/documents?summary=1`);
    // A later load started while this one waited; it renders.
    if (seq !== loadSeq) return;
    docs = res.documents || [];
    if ((!activeId || !docs.some((d) => d.id === activeId)) && docs.length > 0) activeId = docs[0].id;
    const listed = docs.find((d) => d.id === activeId) || null;
    const detail =
      listed &&
      (await api(`/api/projects/${encodeURIComponent(projectKey)}/documents/${listed.id}`).catch((err: ApiError) => {
        if (err.status !== 404) throw err;
      }));
    if (seq !== loadSeq) return;
    // The page was deleted or saved after the tree loaded.
    if (listed && detail?.document.updated_at !== listed.updated_at) return load();
    const current = listed && { ...listed, ...detail.document };

    function buildTree(parentId: number | null = null, depth = 0): string {
      return docs
        .filter((d) => (d.parent_id || null) === parentId)
        .map((d) => {
          const childrenHtml = buildTree(d.id, depth + 1);
          const activeClass = d.id === activeId ? ' is-active' : '';
          return `
            <div>
              <div class="doc-tree-item${activeClass}" style="--doc-depth:${depth}" data-doc-id="${d.id}">
                <span class="doc-tree-label">${docIconHtml(d.icon, 14)} ${esc(d.title)}</span>
                <button type="button" class="icon-btn doc-tree-add-btn" data-needs="member" data-add-child="${d.id}" title="子ドキュメントを追加">+</button>
              </div>
              ${childrenHtml}
            </div>
          `;
        })
        .join('');
    }

    let mainHtml = '';
    let docScope = '';
    let docBase: DocDraftData = { icon: 'file', title: '', content: '' };
    let docInitial: DocDraftData = { icon: 'file', title: '', content: '' };
    let restoredDraft: DraftRecord<DocDraftData> | null = null;
    let serverChangedSinceDraft = false;
    let lockUpdatedAt: string | undefined;

    if (editMode && current) {
      docScope = `doc-edit:${current.id}`;
      docBase = {
        icon: String(current.icon || 'file'),
        title: String(current.title || ''),
        content: String(current.content || ''),
      };
      docInitial = { ...docBase };
      lockUpdatedAt = current.updated_at;

      const saved = await draftStore.load<DocDraftData>(userId, docScope);
      if (seq !== loadSeq) return;
      if (saved) {
        const merged: DocDraftData = {
          icon: typeof saved.data.icon === 'string' ? saved.data.icon : docBase.icon,
          title: typeof saved.data.title === 'string' ? saved.data.title : docBase.title,
          content: typeof saved.data.content === 'string' ? saved.data.content : docBase.content,
        };
        if (isDocDraftDirty(merged, docBase)) {
          restoredDraft = saved;
          docInitial = merged;
          if (saved.baseUpdatedAt) {
            serverChangedSinceDraft = saved.baseUpdatedAt !== current.updated_at;
            lockUpdatedAt = saved.baseUpdatedAt;
          }
        } else {
          await draftStore.clear(userId, docScope);
        }
      }

      mainHtml = renderDocumentEditFormHtml({
        initial: docInitial,
        restoredDraft,
        serverChangedSinceDraft,
      });
    } else if (current) {
      mainHtml = `
        <div class="card">
          <div class="card-header doc-view-header">
            <div class="flex items-center gap-2">
              <span class="icon-inline doc-view-icon">${docIconHtml(current.icon, 19)}</span>
              <span class="doc-view-title">${esc(current.title)}</span>
            </div>
            <div class="flex gap-2">
              <button type="button" class="btn-pill" id="doc-edit-btn" data-needs="member">${ICONS.edit} 編集</button>
              <button type="button" class="btn-pill" id="doc-add-sub-btn" data-needs="member">+ 子ページ</button>
              <button type="button" class="btn-pill doc-del-btn" id="doc-del-btn" data-needs="member">削除</button>
            </div>
          </div>
          <div class="card-body doc-view-body">
            <div class="md-body">${renderMarkdown(current.content || 'まだ内容がありません。「編集」から記述できます。', { diagrams: true })}</div>
            <div class="text-xs text-muted mt-3 doc-view-meta">
              最終更新: ${esc(current.updated_by_name || '')} (${esc(formatDateTime(current.updated_at))})
            </div>
          </div>
        </div>
      `;
    } else {
      mainHtml = `
        <div class="card">
          <div class="empty-state doc-empty-state">
            <div class="doc-empty-icon">${icon('docs', 30)}</div>
            <p class="doc-empty-title">ドキュメントがまだありません</p>
            <p class="text-sm text-muted doc-empty-desc">階層構造で仕様書・議事録・設計ドキュメントを整理できます。</p>
            <button type="button" class="btn btn-primary" id="doc-empty-create" data-needs="member">+ 最初のドキュメントを作成</button>
          </div>
        </div>
      `;
    }

    container.innerHTML = `
      <div class="bl-section-head">
        <span class="doc-section-title">ドキュメント</span>
        <button type="button" class="btn-pill" id="doc-new-root" data-needs="member">+ ドキュメントを追加</button>
      </div>
      <div class="docs-layout">
        <div class="card doc-tree-card">
          <div class="text-xs text-muted doc-tree-heading">ツリー (${docs.length})</div>
          ${buildTree() || '<div class="text-xs text-muted doc-tree-empty">ページなし</div>'}
        </div>
        <div>${mainHtml}</div>
      </div>
    `;

    const createDoc = async (parentId: number | null = null) => {
      const title = prompt('ドキュメントのタイトルを入力してください', '新しいドキュメント');
      if (!title) return;
      const res = await api(`/api/projects/${encodeURIComponent(projectKey)}/documents`, {
        method: 'POST',
        body: { title, parent_id: parentId, content: `# ${title}\n\n` },
      });
      activeId = res.document.id;
      editMode = true;
      await load();
    };

    container.querySelector<HTMLElement>('#doc-new-root')!.onclick = () => createDoc(null);
    const emptyBtn = container.querySelector<HTMLElement>('#doc-empty-create');
    if (emptyBtn) emptyBtn.onclick = () => createDoc(null);

    container.querySelectorAll<HTMLElement>('[data-doc-id]').forEach((el) => {
      el.onclick = () => {
        activeId = Number(el.dataset.docId);
        editMode = false;
        void load();
      };
    });
    container.querySelectorAll<HTMLElement>('[data-add-child]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        void createDoc(Number(btn.dataset.addChild));
      };
    });

    const editBtn = container.querySelector<HTMLElement>('#doc-edit-btn');
    if (editBtn)
      editBtn.onclick = () => {
        editMode = true;
        void load();
      };
    const subBtn = container.querySelector<HTMLElement>('#doc-add-sub-btn');
    if (subBtn && current) subBtn.onclick = () => createDoc(current.id);
    const countDescendants = (parentId: number): number =>
      docs.filter((d) => d.parent_id === parentId).reduce((sum, child) => sum + 1 + countDescendants(child.id), 0);

    const delBtn = container.querySelector<HTMLElement>('#doc-del-btn');
    if (delBtn && current) {
      delBtn.onclick = async () => {
        const descendants = countDescendants(current.id);
        const promptText =
          descendants > 0
            ? `ドキュメント「${current.title}」と配下の${descendants}件の子ドキュメントを削除しますか？`
            : `ドキュメント「${current.title}」を削除しますか？`;
        if (!confirm(promptText)) return;
        await api(`/api/projects/${encodeURIComponent(projectKey)}/documents/${current.id}`, { method: 'DELETE' });
        toast('ドキュメントを削除しました');
        activeId = null;
        editMode = false;
        await load();
      };
    }

    const cancelBtn = container.querySelector<HTMLElement>('#doc-cancel-btn');
    if (cancelBtn)
      cancelBtn.onclick = () => {
        disposeEditorBindings();
        editMode = false;
        void load();
      };
    const form = container.querySelector<HTMLFormElement>('#doc-edit-form');
    if (form && current) {
      const editorEl = container.querySelector<HTMLElement>('#doc-md-editor');
      const docTa = container.querySelector<HTMLTextAreaElement>('#doc-content-ta');
      const editPane = container.querySelector<HTMLElement>('#doc-edit-pane');
      const previewBox = container.querySelector<HTMLElement>('#doc-preview-box');
      const switchBtn = container.querySelector<HTMLElement>('#doc-preview-switch');
      const titleInput = container.querySelector<HTMLInputElement>('#doc-title-input');
      const iconSelect = container.querySelector<HTMLSelectElement>('#doc-icon-select');
      const statusEl = container.querySelector<HTMLElement>('#doc-draft-status');

      if (editorEl && docTa) {
        bindMarkdownToolbar(editorEl, docTa, null, 'doc', [], {
          projectKey,
          showDiagramPreview: () => previewController?.show(),
        });
      }

      if (switchBtn && editPane && previewBox && docTa && titleInput && iconSelect) {
        previewController = bindDocumentPreviewSwitch({
          form,
          switchBtn,
          editPane,
          previewBox,
          textarea: docTa,
          titleInput,
          iconSelect,
        });
      }

      const readDocDraft = (): DocDraftData => {
        const raw = Object.fromEntries(new FormData(form).entries());
        return {
          icon: asText(raw.icon) || 'file',
          title: asText(raw.title),
          content: asText(raw.content),
        };
      };

      const session = createDraftSession<DocDraftData>({
        userId,
        scope: docScope,
        getData: readDocDraft,
        isDirty: (data) => isDocDraftDirty(data, docBase),
        getMeta: () => (lockUpdatedAt ? { baseUpdatedAt: lockUpdatedAt } : {}),
        onSaved: () => setDraftStatus(statusEl, 'saved'),
        onCleared: () => setDraftStatus(statusEl, 'idle'),
      });
      draftSession = session;
      if (restoredDraft) setDraftStatus(statusEl, 'saved');

      form.addEventListener('input', () => session.schedule());
      form.addEventListener('change', () => session.schedule());

      const discardBtn = container.querySelector<HTMLElement>('#doc-draft-discard-btn');
      if (discardBtn) {
        discardBtn.onclick = async () => {
          disposeEditorBindings();
          await draftStore.clear(userId, docScope);
          toast('下書きを破棄して最新の内容に戻しました');
          await load();
        };
      }

      const saveDocument = async (body: Record<string, unknown>, expectedUpdatedAt: string | undefined): Promise<void> => {
        const reqBody = expectedUpdatedAt ? { ...body, expected_updated_at: expectedUpdatedAt } : body;
        try {
          await api(`/api/projects/${encodeURIComponent(projectKey)}/documents/${current.id}`, {
            method: 'PATCH',
            body: reqBody,
          });
          disposeEditorBindings();
          await draftStore.clear(userId, docScope);
          toast('ドキュメントを保存しました');
          editMode = false;
          await load();
        } catch (err) {
          if (isConflictError(err)) {
            openConflictModal({
              entityLabel: `ドキュメント「${current.title}」`,
              titleLabel: 'タイトル',
              localTitle: asText(body.title),
              serverTitle: String(err.current.title || ''),
              bodyLabel: '本文',
              localBody: asText(body.content),
              serverBody: String(err.current.content || ''),
              extraFields: [{ label: 'アイコン', localValue: asText(body.icon), serverValue: String(err.current.icon || '') }],
              serverUpdatedAt: err.current.updated_at,
              serverUpdatedBy: err.current.updated_by_name,
              onReloadLatest: async () => {
                disposeEditorBindings();
                await draftStore.clear(userId, docScope);
                toast('最新の内容を読み込みました');
                await load();
              },
              onOverwrite: async () => {
                await saveDocument(body, err.current.updated_at);
              },
            });
            return;
          }
          toast((err as Error).message, 'error');
        }
      };

      form.onsubmit = async (e) => {
        e.preventDefault();
        const body = Object.fromEntries(new FormData(form).entries());
        await saveDocument(body, lockUpdatedAt);
      };
    }
  }

  await load();
}
