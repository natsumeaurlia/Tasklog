import '../css/share.css';
import '../css/issue-layout.css';
import '../css/drafts-conflict.css';
import {
  api,
  asText,
  state,
  isShareLink,
  esc,
  safeColor,
  safeHttpUrl,
  toast,
  refreshView,
  openModal,
  navigate,
  copyText,
  ICONS,
  priorityIconHtml,
  priorityLabel,
  categoryNamesHtml,
  avatarHtml,
  formatDateTime,
  formatDateWithTime,
  isOverdue,
  flameIconHtml,
  canManageProject,
  bindStarButtons,
  optionsHtml,
  toggleAnchoredMenu,
} from '../api.ts';
import type { ApiData, ApiError } from '../api.ts';
import { releasePath } from './burndown.ts';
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
import { bindMarkdownToolbar, bindNotifyChips, renderMarkdown, renderMarkdownToolbarHtml, renderNotifyChipsHtml } from '../markdown.ts';
import {
  bindBallPassButton,
  mountPeoplePicker,
  renderAvatarStackHtml,
  renderBallPillHtml,
  renderPersonChipsHtml,
  resolveIssueAssignees,
  resolveIssueReviewers,
} from './assignee-ui.ts';
import { bindCommentReactions, type ResponseSaves } from './comment-reactions.ts';
import { customFieldDetailRowsHtml } from './custom-fields.ts';
import { mountIssueChecklists } from './issue-checklists.ts';
import { mountMemories, openHandoff } from './memory-ui.ts';

function shareApprovalBadgeHtml(share: ApiData | null): string {
  if (!share) return '';
  if (!share.enabled) return '<span class="share-approval-chip is-paused">停止中</span>';
  if (share.approval_status === 'approved') return '<span class="share-approval-chip is-approved">承認済み</span>';
  if (share.approval_status === 'changes_requested') return '<span class="share-approval-chip is-changes">修正依頼</span>';
  return '<span class="share-approval-chip is-pending">共有中</span>';
}

function shareStatusBoxHtml(share: ApiData): string {
  const statusClass =
    share.approval_status === 'approved' ? 'is-approved' : share.approval_status === 'changes_requested' ? 'is-changes' : '';
  const approvalText =
    share.approval_status === 'approved'
      ? `承認済み (${esc(share.approved_by_name || '')} / ${esc(formatDateTime(share.approved_at))})`
      : share.approval_status === 'changes_requested'
        ? `修正依頼 (${esc(share.approved_by_name || '')} / ${esc(formatDateTime(share.approved_at))})`
        : '確認待ち';
  return `
    <div class="share-status-box ${statusClass}">
      <div class="flex items-center justify-between gap-2">
        <strong style="font-size:13px;">クライアント承認ステータス</strong>
        ${shareApprovalBadgeHtml(share)}
      </div>
      <div class="text-xs">${approvalText}</div>
      ${share.approval_note ? `<div class="text-xs" style="white-space:pre-wrap;padding-top:4px;border-top:1px solid rgba(15,23,42,0.08);">${esc(share.approval_note)}</div>` : ''}
    </div>
  `;
}

interface CommentDraftData {
  content: string;
  status_id: string;
  ball_holder_id: string;
  // Deliberate selection, as opposed to the value merely shown on load.
  ball_holder_explicit: boolean;
  resolution_id: string;
  milestone_id: string;
  due_date: string;
  actual_hours: string;
  notify_user_ids: number[];
}

interface InlineIssueDraftData {
  description?: string;
  [key: string]: unknown;
}

function sameNumberList(a: readonly number[], b: readonly number[]): boolean {
  const sa = [...a].sort((x, y) => x - y);
  const sb = [...b].sort((x, y) => x - y);
  return sa.length === sb.length && sa.every((v, idx) => v === sb[idx]);
}

function isCommentDraftDirty(cur: CommentDraftData, base: CommentDraftData): boolean {
  return (
    cur.content !== base.content ||
    cur.status_id !== base.status_id ||
    cur.ball_holder_id !== base.ball_holder_id ||
    cur.ball_holder_explicit !== base.ball_holder_explicit ||
    cur.resolution_id !== base.resolution_id ||
    cur.milestone_id !== base.milestone_id ||
    cur.due_date !== base.due_date ||
    cur.actual_hours !== base.actual_hours ||
    !sameNumberList(cur.notify_user_ids, base.notify_user_ids)
  );
}

export async function renderIssueDetail(container: HTMLElement, issueKey: string, commentId = 0) {
  if (window.innerWidth <= 820) document.getElementById('project-sidebar')?.classList.add('collapsed');
  const userId = state.user?.id;
  let commentFilter = 'all'; // all | comments_only
  let commentAsc = true;
  let commentIsInternal = false;
  let metaCollapsed = false;
  let subtasksOpen = false;
  let dockExpanded = false;
  let commentDraftAutoOpened = false;
  let descEditMode = false;
  let scrollHandler: (() => void) | null = null;
  let shareInfo: ApiData | null = null;
  let lastIssuedSharePath: string | null = null;
  let commentDraftSession: DraftSession | null = null;
  let descDraftSession: DraftSession | null = null;
  let checklistSection: ReturnType<typeof mountIssueChecklists> | undefined;
  let loadSeq = 0;
  const responseSaves: ResponseSaves = new Map();

  function cleanupScroll() {
    if (scrollHandler) {
      window.removeEventListener('scroll', scrollHandler);
      window.removeEventListener('tasklog:navigate', cleanupScroll);
      window.removeEventListener('popstate', cleanupScroll);
      scrollHandler = null;
    }
  }

  function disposeDrafts() {
    commentDraftSession?.dispose();
    commentDraftSession = null;
    descDraftSession?.dispose();
    descDraftSession = null;
  }

  async function reloadPreservingDrafts() {
    await commentDraftSession?.flush(false);
    await descDraftSession?.flush(false);
    await load();
  }

  async function load() {
    const seq = ++loadSeq;
    // Only a fetch started after the save can supersede its result.
    for (const [id, save] of responseSaves) if (!save.pending) responseSaves.delete(id);
    const clVersion = checklistSection?.version ?? 0;
    const isGuest = state.user?.role === 'guest' || state.projectMeta?.project?.my_role === 'guest';
    if (isGuest) commentIsInternal = false;
    const [data, shareRes] = await Promise.all([
      api(`/api/issues/${encodeURIComponent(issueKey)}`),
      isGuest ? Promise.resolve(null) : api(`/api/issues/${encodeURIComponent(issueKey)}/share`),
    ]);
    if (seq !== loadSeq) return;
    const i = data.issue;
    const meta = state.projectMeta;
    const overdue = isOverdue(i.due_date, i.is_closed);
    const doneChildren = (data.children || []).filter((c: ApiData) => c.is_closed).length;

    const commentScope = `issue-comment:${i.issue_key}`;
    const commentBase: CommentDraftData = {
      content: '',
      status_id: String(i.status_id ?? ''),
      ball_holder_id: i.ball_holder_id != null ? String(i.ball_holder_id) : '',
      ball_holder_explicit: false,
      resolution_id: i.resolution_id != null ? String(i.resolution_id) : '',
      milestone_id: i.milestone_id != null ? String(i.milestone_id) : '',
      due_date: String(i.due_date || ''),
      actual_hours: i.actual_hours != null ? String(i.actual_hours) : '',
      notify_user_ids: [],
    };
    let commentInitial: CommentDraftData = { ...commentBase };
    let restoredCommentDraft: DraftRecord<CommentDraftData> | null = null;

    const savedCommentDraft = await draftStore.load<CommentDraftData>(userId, commentScope);
    if (savedCommentDraft) {
      const merged: CommentDraftData = {
        content: typeof savedCommentDraft.data.content === 'string' ? savedCommentDraft.data.content : commentBase.content,
        status_id: typeof savedCommentDraft.data.status_id === 'string' ? savedCommentDraft.data.status_id : commentBase.status_id,
        // Without the flag (older drafts) the saved holder may be stale, so show the
        // current holder instead of a value that would not be sent.
        ball_holder_id:
          savedCommentDraft.data.ball_holder_explicit === true && typeof savedCommentDraft.data.ball_holder_id === 'string'
            ? savedCommentDraft.data.ball_holder_id
            : commentBase.ball_holder_id,
        ball_holder_explicit: savedCommentDraft.data.ball_holder_explicit === true,
        resolution_id:
          typeof savedCommentDraft.data.resolution_id === 'string' ? savedCommentDraft.data.resolution_id : commentBase.resolution_id,
        milestone_id:
          typeof savedCommentDraft.data.milestone_id === 'string' ? savedCommentDraft.data.milestone_id : commentBase.milestone_id,
        due_date: typeof savedCommentDraft.data.due_date === 'string' ? savedCommentDraft.data.due_date : commentBase.due_date,
        actual_hours:
          typeof savedCommentDraft.data.actual_hours === 'string' ? savedCommentDraft.data.actual_hours : commentBase.actual_hours,
        notify_user_ids: Array.isArray(savedCommentDraft.data.notify_user_ids) ? savedCommentDraft.data.notify_user_ids : [],
      };
      if (isCommentDraftDirty(merged, commentBase)) {
        restoredCommentDraft = savedCommentDraft;
        commentInitial = merged;
        if (!commentDraftAutoOpened) {
          dockExpanded = true;
          commentDraftAutoOpened = true;
        }
      } else {
        await draftStore.clear(userId, commentScope);
      }
    }

    const issueEditScope = `issue-edit:${i.issue_key}`;
    const descBase = String(i.description || '');
    let descInitial = descBase;
    let descLockUpdatedAt: string | undefined = i.updated_at;
    let restoredDescDraft: DraftRecord<InlineIssueDraftData> | null = null;
    let descServerChanged = false;
    let existingIssueEditPayload: InlineIssueDraftData = {};

    const savedIssueEditDraft = await draftStore.load<InlineIssueDraftData>(userId, issueEditScope);
    // A later load can finish reading its drafts first, and has then drawn already.
    if (seq !== loadSeq) return;
    // The page on screen keeps saving its drafts until this answer replaces it: one that failed or was overtaken draws nothing.
    cleanupScroll();
    disposeDrafts();
    shareInfo = shareRes?.share ?? null;
    if (savedIssueEditDraft && typeof savedIssueEditDraft.data.description === 'string') {
      existingIssueEditPayload = savedIssueEditDraft.data;
      if (savedIssueEditDraft.data.description !== descBase) {
        restoredDescDraft = savedIssueEditDraft;
        descInitial = savedIssueEditDraft.data.description;
        if (savedIssueEditDraft.baseUpdatedAt) {
          descServerChanged = savedIssueEditDraft.baseUpdatedAt !== i.updated_at;
          descLockUpdatedAt = savedIssueEditDraft.baseUpdatedAt;
        }
      }
    }

    const filteredComments = (data.comments || []).filter((c: ApiData) =>
      commentFilter === 'comments_only' ? Boolean((c.content || '').trim()) : true
    );
    const orderedComments = commentAsc ? filteredComments : [...filteredComments].reverse();

    const childRows = data.children.length
      ? `<table class="data-table">
          <tbody>
            ${data.children
              .map(
                (c: ApiData) => `
              <tr>
                <td style="width:82px;"><span class="pill pill-type" style="--pill:${safeColor(c.issue_type_color, '#1C7ED6')}">${esc(c.issue_type_name || 'タスク')}</span></td>
                <td style="width:118px;"><a href="/view/${esc(c.issue_key)}" data-nav="/view/${esc(c.issue_key)}" style="font-weight:700;">${esc(c.issue_key)}</a></td>
                <td><a href="/view/${esc(c.issue_key)}" data-nav="/view/${esc(c.issue_key)}" style="color:#222;">${esc(c.summary)}</a></td>
                <td style="width:140px;">${renderAvatarStackHtml(c, { maxVisible: 2, showName: true })}</td>
                <td style="width:94px;text-align:center;"><span class="pill pill-status" style="min-width:74px;--pill:${safeColor(c.status_color, '#E5484D')}">${esc(c.status_name || '未対応')}</span></td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>`
      : '<div class="text-sm text-muted" style="padding:12px 16px;">子課題はまだありません</div>';

    const imageAtts = data.attachments.filter(
      (a: ApiData) => (a.content_type || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|svg)$/i.test(a.filename || '')
    );
    const otherAtts = data.attachments.filter((a: ApiData) => !imageAtts.includes(a));
    const attachRows = data.attachments.length
      ? `${
          imageAtts.length
            ? `<div class="attachment-thumbs">${imageAtts
                .map(
                  (a: ApiData) => `
                <div class="attachment-thumb-card">
                  <img src="/api/attachments/${a.id}/download" alt="${esc(a.filename)}" data-lightbox-src="/api/attachments/${a.id}/download" data-lightbox-title="${esc(a.filename)}" loading="lazy" />
                  <div class="attachment-thumb-meta">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(a.filename)}">${esc(a.filename)}</span>
                    <button type="button" class="icon-btn" style="width:20px;height:20px;" data-needs="member" data-del-att="${a.id}" title="削除">${ICONS.close}</button>
                  </div>
                </div>
              `
                )
                .join('')}</div>`
            : ''
        }${
          otherAtts.length
            ? otherAtts
                .map(
                  (a: ApiData) => `
                <div class="flex justify-between items-center" style="padding:6px 10px;border:1px solid #e8e8e8;border-radius:4px;background:#fafafa;">
                  <div class="flex items-center gap-2">
                    <span class="icon-inline">${ICONS.paperclip}</span>
                    <a href="/api/attachments/${a.id}/download" target="_blank" rel="noopener" style="font-weight:600;">${esc(a.filename)}</a>
                    <span class="text-xs text-muted">(${Math.max(1, Math.round((a.size_bytes || 0) / 1024))} KB)</span>
                  </div>
                  <button type="button" class="btn btn-xs" data-needs="member" data-del-att="${a.id}">削除</button>
                </div>
              `
                )
                .join('')
            : ''
        }`
      : '<span class="text-xs text-muted">なし</span>';

    const relationsHtml = (data.relations || []).length
      ? `<div class="card mb-3">
          <div class="card-header"><span>関連課題 (${data.relations.length})</span></div>
          <div>
            ${data.relations
              .map(
                (r: ApiData) => `
              <div class="flex justify-between items-center" style="padding:8px 16px;border-bottom:1px solid #ececec;">
                <div class="flex items-center gap-2">
                  <span class="pill pill-type" style="--pill:${safeColor(r.issue_type_color, '#1C7ED6')}">${esc(r.issue_type_name || 'タスク')}</span>
                  <a href="/view/${esc(r.issue_key)}" data-nav="/view/${esc(r.issue_key)}" style="font-weight:700;">${esc(r.issue_key)}</a>
                  <a href="/view/${esc(r.issue_key)}" data-nav="/view/${esc(r.issue_key)}" style="color:#222;">${esc(r.summary)}</a>
                </div>
                <div class="flex items-center gap-2">
                  <span class="pill pill-status" style="min-width:74px;--pill:${safeColor(r.status_color, '#E5484D')}">${esc(r.status_name || '')}</span>
                  <button type="button" class="btn btn-xs" data-needs="member" data-del-rel="${r.relation_id}">解除</button>
                </div>
              </div>
            `
              )
              .join('')}
          </div>
        </div>`
      : '';

    const ghRows = data.githubEvents.length
      ? `<div class="card mb-3">
          <div class="card-header"><span>GitHub 連携コミット / プルリクエスト (${data.githubEvents.length})</span></div>
          <div>
            ${data.githubEvents
              .map((ev: ApiData) => {
                const prState = ev.state === 'merged' ? 'merged' : ev.state === 'closed' ? 'closed' : 'open';
                const safeUrl = safeHttpUrl(ev.url);
                return `
              <div class="flex justify-between items-center" style="padding:9px 16px;border-bottom:1px solid #ececec;">
                <div class="flex items-center gap-2">
                  <span class="pill ${ev.event_type === 'pull_request' ? 'pill-pr-' + prState : ''}" style="${ev.event_type === 'push' ? 'background:#6754b5;height:20px;padding:0 9px;' : ''}">
                    ${ev.event_type === 'pull_request' ? `PR #${esc(ev.ref_number || '')}` : `Commit ${esc(ev.sha || '')}`}
                  </span>
                  <strong>${esc(ev.title)}</strong>
                  <span class="text-xs text-muted">by ${esc(ev.author)}</span>
                </div>
                ${safeUrl ? `<a href="${esc(safeUrl)}" target="_blank" rel="noopener" class="btn-pill" style="height:26px;font-size:11px;">GitHubで開く ${ICONS.externalLink}</a>` : ''}
              </div>
            `;
              })
              .join('')}
          </div>
        </div>`
      : '';

    const commentsHtml = orderedComments.length
      ? orderedComments
          .map((c: ApiData) => {
            const isInternal = Boolean(c.is_internal);
            const isClient = Boolean(c.guest_author_name);
            const authorLabel = c.guest_author_name || c.user_name || 'GitHub連携';
            const authorColor = isClient ? '#0f766e' : c.user_color || '#4655C4';
            return `
          <div class="comment-item ${isInternal ? 'comment-item-internal' : ''}" data-comment-id="${c.id}">
            <div class="flex justify-between items-start gap-2">
              <div class="flex items-center gap-3">
                ${avatarHtml(authorLabel, authorColor, 'avatar-lg')}
                <div>
                  <div class="flex items-center gap-2" style="flex-wrap:wrap;">
                    <span style="font-weight:700;font-size:13px;color:#222;">${c.via_connector ? 'AI連携 · ' : ''}${esc(authorLabel)}</span>
                    ${isInternal ? `<span class="internal-note-badge">${ICONS.lock} 社内メモ (社内限定)</span>` : ''}
                    ${isClient ? '<span class="client-author-badge">外部クライアント</span>' : ''}
                  </div>
                  <div class="text-xs text-muted">${esc(formatDateTime(c.created_at))}</div>
                </div>
              </div>
              <div class="flex items-center gap-1" style="position:relative;">
                <button type="button" class="star-btn ${c.star_count > 0 ? 'starred' : ''}" data-star-type="comment" data-needs="member" data-star-id="${c.id}">
                  ${c.star_count > 0 ? ICONS.starFilled : ICONS.star} <span>${c.star_count || 0}</span>
                </button>
                <button type="button" class="btn-circle" style="width:26px;height:26px;" data-needs="member" data-cm-quote="${esc(c.content || '')}" title="このコメントを引用">${ICONS.quote}</button>
                ${
                  !isGuest &&
                  !isShareLink() &&
                  !isInternal &&
                  c.content &&
                  (c.created_by === state.user?.id || canManageProject(state.projectMeta?.project))
                    ? `<button type="button" class="btn-circle" style="width:26px;height:26px;" data-needs="member" data-cm-internal="${c.id}" title="社内メモに変更" aria-label="社内メモに変更">${ICONS.lock}</button>`
                    : ''
                }
                ${
                  c.created_by === state.user?.id || canManageProject(state.projectMeta?.project)
                    ? `<button type="button" class="btn-circle" style="width:26px;height:26px;color:#888;" data-needs="member" data-cm-del="${c.id}" title="コメントを削除">${ICONS.close}</button>`
                    : ''
                }
              </div>
            </div>
            ${
              c.change_log?.length
                ? `<div class="comment-changelog">${c.change_log
                    .map(
                      (ch: ApiData) =>
                        `<div><span class="comment-changelog-bullet"></span><strong>${esc(ch.label)}:</strong> ${esc(ch.old)} → <strong>${esc(ch.new)}</strong></div>`
                    )
                    .join('')}</div>`
                : ''
            }
            ${c.content ? `<div class="md-body">${renderMarkdown(c.content, { diagrams: true })}</div>` : ''}
            ${c.content?.trim() && !isShareLink() ? '<div class="comment-reactions"></div>' : ''}
          </div>
        `;
          })
          .join('')
      : '<div class="empty-state">コメントはまだありません</div>';

    // The select must offer the current holder and any holder a restored draft picked,
    // even when they are not project members; otherwise the value falls back to unset.
    const commentBallOptions = [...(meta?.members || [])];
    for (const holderId of [i.ball_holder_id, commentInitial.ball_holder_id]) {
      if (holderId != null && holderId !== '' && !commentBallOptions.some((m: ApiData) => Number(m.id) === Number(holderId))) {
        commentBallOptions.push({
          id: holderId,
          name: Number(holderId) === Number(i.ball_holder_id) ? i.ball_holder_name || 'メンバー外' : 'メンバー外',
        });
      }
    }

    container.innerHTML = `
      <div class="issue-detail-container">
        ${
          data.parent
            ? `<div class="text-sm mb-2">親課題: <a href="/view/${esc(data.parent.issue_key)}" data-nav="/view/${esc(data.parent.issue_key)}"><strong>${esc(data.parent.issue_key)}</strong> ${esc(data.parent.summary)}</a></div>`
            : ''
        }

        <!-- Row 1: Type pill + Key + Copy | Start/Due + Clickable Status Pill -->
        <div class="issue-top-meta">
          <div class="flex items-center gap-2">
            <span class="pill pill-type" style="--pill:${safeColor(i.issue_type_color, '#1C7ED6')}">${esc(i.issue_type_name || 'タスク')}</span>
            <strong style="font-size:14px;color:#333;">${esc(i.issue_key)}</strong>
            <button type="button" class="btn-circle" id="copy-issue-key" title="課題キーと件名をコピー">${ICONS.copy}</button>
          </div>
          <div class="flex items-center gap-3" style="position:relative;">
            <span class="text-xs text-muted">開始日 <strong style="color:#333;">${esc(formatDateWithTime(i.start_date, i.start_time) || '-')}</strong></span>
            <span class="text-xs ${overdue ? 'due-overdue' : 'text-muted'}">期限日 <strong>${esc(formatDateWithTime(i.due_date, i.due_time) || '-')}</strong>${overdue ? flameIconHtml() : ''}</span>
            <button type="button" class="pill pill-status-lg" id="inline-status-btn" style="border:none;cursor:${isShareLink() ? 'default' : 'pointer'};--pill:${safeColor(i.status_color, '#E5484D')}" ${isShareLink() ? 'disabled' : 'title="クリックして状態を変更"'}>
              ${esc(i.status_name || '未対応')}
            </button>
          </div>
        </div>

        <!-- Row 2: Issue Title + Action Pills -->
        <div class="issue-title-bar" id="issue-title-anchor">
          <h1 class="flex items-center gap-2">
            ${data.children.length > 0 ? `<span class="text-muted">${ICONS.subtask}</span>` : ''}
            <span>${esc(i.summary)}</span>
          </h1>
          <div class="flex items-center gap-2" style="position:relative;">
            <button type="button" class="btn-pill ai-pill" id="ai-summarize-issue-btn" data-needs="member">${ICONS.sparkle} AI要約</button>
            ${isShareLink() ? '' : `<button type="button" class="btn-pill" id="handoff-issue-btn">${ICONS.pin} 次回に引き継ぐ</button>`}
            ${
              !isGuest
                ? `<button type="button" class="btn-pill share-trigger-btn ${shareInfo?.active ? 'active' : ''}" id="share-issue-btn" data-needs="member">
                    ${ICONS.link} 外部共有${shareApprovalBadgeHtml(shareInfo)}
                  </button>`
                : ''
            }
            <button type="button" class="btn-pill ${i.is_watching ? 'active' : ''}" id="watch-issue-btn" data-needs="member">
              ${ICONS.eye} ${i.is_watching ? 'ウォッチ中' : 'ウォッチ'}
            </button>
            <button type="button" class="btn-pill ${i.is_muted ? 'notif-muted-pill' : ''}" id="mute-issue-btn" data-needs="member" title="通常の更新通知を停止します（@メンションのみ届きます）">
              ${i.is_muted ? ICONS.bellOff : ICONS.bell} ${i.is_muted ? 'ミュート解除' : '通知ミュート'}
            </button>
            <a href="/projects/${esc(i.project_key)}/edit/${esc(i.issue_key)}" data-nav="/projects/${esc(i.project_key)}/edit/${esc(i.issue_key)}" class="btn-pill" data-needs="member">${ICONS.edit} 編集</a>
            <button type="button" class="btn-circle" id="issue-more-btn" data-needs="member" title="その他の操作">${ICONS.dots}</button>
          </div>
        </div>

        <div id="ai-summary-host"></div>

        <!-- Explicit Ball Holder Bar -->
        <div class="ball-holder-bar ${i.ball_holder_id && Number(i.ball_holder_id) === Number(state.user?.id) ? 'is-mine' : ''}">
          <div class="ball-holder-bar-main">
            <span class="ball-holder-bar-label">${ICONS.send} 現在のボール持ち</span>
            ${renderBallPillHtml(i)}
          </div>
          <div class="ball-pass-wrap">
            <button type="button" class="ball-pass-btn" id="pass-ball-btn" data-needs="member">${ICONS.arrowRight} ボールを渡す</button>
          </div>
        </div>

        <!-- Main Issue Card -->
        <div class="issue-card-main mb-3">
          <div class="issue-reporter-row">
            <div class="flex items-center gap-3">
              ${avatarHtml(i.creator_name || 'User', i.creator_color || '#4655C4', 'avatar-lg')}
              <div>
                <div style="font-weight:700;font-size:14px;color:#222;">${esc(i.creator_name || '')}</div>
                <div class="text-xs text-muted">登録日 ${esc(formatDateTime(i.created_at))}</div>
              </div>
            </div>
            <div class="flex items-center gap-2">
              <button type="button" class="btn-pill" id="inline-edit-desc-btn" data-needs="member" style="height:28px;">
                ${ICONS.edit} ${descEditMode ? '編集中' : '詳細を編集'}${!descEditMode && restoredDescDraft ? ' (下書きあり)' : ''}
              </button>
              <button type="button" class="btn-pill" id="quote-desc-btn" data-needs="member" style="height:28px;">${ICONS.quote} 引用</button>
              <button type="button" class="star-btn ${i.star_count > 0 ? 'starred' : ''}" data-star-type="issue" data-needs="member" data-star-id="${i.id}" style="height:28px;">
                ${i.star_count > 0 ? ICONS.starFilled : ICONS.star} <span>${i.star_count || 0}</span>
              </button>
            </div>
          </div>

          ${
            descEditMode
              ? `<form id="inline-desc-form" class="inline-desc-editor">
                  ${restoredDescDraft ? draftBannerHtml({ savedAt: restoredDescDraft.savedAt, serverChanged: descServerChanged, discardBtnId: 'inline-desc-discard-btn' }) : ''}
                  <div class="md-editor-box" id="inline-desc-md-editor">
                    <textarea name="description" id="inline-desc-ta" style="min-height:190px;" placeholder="課題の詳細（Markdown記法 / 画像の貼り付け・ドラッグ＆ドロップ対応）">${esc(descInitial)}</textarea>
                    <div id="inline-desc-preview" class="md-body" style="display:none;padding:12px;min-height:190px;background:#fafafa;"></div>
                    ${renderMarkdownToolbarHtml('inline-desc')}
                  </div>
                  <div class="inline-desc-actions">
                    ${draftStatusHtml('inline-desc-draft-status')}
                    <div class="flex gap-2">
                      <button type="button" class="btn btn-sm" id="inline-desc-cancel">キャンセル</button>
                      <button type="submit" class="btn btn-primary btn-sm">保存</button>
                    </div>
                  </div>
                </form>`
              : `<div class="md-body" style="min-height:44px;">${renderMarkdown(i.description || '（詳細はまだ入力されていません）', { diagrams: true })}</div>`
          }

          <div class="issue-meta-table" id="issue-meta-body" style="${metaCollapsed ? 'display:none;' : ''}">
            ${(
              [
                [
                  '優先度',
                  `${priorityIconHtml(i.priority_id)} <span style="padding:1px 6px;background:var(--brand-tint);color:var(--link);border-radius:3px;font-size:11px;font-weight:600;">${priorityLabel(i.priority_id)}</span>`,
                ],
                ['担当者', renderPersonChipsHtml(resolveIssueAssignees(i), { variant: 'assignee', showPrimaryTag: true })],
                ['確認者', renderPersonChipsHtml(resolveIssueReviewers(i), { variant: 'reviewer' })],
                ['ボール持ち', renderBallPillHtml(i)],
                ['カテゴリー', categoryNamesHtml(i)],
                ['マイルストーン', esc(i.milestone_name || '')],
                ...(data.releases?.length
                  ? [
                      [
                        '収録リリース',
                        data.releases
                          .map((r: ApiData) => {
                            const href = esc(releasePath(i.project_key, r.id));
                            const title = (r.repo ? r.owner + '/' + r.repo + ' · ' : '') + formatDateTime(r.published_at);
                            return `<a href="${href}" data-nav="${href}" title="${esc(title)}" style="overflow-wrap:anywhere">${ICONS.package} ${esc(r.tag)}</a>`;
                          })
                          .join(' '),
                      ],
                    ]
                  : []),
                ['予定時間', i.estimated_hours != null ? `${esc(i.estimated_hours)} h` : ''],
                ['実績時間', i.actual_hours != null ? `${esc(i.actual_hours)} h` : ''],
                ['完了理由', i.resolution_id != null ? esc(state.resolutions.find((r) => r.id === i.resolution_id)?.name || '') : ''],
              ] as [string, string][]
            )
              .map(
                ([lbl, val]) =>
                  `<div class="issue-meta-row"><span class="issue-meta-label">${lbl}</span><span class="issue-meta-val">${val}</span></div>`
              )
              .join('')}
            ${customFieldDetailRowsHtml(meta?.customFields || [], i.custom_fields || {})}
            <div class="issue-meta-row">
              <span class="issue-meta-label">添付ファイル (${data.attachments.length})</span>
              <div class="issue-meta-val" style="flex-direction:column;align-items:stretch;">
                <div style="display:flex;flex-direction:column;gap:5px;">${attachRows}</div>
                <label data-needs="member" style="margin-top:6px;color:var(--link);font-size:12px;font-weight:600;cursor:pointer;display:inline-block;">
                  + ファイルを添付
                  <input type="file" id="detail-upload-input" style="display:none;" />
                </label>
              </div>
            </div>
          </div>

          <div style="text-align:center;margin-top:8px;">
            <button type="button" id="toggle-meta-btn" style="background:none;border:none;color:#666;cursor:pointer;font-size:14px;padding:4px 16px;" title="属性を開閉">
              ${metaCollapsed ? '⌄' : '⌃'}
            </button>
          </div>
        </div>

        <!-- Parent/Child Subtasks Pill & Expandable Panel -->
        <div id="issue-checklists-host"></div>

        <div class="mb-3">
          <div class="flex items-center gap-2 mb-2 issue-subtask-actions">
            <button type="button" class="issue-subtasks-toggle" id="toggle-subtasks-btn">
              ${ICONS.subtask}
              <span>親子課題</span>
              <span class="board-count-pill">${doneChildren}/${data.children.length}</span>
            </button>
            ${meta?.project.subtasking_enabled ? `<a href="/projects/${esc(i.project_key)}/add?parentId=${i.id}" data-nav="/projects/${esc(i.project_key)}/add?parentId=${i.id}" class="btn-pill" data-needs="member" style="height:30px;">+ 子課題を追加</a>` : ''}
            <span id="issue-checklist-add-host" data-needs="member"></span>
          </div>
          ${subtasksOpen ? `<div class="card">${childRows}</div>` : ''}
        </div>

        ${relationsHtml}
        ${ghRows}
        ${isShareLink() ? '' : '<div id="issue-memories-host"></div>'}

        <!-- Comments Section -->
        <div class="comments-section-head">
          <strong style="font-size:14px;">コメント <span class="text-muted">(${data.comments.length})</span></strong>
          <div class="flex items-center gap-2">
            <span class="text-xs text-muted">表示:</span>
            <button type="button" class="bl-chip ${commentFilter === 'all' ? 'active' : ''}" data-cm-f="all">すべて表示</button>
            <button type="button" class="bl-chip ${commentFilter === 'comments_only' ? 'active' : ''}" data-cm-f="comments_only">コメントのみ表示</button>
            <button type="button" class="btn-circle" id="cm-sort-toggle" title="並び順を切替 (${commentAsc ? '古い順' : '新しい順'})">⇅</button>
          </div>
        </div>

        <div class="card issue-comments">${commentsHtml}</div>
      </div>

      <!-- Sticky Bottom Comment Dock -->
      <div class="sticky-comment-dock" id="sticky-comment-dock" data-needs="member">
        <div class="comment-dock-collapsed" id="dock-collapsed" style="${dockExpanded ? 'display:none;' : ''}">
          <label class="btn-circle" title="ファイルを添付" style="cursor:pointer;">
            ${ICONS.paperclip}
            <input type="file" id="dock-upload-input" style="display:none;" />
          </label>
          <div class="comment-dock-input-trigger" id="dock-expand-input">コメント（@を入力してメンバーに通知）</div>
          ${restoredCommentDraft ? '<span class="draft-dock-badge">下書きあり</span>' : ''}
          <button type="button" class="btn" id="dock-expand-status" style="border:none;background:transparent;color:#444;">${ICONS.editBox} 状態の変更</button>
        </div>

        <form id="detail-comment-form" class="comment-dock-expanded ${commentIsInternal ? 'dock-internal-mode' : ''}" style="${dockExpanded ? '' : 'display:none;'}">
          ${restoredCommentDraft ? draftBannerHtml({ savedAt: restoredCommentDraft.savedAt, discardBtnId: 'cm-draft-discard-btn' }) : ''}
          ${
            !isGuest
              ? `<div class="comment-vis-bar">
                  <div class="comment-vis-toggle" role="group" aria-label="コメントの公開範囲">
                    <button type="button" class="comment-vis-btn ${!commentIsInternal ? 'active-public' : ''}" data-comment-vis="public">
                      ${ICONS.comment} 公開コメント
                    </button>
                    <button type="button" class="comment-vis-btn ${commentIsInternal ? 'active-internal' : ''}" data-comment-vis="internal">
                      ${ICONS.lock} 社内メモ (社内限定)
                    </button>
                  </div>
                </div>
                <div class="dock-internal-banner" id="dock-internal-banner" style="${commentIsInternal ? '' : 'display:none;'}">
                  ${ICONS.lock} 社内限定: ゲストユーザーや外部共有リンクには表示されず、外部Webhook・ゲスト宛メール通知も送信されません。
                </div>`
              : ''
          }
          <div class="comment-composer-grid">
            <div>
              <div class="md-editor-box" id="comment-md-editor">
                <textarea name="content" id="comment-ta" style="min-height:110px;" placeholder="${
                  commentIsInternal
                    ? '社内メモを入力...（ゲストユーザー・外部共有ページには表示されません）'
                    : `コメントを入力...（@でメンション候補、画像の貼付/D&D対応、${esc(i.project_key)}-1 で課題リンク）`
                }">${esc(commentInitial.content)}</textarea>
                <div id="comment-preview" class="md-body" style="display:none;padding:12px;min-height:110px;background:#fafafa;"></div>
                ${renderMarkdownToolbarHtml('cm')}
              </div>
              <div class="mt-2">
                <div class="text-xs text-muted" style="font-weight:600;margin-bottom:4px;display:flex;align-items:center;gap:4px;">${ICONS.bell} お知らせするユーザー</div>
                <div id="cm-notify-host">${renderNotifyChipsHtml(meta?.members || [], new Set<number>(commentInitial.notify_user_ids), 'cm-notify')}</div>
              </div>
            </div>
            <div style="display:flex;flex-direction:column;gap:8px;">
              <div class="flex gap-2">
                <div style="flex:1;">
                  <label class="form-label" style="margin-bottom:2px;">状態</label>
                  <select class="form-control" name="status_id" style="height:30px;font-size:12px;">
                    <option value="">未設定</option>
                    ${optionsHtml(meta?.statuses || [], commentInitial.status_id)}
                  </select>
                </div>
                <div style="flex:1;">
                  <label class="form-label" style="margin-bottom:2px;">ボール持ち</label>
                  <select class="form-control" name="ball_holder_id" style="height:30px;font-size:12px;">
                    <option value="">未設定</option>
                    ${optionsHtml(commentBallOptions, commentInitial.ball_holder_id)}
                  </select>
                </div>
              </div>
              <div>
                <label class="form-label" style="margin-bottom:2px;">担当者</label>
                <div id="dock-assignees-host"></div>
              </div>
              <div>
                <label class="form-label" style="margin-bottom:2px;">確認者</label>
                <div id="dock-reviewers-host"></div>
              </div>
              <div class="flex gap-2">
                <div style="flex:1;">
                  <label class="form-label" style="margin-bottom:2px;">完了理由</label>
                  <select class="form-control" name="resolution_id" style="height:30px;font-size:12px;">
                    <option value="">未設定</option>
                    ${optionsHtml(state.resolutions, commentInitial.resolution_id)}
                  </select>
                </div>
                <div style="flex:1;">
                  <label class="form-label" style="margin-bottom:2px;">マイルストーン</label>
                  <select class="form-control" name="milestone_id" style="height:30px;font-size:12px;">
                    <option value="">未設定</option>
                    ${optionsHtml(meta?.milestones || [], commentInitial.milestone_id)}
                  </select>
                </div>
              </div>
              <div class="flex gap-2">
                <div style="flex:1;">
                  <label class="form-label" style="margin-bottom:2px;">期限日</label>
                  <input class="form-control" type="date" name="due_date" value="${esc(commentInitial.due_date)}" style="height:30px;font-size:12px;" />
                </div>
                <div style="width:92px;">
                  <label class="form-label" style="margin-bottom:2px;">実績(h)</label>
                  <input class="form-control" type="number" step="0.5" name="actual_hours" value="${esc(commentInitial.actual_hours)}" style="height:30px;font-size:12px;" />
                </div>
              </div>
              <div class="flex justify-between items-center mt-2">
                <button type="button" class="btn btn-sm" id="dock-collapse-btn">閉じる</button>
                <div class="flex items-center gap-2">
                  ${draftStatusHtml('cm-draft-status')}
                  <button type="submit" class="btn btn-primary btn-sm ${commentIsInternal ? 'btn-internal-submit' : ''}" id="comment-submit-btn" style="min-width:96px;">${commentIsInternal ? '社内メモを登録' : '登録'}</button>
                </div>
              </div>
            </div>
          </div>
        </form>
      </div>
    `;

    // Scroll-aware Sticky Issue Subheader
    const subLeft = document.getElementById('subheader-left');
    const subRight = document.getElementById('subheader-right');
    const origLeftHtml = subLeft?.innerHTML || '';
    const origRightHtml = subRight?.innerHTML || '';
    let isCompact = false;
    scrollHandler = () => {
      if (!document.getElementById('issue-title-anchor')) {
        cleanupScroll();
        return;
      }
      const passed = window.scrollY > 140;
      if (passed !== isCompact && subLeft && subRight) {
        isCompact = passed;
        if (passed) {
          subLeft.innerHTML = `<strong style="font-size:13px;color:#333;">${esc(i.issue_key)}</strong> <span style="font-weight:700;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(i.summary)}</span>`;
          subRight.innerHTML = `
            ${i.due_date ? `<span class="text-xs ${overdue ? 'due-overdue' : 'text-muted'}">期限日 ${esc(formatDateWithTime(i.due_date, i.due_time))}${overdue ? flameIconHtml() : ''}</span>` : ''}
            <span class="pill pill-status" style="--pill:${safeColor(i.status_color, '#E5484D')}">${esc(i.status_name || '')}</span>
            <a href="/projects/${esc(i.project_key)}/edit/${esc(i.issue_key)}" data-nav="/projects/${esc(i.project_key)}/edit/${esc(i.issue_key)}" class="btn-circle" data-needs="member" title="編集">${ICONS.edit}</a>
          `;
        } else {
          subLeft.innerHTML = origLeftHtml;
          subRight.innerHTML = origRightHtml;
        }
      }
    };
    window.addEventListener('scroll', scrollHandler, { passive: true });
    window.addEventListener('tasklog:navigate', cleanupScroll, { once: true });
    window.addEventListener('popstate', cleanupScroll, { once: true });

    // Bind Markdown toolbar + @mention autocomplete + image paste/D&D + notify chips inside dock
    const cmForm = container.querySelector<HTMLFormElement>('#detail-comment-form')!;
    const cmNotifyIds = new Set<number>(commentInitial.notify_user_ids);
    const cmNotifyHost = container.querySelector<HTMLElement>('#cm-notify-host')!;
    const cmTa = container.querySelector<HTMLTextAreaElement>('#comment-ta')!;
    const cmPrev = container.querySelector<HTMLElement>('#comment-preview');
    const cmStatusEl = container.querySelector<HTMLElement>('#cm-draft-status');
    // Sending an untouched holder would undo a handoff made since this screen loaded,
    // so only a deliberate pick (here or restored from a draft) counts as explicit.
    const ballHolderSelect = cmForm.querySelector<HTMLSelectElement>('select[name="ball_holder_id"]');
    const initialBallHolderId = ballHolderSelect?.value ?? '';
    let ballHolderExplicit = commentInitial.ball_holder_explicit;
    const isBallHolderExplicit = (value: string) => ballHolderExplicit || value !== initialBallHolderId;
    bindMarkdownToolbar(container.querySelector<HTMLElement>('#comment-md-editor')!, cmTa, cmPrev, 'cm', meta?.members || [], {
      projectKey: i.project_key,
      issueId: i.id,
    });
    bindNotifyChips(cmNotifyHost, cmNotifyIds);
    bindBallPassButton(container.querySelector<HTMLElement>('#pass-ball-btn')!, i, meta?.members || [], () => reloadPreservingDrafts());

    const dockAssigneePicker = mountPeoplePicker(container.querySelector<HTMLElement>('#dock-assignees-host')!, {
      members: meta?.members || [],
      selectedIds: resolveIssueAssignees(i).map((p) => p.id),
      variant: 'assignee',
      compact: true,
    });
    const dockReviewerPicker = mountPeoplePicker(container.querySelector<HTMLElement>('#dock-reviewers-host')!, {
      members: meta?.members || [],
      selectedIds: resolveIssueReviewers(i).map((p) => p.id),
      variant: 'reviewer',
      compact: true,
    });

    const readCommentDraft = (): CommentDraftData => {
      const raw = Object.fromEntries(new FormData(cmForm).entries());
      return {
        content: asText(raw.content),
        status_id: asText(raw.status_id),
        ball_holder_id: asText(raw.ball_holder_id),
        ball_holder_explicit: isBallHolderExplicit(asText(raw.ball_holder_id)),
        resolution_id: asText(raw.resolution_id),
        milestone_id: asText(raw.milestone_id),
        due_date: asText(raw.due_date),
        actual_hours: asText(raw.actual_hours),
        notify_user_ids: [...cmNotifyIds],
      };
    };

    commentDraftSession = createDraftSession<CommentDraftData>({
      userId,
      scope: commentScope,
      getData: readCommentDraft,
      isDirty: (draft) => isCommentDraftDirty(draft, commentBase),
      onSaved: () => setDraftStatus(cmStatusEl, 'saved'),
      onCleared: () => setDraftStatus(cmStatusEl, 'idle'),
    });
    if (restoredCommentDraft) setDraftStatus(cmStatusEl, 'saved');

    cmForm.addEventListener('input', () => commentDraftSession?.schedule());
    cmForm.addEventListener('change', () => commentDraftSession?.schedule());
    ballHolderSelect?.addEventListener('change', () => {
      // Changing back to the first-shown value cancels the operation, unless that
      // value was itself a deliberate pick restored from a draft.
      ballHolderExplicit = commentInitial.ball_holder_explicit || ballHolderSelect.value !== initialBallHolderId;
    });
    cmNotifyHost.addEventListener('click', () => commentDraftSession?.schedule());

    const cmDiscardBtn = container.querySelector<HTMLElement>('#cm-draft-discard-btn');
    if (cmDiscardBtn) {
      cmDiscardBtn.onclick = async () => {
        await commentDraftSession?.clear();
        commentDraftSession?.dispose();
        commentDraftSession = null;
        dockExpanded = false;
        toast('コメントの下書きを破棄しました');
        await load();
      };
    }

    // Inline description editor
    container.querySelector<HTMLElement>('#inline-edit-desc-btn')!.onclick = async () => {
      descEditMode = !descEditMode;
      await reloadPreservingDrafts();
    };

    const inlineDescForm = container.querySelector<HTMLFormElement>('#inline-desc-form');
    if (inlineDescForm) {
      const descTa = container.querySelector<HTMLTextAreaElement>('#inline-desc-ta')!;
      const descPrev = container.querySelector<HTMLElement>('#inline-desc-preview');
      const descStatusEl = container.querySelector<HTMLElement>('#inline-desc-draft-status');
      bindMarkdownToolbar(
        container.querySelector<HTMLElement>('#inline-desc-md-editor')!,
        descTa,
        descPrev,
        'inline-desc',
        meta?.members || [],
        {
          projectKey: i.project_key,
          issueId: i.id,
        }
      );

      descDraftSession = createDraftSession<InlineIssueDraftData>({
        userId,
        scope: issueEditScope,
        getData: () => ({ ...existingIssueEditPayload, description: descTa.value }),
        isDirty: (draft) => String(draft.description ?? '') !== descBase,
        getMeta: () => (descLockUpdatedAt ? { baseUpdatedAt: descLockUpdatedAt } : {}),
        onSaved: () => setDraftStatus(descStatusEl, 'saved'),
        onCleared: () => setDraftStatus(descStatusEl, 'idle'),
      });
      if (restoredDescDraft) setDraftStatus(descStatusEl, 'saved');

      descTa.addEventListener('input', () => descDraftSession?.schedule());

      const descDiscardBtn = container.querySelector<HTMLElement>('#inline-desc-discard-btn');
      if (descDiscardBtn) {
        descDiscardBtn.onclick = async () => {
          descDraftSession?.dispose();
          descDraftSession = null;
          await draftStore.clear(userId, issueEditScope);
          toast('下書きを破棄して最新の内容に戻しました');
          await load();
        };
      }

      container.querySelector<HTMLElement>('#inline-desc-cancel')!.onclick = async () => {
        descDraftSession?.dispose();
        descDraftSession = null;
        descEditMode = false;
        await load();
      };

      const saveInlineDescription = async (nextDescription: string, expectedUpdatedAt: string | undefined): Promise<void> => {
        const body: Record<string, unknown> = { description: nextDescription };
        if (expectedUpdatedAt) body.expected_updated_at = expectedUpdatedAt;
        try {
          await api(`/api/issues/${encodeURIComponent(i.issue_key)}`, { method: 'PATCH', body });
          descDraftSession?.dispose();
          descDraftSession = null;
          await draftStore.clear(userId, issueEditScope);
          descEditMode = false;
          toast('詳細を保存しました');
          await load();
        } catch (err) {
          if (isConflictError(err)) {
            openConflictModal({
              entityLabel: `課題 ${i.issue_key}`,
              titleLabel: '件名',
              localTitle: String(i.summary || ''),
              serverTitle: String(err.current.summary || ''),
              bodyLabel: '詳細',
              localBody: nextDescription,
              serverBody: String(err.current.description || ''),
              serverUpdatedAt: err.current.updated_at,
              serverUpdatedBy: err.current.updated_by_name,
              onReloadLatest: async () => {
                descDraftSession?.dispose();
                descDraftSession = null;
                await draftStore.clear(userId, issueEditScope);
                descEditMode = false;
                toast('最新の内容を読み込みました');
                await load();
              },
              onOverwrite: async () => {
                await saveInlineDescription(nextDescription, err.current.updated_at);
              },
            });
            return;
          }
          toast((err as Error).message, 'error');
        }
      };

      inlineDescForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        await saveInlineDescription(descTa.value, descLockUpdatedAt);
      };
    }

    const expandDock = (prefillText: string | null = null) => {
      dockExpanded = true;
      container.querySelector<HTMLElement>('#dock-collapsed')!.style.display = 'none';
      cmForm.style.display = 'block';
      if (prefillText !== null) {
        cmTa.value = (cmTa.value ? cmTa.value + '\n' : '') + prefillText;
        commentDraftSession?.schedule();
      }
      cmTa.focus();
    };
    container.querySelector<HTMLElement>('#dock-expand-input')!.onclick = () => expandDock();
    container.querySelector<HTMLElement>('#dock-expand-status')!.onclick = () => expandDock();
    container.querySelector<HTMLElement>('#dock-collapse-btn')!.onclick = () => {
      void commentDraftSession?.flush(false);
      dockExpanded = false;
      container.querySelector<HTMLElement>('#dock-collapsed')!.style.display = 'flex';
      cmForm.style.display = 'none';
    };

    // Quote buttons
    container.querySelector<HTMLElement>('#quote-desc-btn')!.onclick = () => {
      const quoted =
        (i.description || '')
          .split('\n')
          .map((l: string) => `> ${l}`)
          .join('\n') + '\n\n';
      expandDock(quoted);
    };
    container.querySelectorAll<HTMLElement>('[data-cm-quote]').forEach((b) => {
      b.onclick = () => {
        const quoted =
          (b.dataset.cmQuote || '')
            .split('\n')
            .map((l) => `> ${l}`)
            .join('\n') + '\n\n';
        expandDock(quoted);
      };
    });

    // Inline status quick change dropdown
    container.querySelector<HTMLElement>('#inline-status-btn')!.onclick = (e: MouseEvent) => {
      const menu = toggleAnchoredMenu(
        e,
        `<div class="dropdown-header"><span>状態を変更</span></div>
        ${(meta?.statuses || [])
          .map(
            (s: ApiData) => `<div class="dropdown-item" data-set-st="${s.id}">
              <span class="status-dot" style="background:${safeColor(s.color, '#3E63DD')}"></span>
              <span>${esc(s.name)}</span>
            </div>`
          )
          .join('')}`,
        '165px'
      );
      if (!menu) return;
      const saveInlineStatus = async (statusId: number, expectedUpdatedAt: string | undefined): Promise<void> => {
        const body: Record<string, unknown> = { status_id: statusId };
        if (expectedUpdatedAt) body.expected_updated_at = expectedUpdatedAt;
        try {
          await api(`/api/issues/${encodeURIComponent(i.issue_key)}`, { method: 'PATCH', body });
          toast('状態を更新しました');
          await reloadPreservingDrafts();
        } catch (err) {
          if (isConflictError(err)) {
            const nextStatusName = (meta?.statuses || []).find((s: ApiData) => s.id === statusId)?.name || String(statusId);
            const serverStatusName =
              err.current.status_name ||
              (meta?.statuses || []).find((s: ApiData) => s.id === err.current.status_id)?.name ||
              String(err.current.status_id ?? '');
            openConflictModal({
              entityLabel: `課題 ${i.issue_key}`,
              titleLabel: '件名',
              localTitle: String(i.summary || ''),
              serverTitle: String(err.current.summary || ''),
              extraFields: [{ label: '状態', localValue: nextStatusName, serverValue: serverStatusName }],
              serverUpdatedAt: err.current.updated_at,
              serverUpdatedBy: err.current.updated_by_name,
              onReloadLatest: async () => {
                toast('最新の内容を読み込みました');
                await reloadPreservingDrafts();
              },
              onOverwrite: async () => {
                await saveInlineStatus(statusId, err.current.updated_at);
              },
            });
            return;
          }
          toast((err as Error).message, 'error');
        }
      };

      menu.querySelectorAll<HTMLElement>('[data-set-st]').forEach((el) => {
        el.onclick = async () => {
          menu.remove();
          await saveInlineStatus(Number(el.dataset.setSt), i.updated_at);
        };
      });
    };

    // More menu (Delete, Add Relation, Print)
    container.querySelector<HTMLElement>('#issue-more-btn')!.onclick = (e: MouseEvent) => {
      const menu = toggleAnchoredMenu(
        e,
        `<div class="dropdown-item" id="im-add-rel"><span class="dd-icon">${ICONS.link}</span>関連課題を追加</div>
        ${state.projectMeta?.project.subtasking_enabled ? `<a href="/projects/${esc(i.project_key)}/add?parentId=${i.id}" data-nav="/projects/${esc(i.project_key)}/add?parentId=${i.id}" class="dropdown-item"><span class="dd-icon">${ICONS.plusCircle}</span>子課題を追加</a>` : ''}
        <div class="dropdown-item" id="im-print"><span class="dd-icon">${ICONS.printer}</span>印刷</div>
        <div class="dropdown-divider"></div>
        <div class="dropdown-item" id="im-delete" style="color:#d9383a;"><span class="dd-icon">${ICONS.trash}</span>この課題を削除</div>`,
        '195px'
      );
      if (!menu) return;
      menu.querySelector<HTMLElement>('#im-add-rel')!.onclick = async () => {
        menu.remove();
        const key = prompt(`関連付ける課題キー（例: ${i.project_key}-1）`);
        if (!key) return;
        try {
          await api(`/api/issues/${encodeURIComponent(i.issue_key)}/relations`, {
            method: 'POST',
            body: { related_issue_key: key.trim() },
          });
        } catch (err) {
          toast((err as Error).message, 'error');
          return;
        }
        toast('関連課題を追加しました');
        await refreshView(load);
      };
      menu.querySelector<HTMLElement>('#im-print')!.onclick = () => {
        menu.remove();
        window.print();
      };
      menu.querySelector<HTMLElement>('#im-delete')!.onclick = async () => {
        menu.remove();
        if (!confirm(`課題 ${i.issue_key} を削除しますか？`)) return;
        await api(`/api/issues/${encodeURIComponent(i.issue_key)}`, { method: 'DELETE' });
        toast(`${i.issue_key} を削除しました`);
        navigate(`/projects/${i.project_key}/issues`);
      };
    };

    // Other bindings
    container.querySelector<HTMLElement>('#copy-issue-key')!.onclick = () => {
      void copyText(`${i.issue_key} ${i.summary}`, '課題キーと件名をコピーしました');
    };
    container.querySelector<HTMLElement>('#toggle-meta-btn')!.onclick = () => {
      metaCollapsed = !metaCollapsed;
      void reloadPreservingDrafts();
    };
    container.querySelector<HTMLElement>('#toggle-subtasks-btn')!.onclick = () => {
      subtasksOpen = !subtasksOpen;
      void reloadPreservingDrafts();
    };

    container.querySelectorAll<HTMLElement>('[data-cm-f]').forEach((b) => {
      b.onclick = () => {
        commentFilter = b.dataset.cmF!;
        void reloadPreservingDrafts();
      };
    });
    container.querySelector<HTMLElement>('#cm-sort-toggle')!.onclick = () => {
      commentAsc = !commentAsc;
      void reloadPreservingDrafts();
    };

    container.querySelectorAll<HTMLButtonElement>('[data-cm-internal]').forEach((button) => {
      button.onclick = async () => {
        if (
          !confirm(
            'このコメントを社内メモに変更しますか？\nゲストと外部共有ページからは見えなくなります。公開には戻せません。送信済みのメールや外部通知は取り消せません。'
          )
        )
          return;
        button.disabled = true;
        try {
          await api(`/api/issues/${encodeURIComponent(i.issue_key)}/comments/${button.dataset.cmInternal}`, {
            method: 'PATCH',
            body: { is_internal: true },
          });
          toast('社内メモに変更しました');
          await reloadPreservingDrafts();
        } catch (err) {
          toast((err as Error).message, 'error');
        } finally {
          button.disabled = false;
        }
      };
    });
    container.querySelectorAll<HTMLElement>('[data-cm-del]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('このコメントを削除しますか？')) return;
        await api(`/api/issues/${encodeURIComponent(i.issue_key)}/comments/${b.dataset.cmDel}`, { method: 'DELETE' });
        toast('コメントを削除しました');
        await load();
      };
    });
    container.querySelectorAll<HTMLElement>('[data-del-rel]').forEach((b) => {
      b.onclick = async () => {
        await api(`/api/issues/${encodeURIComponent(i.issue_key)}/relations/${b.dataset.delRel}`, { method: 'DELETE' });
        toast('関連付けを解除しました');
        await load();
      };
    });
    checklistSection = mountIssueChecklists(
      container.querySelector<HTMLElement>('#issue-checklists-host')!,
      container.querySelector<HTMLElement>('#issue-checklist-add-host')!,
      i.issue_key,
      data.checklists || [],
      meta?.members || [],
      checklistSection,
      clVersion
    );

    container.querySelector<HTMLElement>('#ai-summarize-issue-btn')!.onclick = async () => {
      const host = container.querySelector<HTMLElement>('#ai-summary-host')!;
      host.innerHTML = `<div class="ai-review-card mb-3 flex items-center gap-2">${ICONS.sparkle} AIが課題とコメントを要約しています...</div>`;
      try {
        const res = await api('/api/ai/summarize-issue', { method: 'POST', body: { issueKey: i.issue_key } });
        host.innerHTML = `<div class="ai-review-card mb-3"><div class="flex justify-between items-center mb-2"><strong style="color:var(--ai-purple);display:inline-flex;align-items:center;gap:5px;">${ICONS.sparkle} AI要約</strong><button type="button" class="btn btn-xs" id="close-ai-sum">閉じる</button></div><div class="md-body">${renderMarkdown(res.summary, { allowExternalImages: false })}</div></div>`;
        host.querySelector<HTMLElement>('#close-ai-sum')!.onclick = () => {
          host.innerHTML = '';
        };
      } catch (err) {
        host.innerHTML = '';
        toast((err as Error).message, 'error');
      }
    };

    const applyCommentVisibilityUi = () => {
      const formEl = container.querySelector<HTMLFormElement>('#detail-comment-form')!;
      const bannerEl = container.querySelector<HTMLElement>('#dock-internal-banner');
      const submitBtn = container.querySelector<HTMLButtonElement>('#comment-submit-btn')!;
      formEl.classList.toggle('dock-internal-mode', commentIsInternal);
      if (bannerEl) bannerEl.style.display = commentIsInternal ? '' : 'none';
      cmTa.placeholder = commentIsInternal
        ? '社内メモを入力...（ゲストユーザー・外部共有ページには表示されません）'
        : `コメントを入力...（@でメンション候補、画像の貼付/D&D対応、${i.project_key}-1 で課題リンク）`;
      submitBtn.textContent = commentIsInternal ? '社内メモを登録' : '登録';
      submitBtn.classList.toggle('btn-internal-submit', commentIsInternal);
      container.querySelectorAll<HTMLButtonElement>('[data-comment-vis]').forEach((btn) => {
        const isIntBtn = btn.dataset.commentVis === 'internal';
        btn.classList.toggle('active-internal', isIntBtn && commentIsInternal);
        btn.classList.toggle('active-public', !isIntBtn && !commentIsInternal);
      });
    };

    container.querySelectorAll<HTMLButtonElement>('[data-comment-vis]').forEach((btn) => {
      btn.onclick = () => {
        commentIsInternal = btn.dataset.commentVis === 'internal';
        applyCommentVisibilityUi();
      };
    });

    const openShareModal = () => {
      const renderModalContent = (dlg: HTMLDialogElement, close: () => void) => {
        const bodyEl = dlg.querySelector<HTMLElement>('.modal-body')!;
        const fullUrl = lastIssuedSharePath ? `${location.origin}/${lastIssuedSharePath}` : '';

        if (!shareInfo) {
          bodyEl.innerHTML = `
            <div class="share-modal-body">
              <p class="text-sm" style="margin:0;color:#334155;">
                ログイン不要でクライアントにこの課題を共有できます。社内メモ、メールアドレス、他課題や非公開プロジェクト情報は表示されません。
              </p>
              <div class="share-toggle-list">
                <label class="share-toggle-item">
                  <input type="checkbox" id="share-opt-comments" checked />
                  <span>クライアントからのコメント投稿を許可</span>
                </label>
                <label class="share-toggle-item">
                  <input type="checkbox" id="share-opt-approval" checked />
                  <span>承認 / 修正依頼ボタンを表示</span>
                </label>
              </div>
              <div class="share-modal-actions">
                <button type="button" class="btn btn-sm" id="share-modal-cancel">閉じる</button>
                <button type="button" class="btn btn-primary btn-sm" id="share-create-btn">${ICONS.link} 共有リンクを発行</button>
              </div>
            </div>
          `;
          bodyEl.querySelector<HTMLElement>('#share-modal-cancel')!.onclick = close;
          bodyEl.querySelector<HTMLButtonElement>('#share-create-btn')!.onclick = async () => {
            const allowComments = bodyEl.querySelector<HTMLInputElement>('#share-opt-comments')!.checked;
            const allowApproval = bodyEl.querySelector<HTMLInputElement>('#share-opt-approval')!.checked;
            try {
              const created = await api(`/api/issues/${encodeURIComponent(i.issue_key)}/share`, {
                method: 'POST',
                body: { enabled: true, allow_comments: allowComments, allow_approval: allowApproval },
              });
              shareInfo = created.share;
              lastIssuedSharePath = created.share_path || null;
              toast('外部共有リンクを発行しました');
              renderModalContent(dlg, close);
              await load();
            } catch (err) {
              toast((err as ApiError).message, 'error');
            }
          };
          return;
        }

        bodyEl.innerHTML = `
          <div class="share-modal-body">
            ${shareStatusBoxHtml(shareInfo)}
            <div class="share-url-box">
              <strong style="font-size:12px;color:#334155;">共有URL</strong>
              ${
                fullUrl
                  ? `<div class="share-url-row">
                      <input class="form-control" id="share-url-input" readonly value="${esc(fullUrl)}" />
                      <button type="button" class="btn btn-sm" id="share-copy-url-btn">${ICONS.copy} コピー</button>
                      <a class="btn btn-sm" href="${esc(fullUrl)}" target="_blank" rel="noopener">${ICONS.externalLink} 開く</a>
                    </div>
                    <div class="text-xs text-muted">セキュリティのため、このURLは発行直後のみ表示されます。控えていない場合は再発行してください。</div>`
                  : `<div class="text-xs text-muted">
                      発行済みURLはセキュリティのため再表示されません（トークン: <code>${esc(shareInfo.token_masked || '********')}</code>）。URLを確認したい場合は「URLを再発行」してください。
                    </div>`
              }
            </div>
            <div class="share-toggle-list">
              <label class="share-toggle-item">
                <input type="checkbox" id="share-opt-enabled" ${shareInfo.enabled ? 'checked' : ''} />
                <span>共有リンクを有効にする</span>
              </label>
              <label class="share-toggle-item">
                <input type="checkbox" id="share-opt-comments" ${shareInfo.allow_comments ? 'checked' : ''} />
                <span>クライアントからのコメント投稿を許可</span>
              </label>
              <label class="share-toggle-item">
                <input type="checkbox" id="share-opt-approval" ${shareInfo.allow_approval ? 'checked' : ''} />
                <span>承認 / 修正依頼ボタンを表示</span>
              </label>
            </div>
            <div class="share-modal-actions">
              <div class="flex items-center gap-2">
                <button type="button" class="btn btn-sm share-btn-danger" id="share-revoke-btn">${ICONS.trash} 共有を解除</button>
                <button type="button" class="btn btn-sm" id="share-regen-btn">URLを再発行</button>
              </div>
              <button type="button" class="btn btn-primary btn-sm" id="share-save-btn">設定を保存</button>
            </div>
          </div>
        `;

        const copyUrlBtn = bodyEl.querySelector<HTMLButtonElement>('#share-copy-url-btn');
        if (copyUrlBtn && fullUrl) {
          copyUrlBtn.onclick = () => void copyText(fullUrl, '共有URLをコピーしました');
        }

        const readFlags = () => ({
          enabled: bodyEl.querySelector<HTMLInputElement>('#share-opt-enabled')!.checked,
          allow_comments: bodyEl.querySelector<HTMLInputElement>('#share-opt-comments')!.checked,
          allow_approval: bodyEl.querySelector<HTMLInputElement>('#share-opt-approval')!.checked,
        });

        bodyEl.querySelector<HTMLButtonElement>('#share-save-btn')!.onclick = async () => {
          try {
            const updated = await api(`/api/issues/${encodeURIComponent(i.issue_key)}/share`, {
              method: 'POST',
              body: readFlags(),
            });
            shareInfo = updated.share;
            toast('外部共有設定を保存しました');
            renderModalContent(dlg, close);
            await load();
          } catch (err) {
            toast((err as ApiError).message, 'error');
          }
        };

        bodyEl.querySelector<HTMLButtonElement>('#share-regen-btn')!.onclick = async () => {
          if (!confirm('共有URLを再発行すると、これまでのURLは無効になります。続行しますか？')) return;
          try {
            const regenerated = await api(`/api/issues/${encodeURIComponent(i.issue_key)}/share`, {
              method: 'POST',
              body: { ...readFlags(), regenerate: true },
            });
            shareInfo = regenerated.share;
            lastIssuedSharePath = regenerated.share_path || null;
            toast('共有URLを再発行しました');
            renderModalContent(dlg, close);
            await load();
          } catch (err) {
            toast((err as ApiError).message, 'error');
          }
        };

        bodyEl.querySelector<HTMLButtonElement>('#share-revoke-btn')!.onclick = async () => {
          if (!confirm('外部共有リンクを削除しますか？クライアントは閲覧できなくなります。')) return;
          try {
            await api(`/api/issues/${encodeURIComponent(i.issue_key)}/share`, { method: 'DELETE' });
            shareInfo = null;
            lastIssuedSharePath = null;
            toast('外部共有リンクを削除しました');
            close();
            await load();
          } catch (err) {
            toast((err as ApiError).message, 'error');
          }
        };
      };

      openModal(`外部共有: ${i.issue_key}`, '', (dlg, close) => {
        renderModalContent(dlg, close);
      });
    };

    const shareBtn = container.querySelector<HTMLButtonElement>('#share-issue-btn');
    if (shareBtn) {
      shareBtn.onclick = openShareModal;
    }

    const memoriesHost = container.querySelector<HTMLElement>('#issue-memories-host');
    if (memoriesHost) {
      const memories = mountMemories(memoriesHost, '共有メモリ', { source_issue_id: String(i.id) });
      const source = { projectKey: i.project_key, guest: isGuest, issue: { key: i.issue_key, summary: i.summary } };
      container.querySelector<HTMLButtonElement>('#handoff-issue-btn')!.onclick = () =>
        openHandoff(source, () => void memories.then((reload) => reload()));
    }

    container.querySelector<HTMLElement>('#watch-issue-btn')!.onclick = async () => {
      await api(`/api/issues/${encodeURIComponent(i.issue_key)}/watch`, { method: 'POST' });
      await load();
    };

    container.querySelector<HTMLElement>('#mute-issue-btn')!.onclick = async () => {
      try {
        await api(`/api/issues/${encodeURIComponent(i.issue_key)}/mute`, { method: i.is_muted ? 'DELETE' : 'POST' });
      } catch (err) {
        toast((err as Error).message, 'error');
        return;
      }
      toast(i.is_muted ? 'この課題の通知ミュートを解除しました' : 'この課題の通知をミュートしました（@メンションのみ届きます）');
      await refreshView(load);
    };

    const handleUpload = async (e: Event) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const fd = new FormData();
      fd.append('file', file);
      fd.append('issue_id', String(i.id));
      try {
        await api(`/api/projects/${encodeURIComponent(i.project_key)}/files/upload`, { method: 'POST', body: fd });
      } catch (err) {
        toast((err as Error).message, 'error');
        return;
      }
      toast('ファイルを添付しました');
      await refreshView(load);
    };
    container.querySelector<HTMLElement>('#detail-upload-input')!.onchange = handleUpload;
    container.querySelector<HTMLElement>('#dock-upload-input')!.onchange = handleUpload;

    container.querySelectorAll<HTMLElement>('[data-del-att]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('添付ファイルを削除しますか？')) return;
        await api(`/api/attachments/${btn.dataset.delAtt}`, { method: 'DELETE' });
        toast('添付ファイルを削除しました');
        await load();
      };
    });

    cmForm.onsubmit = async (e: SubmitEvent) => {
      e.preventDefault();
      const payload: Record<string, unknown> = Object.fromEntries(new FormData(e.target as HTMLFormElement).entries());
      payload.assignee_ids = dockAssigneePicker.getSelected();
      payload.reviewer_ids = dockReviewerPicker.getSelected();
      // Omit an untouched holder so the latest holder is kept; send a deliberate
      // pick, including clearing it to null.
      if (!isBallHolderExplicit(asText(payload.ball_holder_id))) delete payload.ball_holder_id;
      else payload.ball_holder_id = payload.ball_holder_id ? Number(payload.ball_holder_id) : null;
      payload.notify_user_ids = [...cmNotifyIds];
      payload.is_internal = !isGuest && commentIsInternal;
      try {
        await api(`/api/issues/${encodeURIComponent(i.issue_key)}/comments`, { method: 'POST', body: payload });
        commentDraftSession?.dispose();
        commentDraftSession = null;
        await draftStore.clear(userId, commentScope);
        toast(payload.is_internal ? '社内メモを登録しました' : '更新しました');
        dockExpanded = false;
        commentIsInternal = false;
        commentDraftAutoOpened = false;
        await load();
      } catch (err) {
        toast((err as Error).message, 'error');
      }
    };

    bindStarButtons(container);
    if (!isShareLink()) bindCommentReactions(container, i.issue_key, orderedComments, responseSaves);
  }

  await load();
  if (container.isConnected && Number.isSafeInteger(commentId) && commentId > 0) {
    const target = container.querySelector<HTMLElement>(
      `:scope > .issue-detail-container > .issue-comments > .comment-item[data-comment-id="${commentId}"]`
    );
    if (target) {
      target.classList.add('comment-highlight');
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center' });
    }
  }
}
