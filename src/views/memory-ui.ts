import '../css/memories.css';
import { api, esc, formatDateShort, openModal, toast, type ApiData, type ApiError } from '../api.ts';

export const KIND_LABELS: Partial<Record<string, string>> = {
  handoff: '引き継ぎ',
  decision: '判断',
  rule: 'ルール',
  exception: '例外',
  observation: '観測',
  denial: '否定・訂正',
};
const STATUS_LABELS: Partial<Record<string, string>> = { proposed: '候補', approved: '承認済み', superseded: '置換済み', revoked: '失効' };
const SCOPE_LABELS: Record<string, string> = {
  personal: '自分だけ',
  org: '社内共通（ゲストを除く全員）',
  project: 'プロジェクトのメンバー',
  internal: 'プロジェクトの社内メンバー（ゲストを除く）',
  bot: 'AI 連携の接続専用',
};

const ORIGINS: Record<string, string> = { source: '出典から自動取り込み', ai: 'AI が抽出した候補' };

const scopeLabel = (m: ApiData) => SCOPE_LABELS[m.is_internal ? 'internal' : m.scope_type];

function wikiSource(m: ApiData) {
  const label = `Wiki「${esc(m.source_wiki_name)}」v${esc(m.source_wiki_version)}`;
  if (!m.project_key) return label;
  const href = `/projects/${esc(m.project_key)}/wiki?page=${encodeURIComponent(m.source_wiki_name)}`;
  return `<a href="${href}" data-nav="${href}">${label}</a>`;
}

function sourceHtml(m: ApiData) {
  const parts = [
    m.source_issue_key &&
      `<a href="/view/${esc(m.source_issue_key)}" data-nav="/view/${esc(m.source_issue_key)}">${esc(m.source_issue_key)}</a>`,
    m.source_wiki_name && wikiSource(m),
    m.source_section && `節「${esc(m.source_section)}」`,
    m.source_document_title && `ドキュメント「${esc(m.source_document_title)}」`,
  ].filter(Boolean);
  const shown: Record<string, unknown> = { issue: m.source_issue_id, wiki: m.source_wiki_id, document: m.source_document_id };
  for (const s of (m.sources ?? []) as ApiData[]) {
    if (shown[s.source_type] === s.source_id) continue;
    const label = esc(s.label ?? '');
    const key = esc(String(s.label).split(' ')[0]);
    const stale = s.stale ? '（更新あり）' : '';
    parts.push(
      (s.source_type === 'issue' || s.source_type === 'comment') && s.label
        ? `<a href="/view/${key}" data-nav="/view/${key}">${label}${s.source_type === 'comment' ? ' のコメント' : ''}</a>${stale}`
        : `${s.source_type === 'wiki' ? 'Wiki' : 'ドキュメント'}「${label}」${stale}`
    );
  }
  const stale = m.wiki_stale ? `<span class="memory-flag">Wiki は v${esc(m.source_wiki_current_version)} に改訂済み</span>` : '';
  return parts.length ? `出典: ${parts.join(' / ')} ${stale}` : '<span class="memory-flag">出典なし</span>';
}

/** One memory with its provenance; management buttons follow the server-computed `m.manage` flag when available. */
export function memoryCard(m: ApiData, manage?: boolean) {
  const canManage = typeof m.manage === 'boolean' ? m.manage : Boolean(manage);
  const period =
    m.effective_from || m.expires_at
      ? `有効期間: ${formatDateShort(m.effective_from) || '-'} から ${formatDateShort(m.expires_at) || '-'}`
      : '';
  const actions = canManage
    ? [
        m.status === 'proposed' &&
          `<button type="button" class="btn btn-xs btn-primary" data-memory-action="approve" data-memory="${m.id}">承認</button>`,
        m.status === 'approved' &&
          `<button type="button" class="btn btn-xs" data-memory-action="revoke" data-memory="${m.id}">失効</button>`,
        m.status === 'approved' &&
          m.scope_type === 'project' &&
          !m.is_internal &&
          `<button type="button" class="btn btn-xs" data-memory-action="promote" data-memory="${m.id}">スペース全体の候補にする</button>`,
        `<button type="button" class="btn btn-xs" data-memory-action="delete" data-memory="${m.id}">削除</button>`,
      ]
    : [];
  return `<article class="memory-card memory-${esc(m.status)} memory-kind-${esc(m.kind)}${m.kind === 'denial' ? ' memory-denial' : ''}">
    <header>
      <span class="memory-kind">${esc(KIND_LABELS[m.kind] ?? m.kind)}</span>
      <strong>${esc(m.title)}</strong>
      <span class="memory-meta">${esc(m.historical ? `過去の版 v${m.version}（現在 v${m.current_version}）` : `${STATUS_LABELS[m.status] ?? m.status} ・ v${m.version}`)}${m.authority === 'candidate' && m.origin !== 'manual' ? ' ・ AI 由来' : ''}${ORIGINS[m.origin] ? ` ・ ${ORIGINS[m.origin]}` : ''}</span>
    </header>
    ${!m.injection_warning ? '' : m.approved_at ? '<p class="memory-flag">指示のように読める記述があります（確認済み）</p>' : '<p class="memory-flag">AI への指示のように読める記述があります。自動では承認されません。内容を確かめてから承認してください。</p>'}
    ${m.privacy_state === 'held' ? '<p class="memory-flag">個人情報や秘密値の可能性があります。内容を確かめてから承認してください。外部へは送られません。</p>' : ''}
    ${m.privacy_state === 'redacted' ? '<small class="memory-redacted-note">個人情報や秘密値を伏せて共有しています。</small>' : ''}
    <p class="memory-body">${esc(m.body)}</p>
    <small>${[m.applies_to && `適用: ${esc(m.applies_to)}`, period && esc(period), `共有先: ${esc(scopeLabel(m))}`].filter(Boolean).join(' ・ ')}</small>
    <small>${sourceHtml(m)}</small>
    ${actions.length ? `<div class="memory-actions">${actions.filter(Boolean).join('')}</div>` : ''}
  </article>`;
}

/** Approve, revoke and delete buttons rendered by `memoryCard` inside `host`. */
export function bindMemoryActions(host: HTMLElement, reload: () => Promise<void>) {
  host.onclick = async (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-memory-action]');
    if (!button) return;
    const { memoryAction: action, memory } = button.dataset;
    if (action === 'delete' && !confirm('このメモリと版の履歴を削除しますか？')) return;
    button.disabled = true;
    const send = (confirmPrivacy = false) =>
      action === 'delete'
        ? api(`/api/memories/${memory}`, { method: 'DELETE' })
        : action === 'promote'
          ? api(`/api/memories/${memory}/promote`, { method: 'POST' })
          : api(`/api/memories/${memory}`, { method: 'PATCH', body: { action, ...(confirmPrivacy ? { confirm_privacy: true } : {}) } });
    try {
      await send().catch((err: ApiError) => {
        if (err.code !== 'PRIVACY_HOLD' || !confirm('個人情報や秘密値の可能性がある内容です。共有してよいことを確かめましたか？'))
          throw err;
        return send(true);
      });
      toast(
        {
          approve: '承認しました。検索の対象になります',
          revoke: '失効させました',
          promote: 'スペース全体の候補にしました。管理者の承認後に共有されます',
        }[action!] ?? '削除しました'
      );
      await reload();
    } catch (err) {
      toast((err as Error).message, 'error');
      button.disabled = false;
    }
  };
}

export interface HandoffSource {
  projectKey: string;
  guest: boolean;
  issue?: { key: string; summary: string };
  wiki?: { id: number; name: string; version: number; internal: boolean };
}

/** 「次回に引き継ぐ」: shows who will see the memory, its source and validity before saving it. */
export function openHandoff(source: HandoffSource, onSaved: () => void) {
  const scopes = [...(source.wiki?.internal ? [] : ['project']), ...(source.guest ? [] : ['internal']), 'personal'];
  const sourceText = source.issue
    ? `${source.issue.key} ${source.issue.summary}`
    : source.wiki
      ? `Wiki「${source.wiki.name}」v${source.wiki.version}`
      : 'なし';
  openModal(
    '次回に引き継ぐ',
    `<form class="memory-form">
      <label class="form-label">タイトル<input class="form-control" name="title" maxlength="200" required></label>
      <label class="form-label">共有する要点<textarea class="form-control" name="body" maxlength="8000" required placeholder="次の担当が知っておくべきこと、決めたこと、確認できていないこと"></textarea></label>
      <div class="memory-form-row">
        <label class="form-label">種類<select class="form-control" name="kind">${Object.entries(KIND_LABELS)
          .map(([value, label]) => `<option value="${value}">${label}</option>`)
          .join('')}</select></label>
        <label class="form-label">共有先<select class="form-control" name="scope">${scopes
          .map((s) => `<option value="${s}">${SCOPE_LABELS[s]}</option>`)
          .join('')}</select></label>
      </div>
      <label class="form-label">適用条件<input class="form-control" name="applies_to" maxlength="500" placeholder="例: 月次の請求処理"></label>
      ${source.wiki ? '<label class="form-label">該当する節<input class="form-control" name="source_section" maxlength="200" placeholder="例: 例外"></label>' : ''}
      <label class="form-label">期限<input class="form-control" type="date" name="expires_at"></label>
      <dl class="memory-preview" aria-live="polite"></dl>
      <p class="memory-form-error" role="alert"></p>
      <div class="memory-actions">
        <button type="button" class="btn" data-cancel>キャンセル</button>
        <button type="submit" class="btn" value="proposed">候補として保存</button>
        ${source.guest ? '' : '<button type="submit" class="btn btn-primary" value="approved">承認して共有</button>'}
      </div>
    </form>`,
    (dialog, close) => {
      const form = dialog.querySelector('form')!;
      const field = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value.trim() ?? '';
      const preview = () => {
        const rows: [string, string][] = [
          ['共有先', SCOPE_LABELS[field('scope')]],
          ['出典', sourceText + (field('source_section') ? ` 節「${field('source_section')}」` : '')],
          ['適用', field('applies_to') || '指定なし'],
          ['期限', field('expires_at') || 'なし'],
        ];
        form.querySelector('.memory-preview')!.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
      };
      preview();
      form.oninput = preview;
      form.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = close;
      form.onsubmit = async (e) => {
        e.preventDefault();
        const status = (e.submitter as HTMLButtonElement | null)?.value || 'proposed';
        const scope = field('scope');
        const buttons = [...form.querySelectorAll<HTMLButtonElement>('button')];
        buttons.forEach((b) => (b.disabled = true));
        try {
          const saved = await api('/api/memories', {
            method: 'POST',
            body: {
              scope_type: scope === 'personal' ? 'personal' : 'project',
              ...(scope === 'personal' ? {} : { project: source.projectKey, is_internal: scope === 'internal' }),
              status,
              title: field('title'),
              body: field('body'),
              kind: field('kind'),
              applies_to: field('applies_to'),
              expires_at: field('expires_at') || undefined,
              source_issue: source.issue?.key,
              source_wiki_id: source.wiki?.id,
              source_wiki_version: source.wiki?.version,
              source_section: field('source_section') || undefined,
            },
          });
          close();
          toast(
            saved.memory.status === 'approved'
              ? `共有メモリに登録しました${saved.privacy?.state === 'redacted' ? '（個人情報や秘密値を伏せました）' : ''}`
              : saved.privacy?.state === 'held'
                ? '個人情報や秘密値の可能性があるため候補として保存しました。内容を確かめて承認してください'
                : '候補として保存しました。承認されると検索の対象になります'
          );
          onSaved();
        } catch (err) {
          form.querySelector('.memory-form-error')!.textContent = (err as Error).message;
          buttons.forEach((b) => (b.disabled = false));
        }
      };
    }
  );
}

/** A card of the memories citing one issue or wiki page; `empty` is shown when there are none, or nothing if not given. */
export async function mountMemories(host: HTMLElement, title: string, query: Record<string, string>, empty = '') {
  const reload = async () => {
    const { memories } = await api('/api/memories?' + new URLSearchParams({ status: 'all', include_expired: 'true', ...query }));
    host.innerHTML =
      memories.length || empty
        ? `<section class="card mb-3 memory-section"><div class="card-header"><span>${esc(title)} (${memories.length})</span></div>
          <div class="memory-list">${memories.length ? memories.map((m: ApiData) => memoryCard(m)).join('') : `<p class="text-sm text-muted">${esc(empty)}</p>`}</div></section>`
        : '';
  };
  bindMemoryActions(host, reload);
  await reload().catch(() => {
    host.innerHTML = '';
  });
  return reload;
}
