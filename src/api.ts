import { asText } from '../spec/values.ts';
import { ICONS, icon } from './icons.ts';

export { ICONS, icon, asText };

/** API payloads are untyped JSON; each view reads the fields its endpoint returns. */
export type ApiData = any;

export interface ApiError extends Error {
  status: number;
  code: string;
  current?: ApiData;
  payload?: ApiData;
}

export interface ApiOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface AppState {
  serverBuild: typeof import('../spec/build.ts').BUILD | null;
  canUpdate: boolean;
  space: ApiData | null;
  user: ApiData | null;
  needsSetup: boolean;
  ssoEnabled: boolean;
  ssoProviderName: string;
  unreadNotifications: number;
  /** Signups waiting for approval; counted for admins only. */
  pendingUsers: number;
  projects: ApiData[];
  users: ApiData[];
  currentProject: ApiData | null;
  projectMeta: ApiData | null;
  sidebarCollapsed: boolean;
  priorities: { id: number; name: string }[];
  resolutions: { id: number; name: string }[];
  themes: { id: string; name: string; sidebar: string; accent: string; header?: string }[];
}

export const state: AppState = {
  serverBuild: null,
  canUpdate: false,
  space: null,
  user: null,
  needsSetup: false,
  ssoEnabled: false,
  ssoProviderName: 'SSO',
  unreadNotifications: 0,
  pendingUsers: 0,
  projects: [],
  users: [],
  currentProject: null,
  projectMeta: null,
  sidebarCollapsed: false,
  priorities: [
    { id: 2, name: '高' },
    { id: 3, name: '中' },
    { id: 4, name: '低' },
  ],
  resolutions: [
    { id: 0, name: '対応済み' },
    { id: 1, name: '対応しない' },
    { id: 2, name: '無効' },
    { id: 3, name: '重複' },
    { id: 4, name: '再現しない' },
  ],
  themes: [
    { id: 'indigo', name: 'インディゴ', sidebar: '#4655c4', accent: '#3341a8', header: '#eef0fa' },
    { id: 'teal', name: 'ティール', sidebar: '#0d9488', accent: '#0f766e', header: '#eef8f6' },
    { id: 'emerald', name: 'エメラルド', sidebar: '#059669', accent: '#047857', header: '#ecfdf5' },
    { id: 'charcoal', name: 'チャコール', sidebar: '#393939', accent: '#393939', header: '#f0f0f0' },
    { id: 'rose', name: 'ローズ', sidebar: '#c97279', accent: '#b0565d' },
    { id: 'navy', name: 'ネイビー', sidebar: '#3f5f82', accent: '#2d4b6c' },
    { id: 'sky', name: 'スカイブルー', sidebar: '#4f9ac7', accent: '#2f7aa8' },
    { id: 'forest', name: 'フォレスト', sidebar: '#437c57', accent: '#326344' },
    { id: 'lavender', name: 'ラベンダー', sidebar: '#7b639b', accent: '#604882' },
    { id: 'warm-orange', name: 'ウォームオレンジ', sidebar: '#d48244', accent: '#b56528' },
  ],
};

/** The signed-in user administers the space: organization settings, users, teams and every project. */
export function isSpaceAdmin(): boolean {
  return state.user?.role === 'admin';
}

/** A share link session, which drags nothing since a drag cannot be hidden like a control. */
export const isShareLink = (): boolean => !!state.user?.link;

/** The signed-in user may change `project`'s settings, members and integrations. */
export function canManageProject(project: ApiData | null | undefined): boolean {
  return project?.my_role === 'admin';
}

/** The notice a screen shows in place of its content when the signed-in user may not use it. */
export function forbiddenHtml(message: string): string {
  return `<div class="card"><div class="empty-state">${esc(message)}</div></div>`;
}

export async function api(path: string, options: ApiOptions = {}): Promise<ApiData> {
  const opts: RequestInit & { headers: Record<string, string> } = {
    method: options.method || 'GET',
    headers: { ...options.headers },
    credentials: 'same-origin',
  };
  if (options.body !== undefined && !(options.body instanceof FormData)) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(options.body);
  } else if (options.body instanceof FormData) {
    opts.body = options.body;
  }

  const res = await fetch(path, opts);
  const ct = res.headers.get('Content-Type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    const message =
      typeof data?.error === 'string' ? data.error : typeof data?.error?.message === 'string' ? data.error.message : `HTTP ${res.status}`;
    const err = new Error(message) as ApiError;
    err.status = res.status;
    err.code = typeof data?.code === 'string' ? data.code : data?.error?.code || '';
    if (data && typeof data === 'object') {
      err.payload = data;
      if ('current' in data) err.current = data.current;
    }
    throw err;
  }
  return data;
}

// The bell and inbox share one order. A late response cannot undo a write or a newer applied count.
let unreadRequest = 0;
let appliedUnread = 0;
let unreadSession = 0;
export const beginUnreadRequest = () => ({ order: ++unreadRequest, session: unreadSession, userId: state.user?.id });
export const isCurrentUnreadSession = (request: ReturnType<typeof beginUnreadRequest>) =>
  request.session === unreadSession && request.userId === state.user?.id;

export function resetUnreadNotifications(count: number) {
  unreadSession++;
  setUnreadNotifications(count);
}

export function setUnreadNotifications(count: number, request = beginUnreadRequest()): boolean {
  if (!isCurrentUnreadSession(request) || request.order < appliedUnread) return false;
  appliedUnread = request.order;
  renderUnreadNotifications(count);
  return true;
}

function renderUnreadNotifications(count: number) {
  state.unreadNotifications = Math.max(0, count);
  const button = document.getElementById('nav-notif-btn');
  if (!button) return;
  const badge = button.querySelector<HTMLElement>('.badge-dot');
  if (!state.unreadNotifications) {
    badge?.remove();
    return;
  }
  const dot = badge ?? document.createElement('span');
  dot.className = 'badge-dot';
  dot.textContent = String(state.unreadNotifications);
  if (!badge) button.appendChild(dot);
}

export function toast(message: string, type = 'success'): void {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.setAttribute('role', 'status');
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

/** Re-renders a view after a mutation without confusing a refresh failure with the mutation itself. */
export async function refreshView(reload: () => Promise<unknown>): Promise<void> {
  try {
    await reload();
  } catch (err) {
    if ((err as Partial<ApiError>).code === 'MFA_SETUP_REQUIRED') throw err;
    const detail = err instanceof Error && err.message ? `（${err.message}）` : '';
    toast(`画面の再読み込みに失敗しました。ページを更新してください${detail}`, 'error');
  }
}

/**
 * Native <dialog> modal (showModal, closedby="any" + Safari fallback).
 */
export function openModal(title: string, bodyHtml: string, onMount?: (dlg: HTMLDialogElement, close: () => void) => void): () => void {
  const root = document.getElementById('modal-root')!;
  const titleId = `dlg-title-${Date.now()}`;
  root.innerHTML = `
    <dialog class="tasklog-dialog" closedby="any" aria-labelledby="${titleId}">
      <div class="modal-header">
        <h1 id="${titleId}">${esc(title)}</h1>
        <button type="button" class="icon-btn" id="modal-close-btn" aria-label="閉じる">${ICONS.close}</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </dialog>
  `;
  const dlg = root.querySelector('dialog')!;
  const close = () => {
    if (dlg.open) dlg.close();
    root.innerHTML = '';
  };
  dlg.addEventListener('close', () => {
    root.innerHTML = '';
  });
  root.querySelector<HTMLElement>('#modal-close-btn')!.onclick = close;

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e: PointerEvent) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dlg.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e);
    });
    dlg.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e)) close();
    });
  }

  dlg.showModal();
  if (onMount) onMount(dlg, close);
  return close;
}

/** Returns `src` only when it is safe to render/open in the image lightbox. */
function safeLightboxSrc(src: string | null | undefined): string {
  const s = String(src || '').trim();
  if (!s) return '';
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  if (/^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(s)) return s;
  return safeHttpUrl(s);
}

export function openImageLightbox(src: string | null | undefined, title = ''): void {
  const root = document.getElementById('modal-root');
  const safeSrc = safeLightboxSrc(src);
  if (!root || !safeSrc) return;
  root.innerHTML = `
    <dialog class="lightbox-dialog" closedby="any" aria-label="画像プレビュー">
      <div class="lightbox-inner">
        <div class="flex justify-between items-center" style="width:100%;color:#fff;gap:12px;">
          <span class="text-sm" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(title || '画像プレビュー')}</span>
          <div class="flex items-center gap-2">
            <a href="${esc(safeSrc)}" target="_blank" rel="noopener" class="btn btn-xs" style="background:#333;color:#fff;border-color:#555;">新しいタブで開く</a>
            <button type="button" class="icon-btn" id="lb-close" style="color:#fff;" aria-label="閉じる">${ICONS.close}</button>
          </div>
        </div>
        <img src="${esc(safeSrc)}" alt="${esc(title)}" />
      </div>
    </dialog>
  `;
  const dlg = root.querySelector('dialog')!;
  const close = () => {
    if (dlg.open) dlg.close();
    root.innerHTML = '';
  };
  dlg.addEventListener('close', () => {
    root.innerHTML = '';
  });
  root.querySelector<HTMLElement>('#lb-close')!.onclick = close;
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) close();
  });
  dlg.showModal();
}

export function esc(str: unknown): string {
  return asText(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Returns `url` only when it uses http(s), preventing `javascript:` / `data:` links from API data. */
export function safeHttpUrl(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const JA_DAYS = ['日', '月', '火', '水', '木', '金', '土'];

function parseDateValue(str: unknown, dateOnly = false): Date | null {
  if (!str) return null;
  if (str instanceof Date) return Number.isNaN(str.getTime()) ? null : str;
  const raw = asText(str);
  if (!raw) return null;
  const s = dateOnly ? raw.slice(0, 10) : raw;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const iso = dateOnly ? raw : s.includes('T') ? s : s.includes(' ') ? s.replace(' ', 'T') + 'Z' : s;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatDateTime(str: unknown): string {
  const d = parseDateValue(str);
  if (!d) return asText(str).replace('T', ' ').replace(/-/g, '/').slice(0, 19);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatDateShort(str: unknown): string {
  if (!str) return '';
  const d = parseDateValue(str, true);
  return d ? `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}` : asText(str).slice(0, 10).replace(/-/g, '/');
}

export function formatDateWithTime(date: unknown, time: unknown): string {
  const day = formatDateShort(date);
  return day && time ? `${day} ${asText(time)}` : day;
}

export function formatMonthDayJa(str: string | null | undefined): string {
  if (!str) return '';
  const d = parseDateValue(str, true);
  return d ? `${d.getMonth() + 1}月${d.getDate()}日` : str;
}

export function formatDateHeaderJa(ymd: string | null | undefined): string {
  if (!ymd) return '';
  const d = parseDateValue(ymd, true);
  return d ? `${d.getFullYear()}年${pad2(d.getMonth() + 1)}月${pad2(d.getDate())}日(${JA_DAYS[d.getDay()]})` : ymd;
}

export function formatRelativeTimeJa(str: unknown): string {
  const d = parseDateValue(str);
  if (!d) return formatDateTime(str);
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return 'たった今';
  if (diffSec <= 89) return '1分前';
  const min = Math.round(diffSec / 60);
  if (min <= 44) return `${Math.max(1, min)}分前`;
  if (min <= 89) return '1時間前';
  const hr = Math.round(diffSec / 3600);
  if (hr <= 21) return `${Math.max(1, hr)}時間前`;
  if (hr <= 35) return '1日前';
  const day = Math.round(diffSec / 86400);
  if (day <= 25) return `${Math.max(1, day)}日前`;
  if (day <= 45) return '1か月前';
  const mon = Math.round(day / 30);
  if (mon <= 10) return `${Math.max(1, mon)}か月前`;
  if (mon <= 17) return '1年前';
  return `${Math.max(1, Math.round(day / 365))}年前`;
}

export function isOverdue(dueDate: unknown, isClosed: unknown): boolean {
  if (!dueDate || isClosed) return false;
  const raw = asText(dueDate);
  if (!raw) return false;
  const now = new Date();
  const today = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  return raw.slice(0, 10) < today;
}

export function flameIconHtml(): string {
  return `<span class="flame-icon" title="期限切れ">${ICONS.flame}</span>`;
}

export function priorityIconHtml(priorityId: number): string {
  if (priorityId === 2) {
    return `<span class="priority-icon priority-2" title="高">${ICONS.arrowUp}</span>`;
  }
  if (priorityId === 4) {
    return `<span class="priority-icon priority-4" title="低">${ICONS.arrowDown}</span>`;
  }
  return `<span class="priority-icon priority-3" title="中">${ICONS.arrowRight}</span>`;
}

export function priorityLabel(priorityId: number): string {
  return priorityId === 2 ? '高' : priorityId === 4 ? '低' : '中';
}

/** Category names of an issue, primary first, joined by `、`; empty when none are set. */
export function categoryNamesHtml(issue: ApiData): string {
  const list: ApiData[] = Array.isArray(issue?.categories) ? issue.categories : issue?.category_name ? [{ name: issue.category_name }] : [];
  return list.map((c) => esc(c.name)).join('<span class="text-muted">、</span>');
}

export function safeColor(color: unknown, fallback = '#4655C4'): string {
  const s = typeof color === 'string' ? color.trim() : '';
  return /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3}|[0-9a-fA-F]{5})?$/.test(s) ? s : fallback;
}

export function avatarHtml(name: string | null | undefined, color = '#4655C4', sizeClass = ''): string {
  const initial = (name || '?').trim().slice(0, 1).toUpperCase();
  return `<span class="avatar ${sizeClass}" style="background:${safeColor(color)}" title="${esc(name || '')}">${esc(initial)}</span>`;
}

/**
 * Copies `text` and says `done`. The clipboard exists only in a secure context (HTTPS or localhost); elsewhere,
 * or when the browser refuses the write, it says that nothing was copied.
 */
export async function copyText(text: string, done: string): Promise<void> {
  try {
    if (!window.isSecureContext) throw new Error('The clipboard needs a secure context');
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch (err) {
    console.error('Clipboard write failed:', err);
    toast('コピーできませんでした。HTTPS で開いているか、ブラウザーのクリップボード権限を確認してください。', 'error');
  }
}

export function activityVerbParts(type: number): { noun: string; label: string; color: string } {
  const map: Partial<Record<number, { noun: string; label: string; color: string }>> = {
    1: { noun: '課題を', label: '追加', color: 'var(--brand-primary)' },
    2: { noun: '課題を', label: '更新', color: 'var(--brand-primary)' },
    3: { noun: '課題に', label: 'コメント', color: 'var(--brand-primary)' },
    4: { noun: '課題を', label: '削除', color: 'var(--brand-primary)' },
    5: { noun: 'Wikiを', label: '追加', color: 'var(--brand-primary)' },
    6: { noun: 'Wikiを', label: '更新', color: 'var(--brand-primary)' },
    8: { noun: 'ファイルを', label: '追加', color: 'var(--brand-primary)' },
    12: { noun: 'Gitへ', label: 'プッシュ', color: '#6754b5' },
    18: { noun: 'プルリクエストを', label: '作成', color: '#2da44e' },
    19: { noun: 'プルリクエストを', label: '更新', color: '#8250df' },
  };
  return map[type] || { noun: '課題を', label: '更新', color: 'var(--brand-primary)' };
}

export function optionsHtml(
  items: ApiData[],
  selected: unknown = '',
  getValue: (item: ApiData) => unknown = (item) => item.id,
  getLabel: (item: ApiData) => unknown = (item) => item.name
): string {
  const sel = asText(selected);
  return items
    .map((item) => {
      const val = asText(getValue(item));
      return `<option value="${esc(val)}" ${val === sel ? 'selected' : ''}>${esc(getLabel(item) ?? '')}</option>`;
    })
    .join('');
}

export function toggleAnchoredMenu(e: MouseEvent, html: string, minWidth = '180px'): HTMLElement | null {
  e.stopPropagation();
  const host = (e.currentTarget as HTMLElement).parentElement!;
  const existing = host.querySelector('.dropdown-menu');
  if (existing) {
    existing.remove();
    return null;
  }
  const menu = document.createElement('div');
  menu.className = 'dropdown-menu align-right';
  menu.style.minWidth = minWidth;
  menu.innerHTML = html;
  host.appendChild(menu);
  return menu;
}

export function bindSelectOnClick(root: ParentNode): void {
  root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-select-on-click]').forEach((el) => {
    el.onclick = () => el.select();
  });
}

export function bindStarButtons(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>('[data-star-type]').forEach((btn) => {
    btn.onclick = async (e: MouseEvent) => {
      e.stopPropagation();
      try {
        const res = await api('/api/stars', {
          method: 'POST',
          body: { target_type: btn.dataset.starType, target_id: Number(btn.dataset.starId) },
        });
        btn.classList.add('starred');
        const span = btn.querySelector('span');
        if (span) span.textContent = res.count;
      } catch (err) {
        toast((err as ApiError).message, 'error');
      }
    };
  });
}

let aiPanelPromise: Promise<typeof import('./views/ai-panel.ts')> | null = null;
export function loadAiPanel() {
  return (aiPanelPromise ??= import('./views/ai-panel.ts'));
}
export async function openAiDrawer(presetMessage: string | null | undefined = null): Promise<void> {
  const mod = await loadAiPanel();
  mod.toggleAiDrawer(presetMessage);
}
export async function clearAiIfLoaded(): Promise<void> {
  if (!aiPanelPromise) return;
  const mod = await aiPanelPromise;
  mod.clearAiConversations();
}

export function navigate(path: string): void {
  if (location.pathname + location.search !== path) {
    history.pushState({}, '', path);
  }
  window.dispatchEvent(new CustomEvent('tasklog:navigate'));
}
