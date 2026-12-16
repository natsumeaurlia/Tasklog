import '../css/share.css';
import { api, avatarHtml, esc, formatDateWithTime, formatDateTime, ICONS, safeColor, toast } from '../api.ts';
import type { ApiData, ApiError } from '../api.ts';
import { bindSharedCropRetries, sharedCropImages } from '../diagrams/shared-crop-images.ts';
import { renderMarkdown } from '../markdown.ts';

const AUTHOR_STORAGE_KEY = 'tasklog_share_author_name';

function readStoredAuthorName(): string {
  try {
    return sessionStorage.getItem(AUTHOR_STORAGE_KEY) || '';
  } catch (err) {
    console.error('Failed to read share author name from sessionStorage:', err);
    return '';
  }
}

function saveStoredAuthorName(name: string): void {
  try {
    sessionStorage.setItem(AUTHOR_STORAGE_KEY, name);
  } catch (err) {
    console.error('Failed to write share author name to sessionStorage:', err);
  }
}

function approvalBadgeHtml(status: string): string {
  if (status === 'approved') return '<span class="share-approval-chip is-approved">承認済み</span>';
  if (status === 'changes_requested') return '<span class="share-approval-chip is-changes">修正依頼</span>';
  return '<span class="share-approval-chip is-pending">確認待ち</span>';
}

function approvalBannerHtml(share: ApiData): string {
  if (share.approval_status === 'approved') {
    return `
      <div class="share-review-banner is-approved">
        <div style="font-weight:700;font-size:14px;">承認済み</div>
        <div class="text-xs" style="margin-top:4px;">
          承認者: ${esc(share.approved_by_name || '')} / ${esc(formatDateTime(share.approved_at))}
        </div>
        ${share.approval_note ? `<div style="margin-top:6px;white-space:pre-wrap;font-size:13px;">${esc(share.approval_note)}</div>` : ''}
      </div>
    `;
  }
  if (share.approval_status === 'changes_requested') {
    return `
      <div class="share-review-banner is-changes">
        <div style="font-weight:700;font-size:14px;">修正依頼済み</div>
        <div class="text-xs" style="margin-top:4px;">
          依頼者: ${esc(share.approved_by_name || '')} / ${esc(formatDateTime(share.approved_at))}
        </div>
        ${share.approval_note ? `<div style="margin-top:6px;white-space:pre-wrap;font-size:13px;">${esc(share.approval_note)}</div>` : ''}
      </div>
    `;
  }
  return `
    <div class="share-review-banner">
      <div style="font-weight:700;font-size:13px;">内容をご確認のうえ、承認または修正依頼をお知らせください。</div>
    </div>
  `;
}

export async function renderPublicShare(container: HTMLElement, token: string): Promise<void> {
  let authorName = readStoredAuthorName();

  async function load(): Promise<void> {
    container.innerHTML = `
      <div class="share-portal-page">
        <header class="share-portal-header">
          <div class="share-portal-brand">
            <span class="share-portal-logo">T</span>
            <strong>Tasklog</strong>
            <span class="share-portal-badge">外部共有ポータル</span>
          </div>
        </header>
        <main class="share-portal-main">
          <div class="share-portal-card share-portal-empty">読み込み中です...</div>
        </main>
      </div>
    `;

    let data: ApiData;
    try {
      data = await api(`/api/share/${encodeURIComponent(token)}`);
    } catch (err) {
      const msg = (err as ApiError).message || '共有リンクが見つからないか、無効になっています。';
      container.innerHTML = `
        <div class="share-portal-page">
          <header class="share-portal-header">
            <div class="share-portal-brand">
              <span class="share-portal-logo">T</span>
              <strong>Tasklog</strong>
              <span class="share-portal-badge">外部共有ポータル</span>
            </div>
          </header>
          <main class="share-portal-main">
            <div class="share-portal-card share-portal-empty">
              <h2 style="margin:0 0 8px;font-size:17px;color:#0f172a;">共有リンクを表示できません</h2>
              <p style="margin:0;">${esc(msg)}</p>
              <p class="text-xs text-muted" style="margin-top:8px;">URLが正しいか、または共有が停止されていないか担当者へご確認ください。</p>
            </div>
          </main>
        </div>
      `;
      return;
    }

    const issue = data.issue;
    const share = data.share;
    const comments: ApiData[] = data.comments || [];

    const commentsHtml = comments.length
      ? `<div class="share-comments-list">${comments
          .map(
            (cm) => `
          <div class="share-comment-item ${cm.is_client ? 'is-client' : ''}">
            <div class="flex items-center gap-2 mb-2">
              ${avatarHtml(cm.author_name, cm.author_color, 'avatar-sm')}
              <strong style="font-size:13px;">${esc(cm.author_name)}</strong>
              ${cm.is_client ? '<span class="client-author-badge">クライアント</span>' : ''}
              <span class="text-xs text-muted" style="margin-left:auto;">${esc(formatDateTime(cm.created_at))}</span>
            </div>
            <div class="md-body">${renderMarkdown(cm.content, { hidePrivateDiagrams: true })}</div>
          </div>
        `
          )
          .join('')}</div>`
      : '<div class="share-portal-empty" style="padding:18px 0;">公開コメントはまだありません。</div>';

    container.innerHTML = `
      <div class="share-portal-page">
        <header class="share-portal-header">
          <div class="share-portal-brand">
            <span class="share-portal-logo">T</span>
            <strong>Tasklog</strong>
            <span class="share-portal-badge">外部共有ポータル</span>
          </div>
          <div class="flex items-center gap-2">
            <span class="pill pill-status" style="background:${safeColor(issue.status_color, '#E5484D')}">${esc(issue.status_name || '未対応')}</span>
            ${approvalBadgeHtml(share.approval_status)}
          </div>
        </header>

        <main class="share-portal-main">
          <section class="share-portal-card">
            <div class="share-portal-issue-top">
              <div class="flex items-center gap-2">
                ${issue.issue_type_name ? `<span class="pill pill-type" style="background:${safeColor(issue.issue_type_color, '#1C7ED6')}">${esc(issue.issue_type_name)}</span>` : ''}
                <strong style="font-size:14px;color:#334155;">${esc(issue.issue_key)}</strong>
              </div>
              <span class="text-xs text-muted">更新日: ${esc(formatDateTime(issue.updated_at))}</span>
            </div>

            <h1 class="share-portal-title">${esc(issue.summary)}</h1>

            <div class="share-portal-meta">
              <span>状態: <strong>${esc(issue.status_name || '未対応')}</strong></span>
              <span>優先度: <strong>${esc(issue.priority_name || '中')}</strong></span>
              ${issue.start_date ? `<span>開始日: <strong>${esc(formatDateWithTime(issue.start_date, issue.start_time))}</strong></span>` : ''}
              <span>期限日: <strong>${esc(formatDateWithTime(issue.due_date, issue.due_time) || '未設定')}</strong></span>
            </div>

            <div class="md-body">${renderMarkdown(issue.description || '（詳細は入力されていません）', { hidePrivateDiagrams: true })}</div>
            ${sharedCropImages(data.diagram_crops, token)}
          </section>

          ${
            share.allow_approval || share.approval_status !== 'pending'
              ? `<section class="share-portal-card">
                  <h2 style="margin:0 0 12px;font-size:15px;color:#0f172a;">確認・承認</h2>
                  ${approvalBannerHtml(share)}
                  ${
                    share.allow_approval
                      ? `<form id="share-approval-form">
                          <div class="form-group">
                            <label class="form-label" for="share-approve-author">お名前 *</label>
                            <input class="form-control" id="share-approve-author" name="author_name" required maxlength="80" value="${esc(authorName)}" placeholder="例: 株式会社〇〇 山田" />
                          </div>
                          <div class="form-group">
                            <label class="form-label" for="share-approve-note">コメント・確認事項（任意）</label>
                            <textarea class="form-control" id="share-approve-note" name="note" rows="3" maxlength="5000" placeholder="承認時の連絡事項や、修正してほしい点があれば入力してください"></textarea>
                          </div>
                          <div class="share-review-actions">
                            <button type="button" class="btn share-btn-approve" id="share-btn-approve">${ICONS.check} 承認する</button>
                            <button type="button" class="btn share-btn-changes" id="share-btn-changes">${ICONS.edit} 修正を依頼する</button>
                          </div>
                        </form>`
                      : ''
                  }
                </section>`
              : ''
          }

          <section class="share-portal-card">
            <h2 style="margin:0 0 14px;font-size:15px;color:#0f172a;">コメント (${comments.length})</h2>
            ${commentsHtml}
            ${
              share.allow_comments
                ? `<form id="share-comment-form" style="margin-top:18px;padding-top:16px;border-top:1px solid #e2e8f0;">
                    <div class="form-group">
                      <label class="form-label" for="share-comment-author">お名前 *</label>
                      <input class="form-control" id="share-comment-author" name="author_name" required maxlength="80" value="${esc(authorName)}" placeholder="例: 株式会社〇〇 山田" />
                    </div>
                    <div class="form-group">
                      <label class="form-label" for="share-comment-content">コメント *</label>
                      <textarea class="form-control" id="share-comment-content" name="content" rows="4" required maxlength="10000" placeholder="ご質問や確認内容をご入力ください"></textarea>
                    </div>
                    <div class="flex justify-end">
                      <button type="submit" class="btn btn-primary">${ICONS.send} コメントを送信</button>
                    </div>
                  </form>`
                : '<p class="text-xs text-muted" style="margin:14px 0 0;">この共有ページではコメント投稿が無効になっています。</p>'
            }
          </section>
        </main>
      </div>
    `;

    bindSharedCropRetries(container);
    const syncAuthorInputs = (val: string) => {
      authorName = val;
      saveStoredAuthorName(val);
      const a1 = container.querySelector<HTMLInputElement>('#share-approve-author');
      const a2 = container.querySelector<HTMLInputElement>('#share-comment-author');
      if (a1 && a1.value !== val) a1.value = val;
      if (a2 && a2.value !== val) a2.value = val;
    };

    const approveAuthorEl = container.querySelector<HTMLInputElement>('#share-approve-author');
    const commentAuthorEl = container.querySelector<HTMLInputElement>('#share-comment-author');
    if (approveAuthorEl) approveAuthorEl.oninput = () => syncAuthorInputs(approveAuthorEl.value);
    if (commentAuthorEl) commentAuthorEl.oninput = () => syncAuthorInputs(commentAuthorEl.value);

    const submitApproval = async (status: 'approved' | 'changes_requested') => {
      const nameInput = container.querySelector<HTMLInputElement>('#share-approve-author')!;
      const noteInput = container.querySelector<HTMLTextAreaElement>('#share-approve-note')!;
      const nameVal = nameInput.value.trim();
      if (!nameVal) {
        toast('お名前を入力してください', 'error');
        nameInput.focus();
        return;
      }
      syncAuthorInputs(nameVal);
      const approveBtn = container.querySelector<HTMLButtonElement>('#share-btn-approve')!;
      const changesBtn = container.querySelector<HTMLButtonElement>('#share-btn-changes')!;
      approveBtn.disabled = true;
      changesBtn.disabled = true;
      try {
        await api(`/api/share/${encodeURIComponent(token)}/approve`, {
          method: 'POST',
          body: { status, author_name: nameVal, note: noteInput.value.trim() },
        });
        toast(status === 'approved' ? '承認を送信しました' : '修正依頼を送信しました');
        await load();
      } catch (err) {
        toast((err as ApiError).message, 'error');
        approveBtn.disabled = false;
        changesBtn.disabled = false;
      }
    };

    const approveBtn = container.querySelector<HTMLButtonElement>('#share-btn-approve');
    const changesBtn = container.querySelector<HTMLButtonElement>('#share-btn-changes');
    if (approveBtn) approveBtn.onclick = () => submitApproval('approved');
    if (changesBtn) changesBtn.onclick = () => submitApproval('changes_requested');

    const commentForm = container.querySelector<HTMLFormElement>('#share-comment-form');
    if (commentForm) {
      commentForm.onsubmit = async (e: SubmitEvent) => {
        e.preventDefault();
        const nameInput = container.querySelector<HTMLInputElement>('#share-comment-author')!;
        const contentInput = container.querySelector<HTMLTextAreaElement>('#share-comment-content')!;
        const nameVal = nameInput.value.trim();
        const contentVal = contentInput.value.trim();
        if (!nameVal || !contentVal) {
          toast('お名前とコメントを入力してください', 'error');
          return;
        }
        syncAuthorInputs(nameVal);
        const submitBtn = commentForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        submitBtn.disabled = true;
        try {
          await api(`/api/share/${encodeURIComponent(token)}/comments`, {
            method: 'POST',
            body: { author_name: nameVal, content: contentVal },
          });
          toast('コメントを送信しました');
          await load();
        } catch (err) {
          toast((err as ApiError).message, 'error');
          submitBtn.disabled = false;
        }
      };
    }
  }

  await load();
}
