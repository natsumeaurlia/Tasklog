import { BUILD } from '../spec/build.ts';
import type { UpdateJob } from '../spec/updates.ts';
import { api, copyText, esc, state } from './api.ts';

const settings = '/org?section=updates';
const endpoint = '/api/org/updates';
// A route may replace its sidebar while the once-per-version claim is still in flight.
let pendingNotice: { key: string; claim: Promise<unknown> } | undefined;
function addExpandButton(row: HTMLElement) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'update-expand';
  button.setAttribute('aria-label', '更新候補を表示');
  button.title = '更新候補を表示';
  button.textContent = '↑';
  button.onclick = () => document.getElementById('sidebar-collapse-btn')?.click();
  row.append(button);
}
const labels = {
  queued: '受付中',
  checking: '準備中',
  switching: '反映中',
  verifying: '動作確認中',
  unknown: '確認中',
  done: '更新済み',
  failed: '更新失敗',
  restored: '元の版に復旧',
};
const reasons: Record<string, string> = {
  install: '登録済みの環境と稼働版が一致しません。',
  expired: '確認期限が切れています。次の確認をお待ちください。',
  manual: 'この版は手動で更新してください。',
  check: '配布物または配備先を確認できませんでした。',
  timeout: '更新処理が時間内に完了しませんでした。配信先と履歴を照合してください。',
  offline: '更新専用 Worker の稼働を確認できません。',
  permission: '申請期限または実行権限を確認できませんでした。',
  migrate: 'データベースの移行を完了できませんでした。D1 の適用状況と配信先を確認してください。',
  verify: '更新後の動作を確認できませんでした。',
  blocked: 'この候補は再実行できません。履歴を確認してください。',
};
interface Snapshot {
  build: typeof BUILD;
  history: UpdateJob[];
  candidate: { id: string; version: string; seen: boolean } | null;
  checkedAt: number | null;
  reason: string | null;
}
function versionText(build: typeof BUILD | null) {
  return build ? `v${build.version} · ${build.buildId} (${build.distribution})` : '不明';
}
export function versionMenu() {
  return `<div class="dropdown-divider"></div>
    <button type="button" class="dropdown-item version-copy" title="バージョン情報をコピー">
      Tasklog v${esc(BUILD.version)} · ${esc(BUILD.buildId.slice(0, 7))} <span>コピー</span>
    </button>
    ${state.canUpdate ? `<a class="dropdown-item" href="${settings}" data-nav="${settings}">バージョンと更新</a>` : ''}`;
}

export function bindVersionMenu(menu: HTMLElement) {
  menu.querySelector<HTMLButtonElement>('.version-copy')!.onclick = () => {
    void copyText(`Tasklog\n画面 ${versionText(BUILD)}\nサーバー ${versionText(state.serverBuild)}`, 'バージョン情報をコピーしました');
  };
  void api('/api/health')
    .then(({ build }) => {
      if (!build) return;
      state.serverBuild = build;
      const version = document.querySelector('#sidebar-version > :is(a, span):first-child');
      if (version) version.textContent = 'v' + build.version;
      if (build.buildId !== BUILD.buildId && menu.isConnected) {
        const hint = document.createElement('div');
        hint.className = 'version-hint';
        hint.textContent = `サーバーは v${build.version} です。入力を保存してから再読み込みしてください。`;
        menu.querySelector('.version-copy')?.after(hint);
      }
    })
    .catch(() => {
      menu.querySelector('.version-copy')?.setAttribute('title', '最新のサーバー版を確認できませんでした。前回の確認結果をコピーします');
    });
}

function details({ history, candidate, checkedAt, reason, build }: Snapshot) {
  const when = (seconds: number) => new Date(seconds * 1000).toLocaleString('ja-JP');
  const notes = candidate
    ? `<p><a target="_blank" rel="noopener noreferrer" href="https://github.com/natsumeaurlia/Tasklog/releases/tag/v${esc(candidate.version)}">v${esc(candidate.version)} の変更点</a></p>`
    : '';
  return `<section class="card update-details">
    <h2>バージョンと更新</h2>
    <p>稼働中　${esc(versionText(build))}</p>
    <p>最終確認　${checkedAt ? when(checkedAt) : '未確認'}</p>
    <p>更新はこの環境の全プロジェクトに適用されます。開始後は画面を閉じても処理が続きます。</p>
    ${notes}${reason ? `<p>${esc(reasons[reason] ?? '確認できませんでした。')}</p>` : ''}
    <div data-action aria-live="polite"></div>
    <h3>更新履歴</h3>${history.map((job) => `<p>${when(job.created_at)}　v${esc(job.target_version)}　${esc(labels[job.status])} ${esc(reasons[job.reason ?? ''] ?? '')}</p>`).join('') || '履歴はありません'}
  </section>`;
}

export function showUpdates(root: HTMLElement, full = false) {
  const viewer = state.user?.id;
  let watching: string | undefined;
  let polls = 0;
  function paintVersion() {
    const version = esc('v' + (state.serverBuild?.version ?? BUILD.version));
    root.innerHTML = state.canUpdate
      ? `<a href="${settings}" data-nav="${settings}" title="バージョンと更新">${version}</a>`
      : `<span>${version}</span>`;
  }
  if (!full) paintVersion();
  if (!state.canUpdate) return;

  function schedule(row: HTMLElement, unknown = false) {
    // Keep checking past the 20-minute Worker timeout and the following Cron tick.
    if (!unknown && ++polls <= 64) {
      setTimeout(refresh, Math.min(polls * 5000, 30000));
      return;
    }
    row.innerHTML = (unknown ? labels.unknown + ' ' : '') + '<button type="button" class="update-patch">再取得</button>';
    row.querySelector('button')!.onclick = () => {
      polls = 0;
      void refresh();
    };
  }
  async function offer(row: HTMLElement, candidate: NonNullable<Snapshot['candidate']>) {
    if (!full) {
      const key = JSON.stringify([viewer, candidate.id]);
      if (candidate.seen && pendingNotice?.key !== key) return;
      const defer = () => {
        if (root.closest('.collapsed')) {
          addExpandButton(row);
          return true;
        }
        const rect = root.getBoundingClientRect();
        if (!document.hidden && rect.top < window.innerHeight && rect.bottom > 0) return false;
        setTimeout(() => {
          if (row.isConnected && state.user?.id === viewer) void offer(row, candidate).catch(() => row.remove());
        }, 1000);
        return true;
      };
      if (defer()) return;
      if (pendingNotice?.key !== key)
        pendingNotice = { key, claim: api(endpoint + '/notice', { method: 'POST', body: { candidateId: candidate.id } }) };
      const notice = pendingNotice;
      try {
        const claim = await notice.claim;
        if (pendingNotice !== notice) return;
        if (claim && (!row.isConnected || state.user?.id !== viewer || defer())) return;
        pendingNotice = undefined;
        if (!claim) return;
      } catch (err) {
        if (pendingNotice === notice) pendingNotice = undefined;
        throw err;
      }
    }
    const target = esc(candidate.version);
    const label = `Tasklog 全体を v${target} に更新`;
    row.innerHTML =
      `<button type="button" class="${full ? 'btn btn-primary' : 'update-patch'}" title="${label}" aria-label="${label}">↑ v${target} に更新</button>` +
      (full ? '' : '<button type="button" class="update-dismiss" title="あとで" aria-label="あとで">×</button>');
    if (!full) addExpandButton(row);
    const close = row.querySelector<HTMLButtonElement>('.update-dismiss');
    if (close) close.onclick = () => row.remove();
    row.querySelector('button')!.onclick = async () => {
      row.textContent = '受付中';
      try {
        const receipt = await api(endpoint + '/apply', { method: 'POST', body: { candidateId: candidate.id } });
        watching = receipt.jobId;
        await refresh();
      } catch (err) {
        row.textContent = err instanceof Error && 'status' in err ? err.message : '設定で状況を確認してください';
        schedule(row);
      }
    };
  }
  async function refresh() {
    if (!document.contains(root)) return;
    try {
      const data: Snapshot = await api(endpoint);
      if (!root.isConnected || state.user?.id !== viewer) return;
      state.serverBuild = data.build;
      if (full) root.innerHTML = details(data);
      else paintVersion();
      const row = full ? root.querySelector<HTMLElement>('[data-action]')! : document.createElement('span');
      if (!full) root.append(row);
      const job = data.history.at(0);
      if (job && !['done', 'failed', 'restored'].includes(job.status)) {
        watching = job.id;
        row.textContent = labels[job.status];
        schedule(row, job.status === 'unknown');
      } else if (job && watching === job.id) row.textContent = labels[job.status];
      else if (data.candidate) await offer(row, data.candidate);
      else if (full && !data.reason) row.textContent = '適用できる更新はありません';
    } catch (err) {
      if (full || watching) root.textContent = err instanceof Error && 'status' in err ? err.message : '更新状況を確認できませんでした';
      if (watching) schedule(root);
    }
  }
  void refresh();
}
