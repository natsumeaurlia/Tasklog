import { api, state, esc, toast, openModal, copyText, ICONS, type ApiData, type ApiError } from '../api.ts';
import { isImeComposing } from '../ime.ts';
import { renderMarkdown } from '../markdown.ts';

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /** What the server put in front of the model for this reply. */
  context?: { issues: number; wikis: number };
}

/** One conversation per project, and one for the whole space; the AI answers from the project it is opened in. */
const conversations = new Map<string, ChatMessage[]>();
let cachedPrompts: ApiData[] | null = null;

export function clearAiConversations() {
  conversations.clear();
  cachedPrompts = null;
  document.getElementById('ai-assistant-drawer')?.remove();
}

export function toggleAiDrawer(presetMessage: string | null | undefined = null) {
  let drawer = document.getElementById('ai-assistant-drawer');
  if (drawer && !presetMessage) {
    drawer.remove();
    return;
  }
  if (!drawer) {
    drawer = document.createElement('div');
    drawer.id = 'ai-assistant-drawer';
    drawer.className = 'ai-drawer';
    document.body.appendChild(drawer);
  }
  void renderAiDrawerContent(drawer, presetMessage);
}

async function renderAiDrawerContent(drawer: HTMLElement, presetMessage: string | null = null, refreshPrompts = false) {
  const projectKey = state.projectMeta?.project?.project_key || '';
  const chatMessages = conversations.get(projectKey) ?? [];
  conversations.set(projectKey, chatMessages);
  let prompts: ApiData[] = cachedPrompts ?? [];
  if (!cachedPrompts || refreshPrompts) {
    try {
      const pRes = await api('/api/ai/prompts');
      prompts = cachedPrompts = pRes.prompts || [];
    } catch (err) {
      console.warn('Saved AI prompts are unavailable:', err);
      cachedPrompts = prompts;
    }
  }

  const quickPresets = ['今週の進捗レポートをまとめて', '遅延・リスクのある課題を抽出して', '担当者ごとの進行中タスクを整理して'];

  drawer.innerHTML = `
    <div class="ai-drawer-header">
      <div class="flex items-center gap-2">
        <span class="ai-badge-icon">${ICONS.sparkle}</span>
        <div>
          <div style="font-weight:700;font-size:14px;">AIアシスタント</div>
          <div class="text-xs" style="opacity:0.85;">${projectKey ? `対象: ${esc(state.projectMeta.project.name)}` : '全プロジェクト横断'}</div>
        </div>
      </div>
      <button class="icon-btn" id="ai-close-btn" style="color:#fff;" title="閉じる">${ICONS.close}</button>
    </div>

    <div class="ai-drawer-body" id="ai-chat-scroll">
      ${
        chatMessages.length === 0
          ? `<div class="ai-welcome">
              <div style="font-weight:700;margin-bottom:6px;">${projectKey ? 'このプロジェクト' : '参加しているプロジェクト'}の課題・Wikiをもとにサポートします</div>
              <div class="text-xs text-muted mb-2">未完了を優先した課題最大60件と、更新の新しいWiki最大10ページの冒頭を参照します。</div>
              <div class="text-xs text-muted mb-3">進捗レポート作成、課題の要約、リスク抽出などをチャットで依頼できます。</div>
              <div class="flex" style="flex-direction:column;gap:6px;">
                ${quickPresets.map((q) => `<button class="ai-chip" data-ai-preset="${esc(q)}"><span class="icon-inline">${ICONS.sparkle}</span>${esc(q)}</button>`).join('')}
              </div>
            </div>`
          : chatMessages
              .map(
                (m: ChatMessage, idx: number) => `
            <div class="ai-msg ${m.role === 'user' ? 'ai-msg-user' : 'ai-msg-bot'}">
              <div class="md-body">${m.role === 'user' ? esc(m.content) : renderMarkdown(m.content, { allowExternalImages: false })}</div>
              ${
                m.role === 'assistant'
                  ? `${m.context ? `<div class="text-xs text-muted mt-2">課題${m.context.issues}件・Wiki${m.context.wikis}ページを参照</div>` : ''}<div class="flex gap-2 mt-2">
                      <button class="btn btn-xs" data-ai-copy="${idx}">${ICONS.copy} コピー</button>
                      ${projectKey ? `<button class="btn btn-xs" data-ai-save-wiki="${idx}">${ICONS.file} Wikiへ保存</button>` : ''}
                    </div>`
                  : ''
              }
            </div>
          `
              )
              .join('')
      }
    </div>

    <div class="ai-prompts-bar">
      <div class="flex justify-between items-center mb-2">
        <span class="text-xs text-muted" style="font-weight:700;">よく使うプロンプト (${prompts.length})</span>
        <button class="btn btn-xs" id="ai-save-prompt-btn">+ 保存</button>
      </div>
      <div class="flex gap-2" style="flex-wrap:wrap;">
        ${prompts
          .map(
            (p: ApiData) => `
          <span class="ai-saved-pill">
            <button type="button" data-use-prompt="${esc(p.prompt)}">${esc(p.title)}</button>
            <button type="button" data-del-prompt="${p.id}" title="削除">×</button>
          </span>
        `
          )
          .join('')}
      </div>
    </div>

    <form id="ai-chat-form" class="ai-drawer-footer">
      <textarea class="form-control" id="ai-chat-input" style="min-height:56px;" placeholder="AIアシスタントに質問・依頼を入力...">${esc(presetMessage || '')}</textarea>
      <div class="flex justify-between items-center mt-2">
        <span class="text-xs text-muted">Enter+Cmd で送信</span>
        <button type="submit" class="btn ai-btn-primary btn-sm">送信 ${ICONS.sparkle}</button>
      </div>
    </form>
  `;

  const scroll = drawer.querySelector<HTMLElement>('#ai-chat-scroll')!;
  scroll.scrollTop = scroll.scrollHeight;

  drawer.querySelector<HTMLElement>('#ai-close-btn')!.onclick = () => drawer.remove();

  async function sendMessage(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    const history = chatMessages.map(({ role, content }) => ({ role, content }));
    chatMessages.push({ role: 'user', content: trimmed });
    await renderAiDrawerContent(drawer);
    try {
      const res = await api('/api/ai/chat', {
        method: 'POST',
        body: { message: trimmed, projectKey, history },
      });
      chatMessages.push({ role: 'assistant', content: res.reply, context: res.context });
    } catch (err) {
      chatMessages.push({ role: 'assistant', content: `エラーが発生しました: ${(err as ApiError).message}` });
    }
    await renderAiDrawerContent(drawer);
  }

  drawer.querySelectorAll<HTMLElement>('[data-ai-preset]').forEach((b) => {
    b.onclick = () => sendMessage(b.dataset.aiPreset!);
  });

  drawer.querySelectorAll<HTMLElement>('[data-use-prompt]').forEach((b) => {
    b.onclick = () => {
      drawer.querySelector<HTMLTextAreaElement>('#ai-chat-input')!.value = b.dataset.usePrompt!;
      drawer.querySelector<HTMLTextAreaElement>('#ai-chat-input')!.focus();
    };
  });

  drawer.querySelectorAll<HTMLElement>('[data-del-prompt]').forEach((b) => {
    b.onclick = async () => {
      await api(`/api/ai/prompts/${b.dataset.delPrompt}`, { method: 'DELETE' });
      await renderAiDrawerContent(drawer, null, true);
    };
  });

  drawer.querySelector<HTMLElement>('#ai-save-prompt-btn')!.onclick = async () => {
    const cur = drawer.querySelector<HTMLTextAreaElement>('#ai-chat-input')!.value.trim();
    const title = prompt('プロンプトのタイトルを入力してください');
    if (!title) return;
    const body = cur || prompt('プロンプト本文を入力してください');
    if (!body) return;
    await api('/api/ai/prompts', { method: 'POST', body: { title, prompt: body } });
    toast('よく使うプロンプトを保存しました');
    await renderAiDrawerContent(drawer, null, true);
  };

  drawer.querySelectorAll<HTMLElement>('[data-ai-copy]').forEach((b) => {
    b.onclick = () => {
      void copyText(chatMessages[Number(b.dataset.aiCopy)].content, 'クリップボードにコピーしました');
    };
  });

  drawer.querySelectorAll<HTMLElement>('[data-ai-save-wiki]').forEach((b) => {
    b.onclick = async () => {
      const text = chatMessages[Number(b.dataset.aiSaveWiki)].content;
      const name = prompt('保存先のWikiページ名を入力してください', `AIレポート_${new Date().toISOString().slice(0, 10)}`);
      if (!name) return;
      try {
        await api(`/api/projects/${encodeURIComponent(projectKey)}/wikis`, {
          method: 'POST',
          body: { name, content: text, tags: ['AIレポート'] },
        });
        toast(`Wiki「${name}」に保存しました`);
      } catch (err) {
        toast((err as ApiError).message, 'error');
      }
    };
  });

  const form = drawer.querySelector<HTMLFormElement>('#ai-chat-form')!;
  form.onsubmit = (e: SubmitEvent) => {
    e.preventDefault();
    void sendMessage(drawer.querySelector<HTMLTextAreaElement>('#ai-chat-input')!.value);
  };
  drawer.querySelector<HTMLElement>('#ai-chat-input')!.onkeydown = (e: KeyboardEvent) => {
    if (isImeComposing(e)) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void sendMessage((e.target as HTMLTextAreaElement).value);
    }
  };
}

/**
 * AI Review modal: the purple suggestion card with the "元の文章を上書き" and "クリップボードにコピー" buttons.
 */
export async function runAiReview(textareaEl: HTMLTextAreaElement | HTMLInputElement, target = 'comment') {
  const text = textareaEl.value.trim();
  if (!text) {
    toast('レビュー対象の文章を入力してください', 'error');
    return;
  }
  toast('AIレビューを実行中...');
  try {
    const res = await api('/api/ai/review', { method: 'POST', body: { text, target } });
    openModal(
      'AIレビュー提案',
      `
        <div class="ai-review-card">
          <div style="font-weight:700;color:#6C4CE6;margin-bottom:8px;display:flex;align-items:center;gap:6px;">${ICONS.sparkle} 以下の文章を提案します。</div>
          <div class="ai-review-text">${esc(res.suggestion).replace(/\n/g, '<br/>')}</div>
          <div class="flex gap-2 mt-3">
            <button class="btn ai-btn-primary btn-sm" id="ai-apply-btn">${ICONS.edit} 元の文章を上書き</button>
            <button class="btn btn-sm" id="ai-copy-rev-btn">${ICONS.copy} クリップボードにコピー</button>
          </div>
        </div>
      `,
      (box, close) => {
        box.querySelector<HTMLElement>('#ai-apply-btn')!.onclick = () => {
          textareaEl.value = res.suggestion;
          toast('元の文章を上書きしました');
          close();
        };
        box.querySelector<HTMLElement>('#ai-copy-rev-btn')!.onclick = () => {
          void copyText(res.suggestion, 'クリップボードにコピーしました');
        };
      }
    );
  } catch (err) {
    toast((err as ApiError).message, 'error');
  }
}
