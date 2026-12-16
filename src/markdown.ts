import { marked } from 'marked';
import { diagramRefs, parseDiagramLink, replaceDetails } from '../spec/diagrams/markdown.ts';
import DOMPurify from 'dompurify';
import { api, asText, avatarHtml, esc, ICONS, loadAiPanel, state, toast, type ApiData } from './api.ts';
import { isImeComposing } from './ime.ts';
import { isSameOriginPath, isVideoFilename, videoEmbedExtension } from './video-embed.ts';

marked.setOptions({
  gfm: true,
  breaks: true,
});

marked.use({
  extensions: [
    {
      name: 'wikiLink',
      level: 'inline',
      start: (src) => src.indexOf('[['),
      tokenizer(src) {
        const match = /^\[\[([^[\]\n]+)\]\]/.exec(src);
        const projectKey = state.currentProject?.project_key;
        if (!match?.[1]?.trim() || !projectKey) return undefined;
        return { type: 'wikiLink', raw: match[0], page: match[1].trim(), projectKey };
      },
      renderer(token) {
        const path = `/projects/${encodeURIComponent(token.projectKey)}/wiki?page=${encodeURIComponent(token.page)}`;
        return `<a href="${path}" data-nav="${path}" class="wiki-link">${esc(token.page)}</a>`;
      },
    },
  ],
});
marked.use(videoEmbedExtension);

let drawing = Promise.resolve();

export function drawDiagram(code: Element, load = () => import('./mermaid-diagram.ts')) {
  // One diagram at a time, so the page check in renderDiagram happens at the block's own turn.
  drawing = drawing
    .then(() => load())
    .then((m) => m.renderDiagram(code))
    .catch((err: Error) => {
      const textContent = `Mermaid の図を表示できません: ${err.message.split('\n')[0]}`;
      (code.closest('pre') ?? code).after(Object.assign(document.createElement('p'), { className: 'text-sm text-muted', textContent }));
    });
  return drawing;
}

if (typeof document !== 'undefined') {
  new MutationObserver(() => {
    if (state.diagramsEnabled && document.querySelector('[data-tasklog-diagram-src]:not([data-tasklog-diagram-observed])')) {
      void import('./diagrams/embeds.ts')
        .then(({ observeDiagramEmbeds }) => observeDiagramEmbeds(document))
        .catch((e: unknown) => console.error('図の表示を開始できません', e));
    }
    for (const code of document.querySelectorAll('code.language-mermaid')) {
      code.classList.remove('language-mermaid');
      void drawDiagram(code);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
}

/** The DOM Markdown is sanitized in: the page's own in the browser, one built by jsdom in tests. */
export interface MarkdownDom {
  purify: Pick<typeof DOMPurify, 'sanitize'>;
  document: Document;
}

function pageDom(): MarkdownDom | null {
  return typeof document === 'undefined' ? null : { purify: DOMPurify, document };
}

const SANITIZE_CONFIG = {
  ADD_ATTR: ['data-nav', 'target', 'rel', 'open', 'controls', 'playsinline', 'preload', 'muted', 'download'],
  ADD_TAGS: ['details', 'summary', 'figure', 'figcaption', 'video', 'source'],
  FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option', 'iframe', 'object', 'embed', 'track'],
  FORBID_ATTR: ['style', 'id', 'name', 'action', 'autoplay', 'poster'],
  ALLOW_DATA_ATTR: false,
};

/**
 * Keeps only players this origin can serve. CSP `media-src 'self'` blocks any other source, so a
 * `<video>` or `<source>` loading from elsewhere is removed, and every remaining player shows its
 * controls.
 */
function restrictMediaToOwnOrigin(root: DocumentFragment) {
  root.querySelectorAll('video source, audio source').forEach((source) => {
    if (!isSameOriginPath(source.getAttribute('src') || '')) source.remove();
  });
  root.querySelectorAll('video').forEach((video) => {
    const src = video.getAttribute('src');
    const playable = src === null ? video.querySelector('source') !== null : isSameOriginPath(src);
    if (!playable) video.remove();
    else video.setAttribute('controls', '');
  });
}

/** For model output, where a prompt injection could put data into an image URL that loads as soon as it is shown. */
function blockExternalImages(root: DocumentFragment) {
  root.querySelectorAll('svg, mglyph, picture').forEach((el) => el.remove());
  root.querySelectorAll('[srcset], [background]').forEach((el) => {
    el.removeAttribute('srcset');
    el.removeAttribute('background');
  });
  root.querySelectorAll('img').forEach((img) => {
    const src = (img.getAttribute('src') || '').trim();
    if (!isSameOriginPath(src) && !/^data:image\/[a-z0-9.+-]+;/i.test(src)) img.remove();
  });
  // Mermaid can load images from other origins while it draws, so these blocks stay code.
  root.querySelectorAll('code.language-mermaid').forEach((code) => code.removeAttribute('class'));
}

function renderInnerMarkdown(
  text: string,
  allowExternalImages: boolean,
  dom: MarkdownDom | null,
  allowDiagrams: boolean,
  hidePrivateDiagrams: boolean
): string {
  let html = marked.parse(text) as string;
  // Auto-link issue keys (e.g. TASK-12) and @mentions in text outside of HTML tags/attributes. Whole
  // `<a>` elements are matched first and kept as they are, so a link's own text never gets a link nested in it.
  html = html.replace(/<a\b[^>]*>[\s\S]*?<\/a(?=>)|(>[^<]*)/g, (match, seg: string | undefined) =>
    seg === undefined
      ? match
      : seg
          .replace(/\b([A-Z][A-Z0-9_]{1,19}-\d+)\b/g, '<a href="/view/$1" class="issue-ref" data-nav="/view/$1">$1</a>')
          .replace(/(^|[\s(])@([a-zA-Z0-9_.-]{2,32})/g, '$1<span class="mention">@$2</span>')
  );
  // Without a DOM to walk (no page and none passed in), only DOMPurify's own rules apply.
  if (!dom) return DOMPurify.sanitize(html, SANITIZE_CONFIG);
  const tpl = dom.document.createElement('template');
  tpl.innerHTML = dom.purify.sanitize(html, SANITIZE_CONFIG);
  tpl.content.querySelectorAll('[data-nav]').forEach((el) => {
    const nav = el.getAttribute('data-nav') || '';
    if (!nav.startsWith('/') || nav.startsWith('//')) el.removeAttribute('data-nav');
  });
  if (!allowExternalImages) blockExternalImages(tpl.content);
  if (hidePrivateDiagrams || state.user?.link) {
    for (const link of tpl.content.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      const href = link.getAttribute('href') ?? '';
      try {
        const local = new URL(href, dom.document.location.origin);
        if (local.origin === dom.document.location.origin && local.pathname.startsWith('/diagrams/'))
          link.replaceWith(dom.document.createTextNode('（非公開の図）'));
      } catch (e) {
        if (!(e instanceof TypeError)) throw e;
      }
    }
  }
  restrictMediaToOwnOrigin(tpl.content);
  if (allowDiagrams && text.includes('/diagrams/')) {
    const origin = dom.document.location.origin;
    if (origin !== 'null') {
      const allowed = diagramRefs(text, origin).filter((ref) => ref.view === 'embed');
      for (const p of tpl.content.querySelectorAll<HTMLElement>('p')) {
        const child = p.firstChild;
        if (p.childNodes.length !== 1 || child?.nodeName !== 'A' || p.closest('blockquote, pre, li, table')) continue;
        const href = (child as Element).getAttribute('href') ?? '';
        const ref = parseDiagramLink(href, origin);
        if (ref?.view !== 'embed') continue;
        const match = allowed.findIndex(
          (candidate) => candidate.id === ref.id && candidate.anchor_id === ref.anchor_id && candidate.rev === ref.rev
        );
        if (match < 0) continue;
        allowed.splice(match, 1);
        p.dataset.tasklogDiagramSrc = href;
      }
    }
  }
  return tpl.innerHTML;
}

/**
 * Package-backed Markdown renderer (marked + DOMPurify) with extensions:
 * - :::details Title ... ::: collapsible toggle blocks
 * - Auto-linking for issue keys (TASK-12) and @mentions
 * - [[Page name]] links to a wiki page of the open project
 * - Same-origin video links and embeds play inline (see `video-embed.ts`)
 */
export function renderMarkdown(
  raw: unknown,
  {
    allowExternalImages = true,
    dom = pageDom(),
    diagrams = false,
    hidePrivateDiagrams = false,
  }: { allowExternalImages?: boolean; dom?: MarkdownDom | null; diagrams?: boolean; hidePrivateDiagrams?: boolean } = {}
): string {
  if (!raw) return '<p class="text-muted">（記述なし）</p>';
  const normalized = asText(raw).replace(/\r\n/g, '\n');
  // Unguessable, as text can spell a placeholder through entities or markup that sanitizing removes.
  const placeholder = `TASKLOGDETAIL${crypto.getRandomValues(new Uint32Array(2)).join('X')}X`;

  const detailBlocks: string[] = [];
  const withPlaceholders = replaceDetails(normalized, (title, body) => {
    const idx = detailBlocks.length;
    detailBlocks.push(
      `<details class="fold-toggle"><summary>${esc(title.trim() || '詳細を表示')}</summary><div class="fold-toggle-body">${renderInnerMarkdown(body.trim(), allowExternalImages, dom, diagrams && state.diagramsEnabled, hidePrivateDiagrams)}</div></details>`
    );
    return `\n\n${placeholder}${idx}END\n\n`;
  });

  // One pass, so a block is never searched again once it is in place. A function, because a replacement
  // string would expand `$'` and `$&` written in the block after it was sanitized.
  return renderInnerMarkdown(withPlaceholders, allowExternalImages, dom, diagrams && state.diagramsEnabled, hidePrivateDiagrams).replace(
    new RegExp(`<p>${placeholder}(\\d+)END</p>|${placeholder}(\\d+)END`, 'g'),
    (_, a?: string, b?: string) => detailBlocks[Number(a ?? b)]
  );
}

/** Images and videos are inserted as `![name](url)` so they show inline; other files as plain links. */
export function isEmbeddedFile(file: Pick<File, 'name' | 'type'>): boolean {
  return /^(image|video)\//.test(file.type) || isVideoFilename(file.name);
}

interface EditorOptions {
  showDiagramPreview?: () => void;
  previewButtons?: Iterable<HTMLElement>;
  projectKey?: string;
  issueId?: ApiData;
  wikiId?: ApiData;
  onUploaded?: (att: ApiData) => void;
}

function insertMarkdownSyntax(ta: HTMLTextAreaElement, before: string, after = '') {
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const sel = ta.value.slice(start, end);
  ta.value = ta.value.slice(0, start) + before + sel + after + ta.value.slice(end);
  ta.focus();
  ta.selectionStart = start + before.length;
  ta.selectionEnd = start + before.length + sel.length;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

export function renderNotifyChipsHtml(members: ApiData[] = [], selectedIds: Set<number> = new Set(), prefix = 'notify') {
  const list = members.filter((m: ApiData) => m.id !== state.user?.id);
  if (list.length === 0) {
    return `<span class="text-xs text-muted">通知可能な他メンバーがいません</span>`;
  }
  return `
    <div class="notify-chips" data-notify-group="${esc(prefix)}">
      ${list
        .map(
          (m: ApiData) => `
        <button type="button" class="notify-chip ${selectedIds.has(m.id) ? 'selected' : ''}" data-notify-uid="${m.id}">
          ${avatarHtml(m.name, m.avatar_color, 'avatar-sm')}
          <span>${esc(m.name)}</span>
        </button>
      `
        )
        .join('')}
    </div>
  `;
}

export function bindNotifyChips(root: HTMLElement, selectedIds: Set<number>) {
  root.querySelectorAll<HTMLElement>('[data-notify-uid]').forEach((btn) => {
    btn.onclick = () => {
      const uid = Number(btn.dataset.notifyUid);
      if (selectedIds.has(uid)) {
        selectedIds.delete(uid);
        btn.classList.remove('selected');
      } else {
        selectedIds.add(uid);
        btn.classList.add('selected');
      }
    };
  });
}

async function uploadEditorFile(file: File, { projectKey, issueId = null, wikiId = null }: EditorOptions) {
  if (!projectKey) {
    toast('アップロード先のプロジェクトが特定できません', 'error');
    return null;
  }
  const fd = new FormData();
  fd.append('file', file);
  if (issueId) fd.append('issue_id', String(issueId));
  if (wikiId) fd.append('wiki_id', String(wikiId));
  // Without an issue or page yet, the file is kept out of the shared files and attached when the issue or page is saved.
  if (!issueId && !wikiId) fd.append('inline', '1');
  toast(`${file.name} をアップロード中...`);
  const res = await api(`/api/projects/${encodeURIComponent(projectKey)}/files/upload`, {
    method: 'POST',
    body: fd,
  });
  return res.attachment;
}

function attachMentionAutocomplete(root: HTMLElement, ta: HTMLTextAreaElement, members: ApiData[] = []) {
  if (members.length === 0) return { openPicker: () => {} };
  let popup: HTMLDivElement | null = null;
  let activeIdx = 0;
  let currentMatches: ApiData[] = [];
  let triggerStart = -1;

  const closePopup = () => {
    if (popup) {
      popup.remove();
      popup = null;
    }
    triggerStart = -1;
    currentMatches = [];
  };

  const applySelection = (member: ApiData) => {
    const pos = ta.selectionStart;
    const start = triggerStart >= 0 ? triggerStart : pos;
    const before = ta.value.slice(0, start);
    const after = ta.value.slice(pos);
    const inserted = `@${member.user_id} `;
    ta.value = before + inserted + after;
    const nextPos = before.length + inserted.length;
    ta.focus();
    ta.selectionStart = nextPos;
    ta.selectionEnd = nextPos;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    closePopup();
  };

  const renderPopup = (query: string) => {
    const q = query.toLowerCase();
    currentMatches = members
      .filter(
        (m: ApiData) =>
          (m.name || '').toLowerCase().includes(q) ||
          (m.user_id || '').toLowerCase().includes(q) ||
          (m.email || '').toLowerCase().includes(q)
      )
      .slice(0, 8);
    if (currentMatches.length === 0) {
      closePopup();
      return;
    }
    if (activeIdx >= currentMatches.length) activeIdx = 0;
    if (!popup) {
      popup = document.createElement('div');
      popup.className = 'mention-popup';
      root.appendChild(popup);
    }
    popup.innerHTML = currentMatches
      .map(
        (m: ApiData, idx: number) => `
      <button type="button" class="mention-option ${idx === activeIdx ? 'active' : ''}" data-mention-idx="${idx}">
        ${avatarHtml(m.name, m.avatar_color, 'avatar-sm')}
        <div style="min-width:0;flex:1;">
          <div style="font-weight:600;line-height:1.2;">${esc(m.name)}</div>
          <div class="text-xs text-muted">@${esc(m.user_id)}</div>
        </div>
      </button>
    `
      )
      .join('');
    popup.querySelectorAll<HTMLElement>('[data-mention-idx]').forEach((btn) => {
      btn.onmousedown = (ev: MouseEvent) => {
        ev.preventDefault();
        applySelection(currentMatches[Number(btn.dataset.mentionIdx)]);
      };
    });
  };

  const checkTrigger = () => {
    const pos = ta.selectionStart;
    const before = ta.value.slice(0, pos);
    const m = before.match(/(^|[\s(])@([a-zA-Z0-9_.-]*)$/);
    if (m) {
      triggerStart = pos - m[2].length - 1;
      activeIdx = 0;
      renderPopup(m[2]);
    } else {
      closePopup();
    }
  };

  ta.addEventListener('input', checkTrigger);
  ta.addEventListener('blur', () => setTimeout(closePopup, 150));
  ta.addEventListener('keydown', (e: KeyboardEvent) => {
    if (isImeComposing(e)) return;
    if (!popup || currentMatches.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIdx = (activeIdx + 1) % currentMatches.length;
      renderPopup(ta.value.slice(triggerStart + 1, ta.selectionStart));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIdx = (activeIdx - 1 + currentMatches.length) % currentMatches.length;
      renderPopup(ta.value.slice(triggerStart + 1, ta.selectionStart));
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      applySelection(currentMatches[activeIdx]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePopup();
    }
  });

  return {
    openPicker: () => {
      insertMarkdownSyntax(ta, '@');
      checkTrigger();
    },
  };
}

/** What `runAiReview` is told it reviews, by toolbar prefix. */
const AI_REVIEW_TARGETS: Record<string, string> = { issue: 'issue', cm: 'comment', wiki: 'wiki', doc: 'document' };

const MD_ACTIONS: Partial<Record<string, [string, string?]>> = {
  bold: ['**', '**'],
  italic: ['*', '*'],
  strike: ['~~', '~~'],
  ul: ['\n- '],
  ol: ['\n1. '],
  task: ['\n- [ ] '],
  quote: ['\n> '],
  code: ['\n```\n', '\n```\n'],
  link: ['[リンクテキスト](https://', ')'],
  table: ['\n| 列1 | 列2 |\n| --- | --- |\n| 値1 | 値2 |\n'],
  toggle: ['\n:::details 詳細タイトル\n', '\n:::\n'],
};

export interface MarkdownToolbarOptions {
  mention?: boolean;
  showPreviewButton?: boolean;
}

/** `mention` adds the @ button; only issues and comments notify the users they mention. */
export function renderMarkdownToolbarHtml(prefix = 'md', { mention = true, showPreviewButton = true }: MarkdownToolbarOptions = {}) {
  return `
    <div class="md-toolbar">
      <div class="md-toolbar-group">
        ${mention ? '<button type="button" class="md-tool-btn" data-md-act="mention" title="メンバーにメンション (@)">@</button>' : ''}
        <button type="button" class="md-tool-btn" data-md-act="image" title="画像・ファイルをアップロード挿入（コピペ/D&Dも対応）">${ICONS.image}</button>
        <input type="file" id="${prefix}-inline-upload" style="display:none;" multiple />
        ${state.diagramsEnabled ? `<button type="button" class="md-tool-btn" data-md-act="diagram" title="作図ボードから図を挿入">${ICONS.diagram}図を挿入</button>` : ''}
        <button type="button" class="md-tool-btn" data-md-act="toggle" title="折りたたみトグル (:::details)">${ICONS.sliders}</button>
      </div>
      <div class="md-toolbar-group">
        <button type="button" class="btn-pill ai-pill" style="height:24px;padding:0 9px;font-size:11px;margin-right:4px;" id="${prefix}-ai-review-btn">${ICONS.sparkle} AIレビュー</button>
        <button type="button" class="md-tool-btn" data-md-act="bold" title="太字"><strong>B</strong></button>
        <button type="button" class="md-tool-btn" data-md-act="italic" title="斜体"><em>I</em></button>
        <button type="button" class="md-tool-btn" data-md-act="strike" title="打ち消し線"><s>S</s></button>
        <button type="button" class="md-tool-btn" data-md-act="ul" title="箇条書き">•≡</button>
        <button type="button" class="md-tool-btn" data-md-act="ol" title="番号付きリスト">1.</button>
        <button type="button" class="md-tool-btn" data-md-act="task" title="チェックリスト">${ICONS.checkSquare}</button>
        <button type="button" class="md-tool-btn" data-md-act="table" title="テーブル">⊞</button>
        <button type="button" class="md-tool-btn" data-md-act="quote" title="引用">${ICONS.quote}</button>
        <button type="button" class="md-tool-btn" data-md-act="code" title="コードブロック">{}</button>
        <button type="button" class="md-tool-btn" data-md-act="link" title="リンク">${ICONS.link}</button>
        ${showPreviewButton ? `<button type="button" class="btn btn-xs md-preview-toggle-btn" id="${prefix}-toggle-preview">プレビュー</button>` : ''}
      </div>
    </div>
  `;
}

export function bindMarkdownToolbar(
  root: HTMLElement,
  ta: HTMLTextAreaElement,
  previewEl: HTMLElement | null,
  prefix = 'md',
  members: ApiData[] = [],
  options: EditorOptions = {}
) {
  let previewMode = false;
  const projectKey = options.projectKey || state.projectMeta?.project?.project_key || '';
  const mentionCtrl = attachMentionAutocomplete(root, ta, members);

  const toggleBtn = root.querySelector<HTMLElement>(`#${prefix}-toggle-preview`);
  const toggles = [...(options.previewButtons ?? [])];
  if (toggleBtn) toggles.push(toggleBtn);
  const setPreview = (show: boolean) => {
    if (!previewEl) return;
    previewMode = show;
    previewEl.innerHTML = show ? renderMarkdown(ta.value || '（内容なし）', { diagrams: true }) : '';
    ta.style.display = show ? 'none' : 'block';
    previewEl.style.display = show ? 'block' : 'none';
    for (const button of toggles) button.textContent = show ? '編集に戻る' : 'プレビュー';
  };
  for (const button of toggles) {
    button.onclick = () => {
      setPreview(!previewMode);
      if (!previewMode) ta.focus();
    };
  }

  const showDiagramPreview = options.showDiagramPreview ?? (() => setPreview(true));

  const handleFilesInsert = async (files: File[]) => {
    for (const file of files) {
      try {
        const att = await uploadEditorFile(file, {
          projectKey,
          issueId: options.issueId || null,
          wikiId: options.wikiId || null,
        });
        if (!att) continue;
        const url = `/api/attachments/${att.id}/download`;
        insertMarkdownSyntax(ta, isEmbeddedFile(file) ? `\n![${att.filename}](${url})\n` : `\n[${att.filename}](${url})\n`);
        toast(`${att.filename} をアップロードしました`);
        if (options.onUploaded) options.onUploaded(att);
      } catch (err) {
        toast((err as Error).message, 'error');
      }
    }
  };

  ta.addEventListener('paste', (e: ClipboardEvent) => {
    const items = [...(e.clipboardData?.items || [])];
    const mediaFiles = items
      .filter((it: DataTransferItem) => it.kind === 'file')
      .map((it: DataTransferItem) => it.getAsFile())
      .filter((file): file is File => file !== null && isEmbeddedFile(file));
    if (mediaFiles.length > 0 && projectKey) {
      e.preventDefault();
      void handleFilesInsert(mediaFiles);
    }
  });

  root.addEventListener('dragover', (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
      root.classList.add('drop-active');
    }
  });
  root.addEventListener('dragleave', () => root.classList.remove('drop-active'));
  root.addEventListener('drop', (e: DragEvent) => {
    root.classList.remove('drop-active');
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length > 0 && projectKey) {
      e.preventDefault();
      void handleFilesInsert(files);
    }
  });

  const fileIn = root.querySelector<HTMLInputElement>(`#${prefix}-inline-upload`);
  if (fileIn) {
    fileIn.onchange = async () => {
      const files = [...(fileIn.files || [])];
      if (files.length > 0) await handleFilesInsert(files);
      fileIn.value = '';
    };
  }

  root.querySelectorAll<HTMLElement>('[data-md-act]').forEach((btn) => {
    btn.onclick = () => {
      if (previewMode) setPreview(false);
      const act = btn.dataset.mdAct!;
      if (act === 'image') fileIn?.click();
      else if (act === 'mention') mentionCtrl.openPicker();
      else if (act === 'diagram' && state.diagramsEnabled) {
        const { value, selectionStart: start, selectionEnd: end } = ta;
        void import('./diagrams/picker.ts')
          .then(({ openDiagramPicker, selectedTopLevelMermaid }) => {
            if (!ta.isConnected) return;
            const source = selectedTopLevelMermaid(value, start, end);
            openDiagramPicker(
              projectKey,
              prefix === 'cm',
              (markdown) => {
                if (!ta.isConnected) return;
                insertMarkdownSyntax(ta, markdown);
                showDiagramPreview();
              },
              source
                ? {
                    source,
                    apply(markdown, replace) {
                      if (!ta.isConnected || value !== ta.value) return false;
                      const link = '\n\n' + markdown + '\n\n';
                      ta.setRangeText(link, replace ? start : end, end, 'end');
                      ta.dispatchEvent(new Event('input', { bubbles: true }));
                      showDiagramPreview();
                      return true;
                    },
                  }
                : undefined
            );
          })
          .catch((e: unknown) => toast(e instanceof Error ? e.message : '図の一覧を開けません', 'error'));
      } else {
        const pair = MD_ACTIONS[act];
        if (pair) insertMarkdownSyntax(ta, pair[0], pair[1]);
      }
    };
  });

  const aiBtn = root.querySelector<HTMLElement>(`#${prefix}-ai-review-btn`);
  if (aiBtn) {
    aiBtn.onclick = async () => {
      if (previewMode) setPreview(false);
      const { runAiReview } = await loadAiPanel();
      await runAiReview(ta, AI_REVIEW_TARGETS[prefix] || 'comment');
    };
  }
}
