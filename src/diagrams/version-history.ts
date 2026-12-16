import { api, esc, formatDateTime, icon, navigate } from '../api.ts';
import { parseScene, type Scene } from '../../spec/diagrams/scene.ts';
import { diagramsPath, loadOriginal, readDiagram, type DiagramDetail, type RevisionEntry } from './client.ts';
import { openDiagramPanel } from './dialog.ts';
import { sceneChanges } from './view-modes.ts';

const purposes: Record<string, string> = {
  manual: '手動保存',
  auto: '自動保存',
  review: 'レビュー',
  restore: '復元',
  import: 'インポート',
};

function describeChanges(old: Scene, fresh: Scene) {
  const { summary, changes } = sceneChanges(old, fresh);
  if (!changes.size) return '<p>図形の追加・削除・位置・文言・スタイルに変更はありません。</p>';
  const names = new Map<string, string>();
  for (const scene of [old, fresh])
    for (const page of scene.pages)
      for (const shape of page.elements) {
        const text = 'text' in shape ? shape.text : shape.kind === 'image' ? shape.alt : '';
        names.set(shape.id, page.name + ' · ' + (text?.trim() || '図形'));
      }
  return `<details class="diagram-change-summary"><summary>図全体の変更　${esc(summary)}</summary>
    <ul>${[...changes].map(([id, labels]) => `<li>${esc(names.get(id))}　<strong>${labels.join('・')}</strong></li>`).join('')}</ul></details>`;
}

export function openDiagramHistory(detail: DiagramDetail, pageId: string | undefined, signal: AbortSignal, compareFirst = false) {
  const { diagram, revision, capabilities } = detail;
  const path = diagramsPath(diagram.id);
  const href = '/diagrams/' + encodeURIComponent(diagram.id);
  openDiagramPanel('変更履歴', signal, async (panel, close, dialog) => {
    dialog.classList.add('diagram-history');
    const active = () => !signal.aborted && dialog.open && panel.isConnected;
    panel.innerHTML = `<div data-history-panel><p class="diagram-history-intro">過去の版を開いたり、最新版と並べて変更点を確認できます。</p>
      <ol></ol><p role="status">履歴を読み込んでいます…</p>
      <button type="button" class="btn" data-older hidden>さらに前の版を表示</button></div>
      <section data-comparison hidden><button type="button" class="btn" data-back>${icon('chevronLeft')}履歴に戻る</button>
        <div data-result aria-live="polite"></div></section>`;
    const history = panel.querySelector<HTMLElement>('[data-history-panel]')!;
    const list = history.querySelector('ol')!;
    const status = history.querySelector<HTMLElement>('[role=status]')!;
    const older = history.querySelector<HTMLButtonElement>('[data-older]')!;
    const comparison = panel.querySelector<HTMLElement>('[data-comparison]')!;
    const back = comparison.querySelector<HTMLButtonElement>('[data-back]')!;
    const result = comparison.querySelector<HTMLElement>('[data-result]')!;
    let generation = 0;
    let latest = diagram.head;
    let previous: HTMLButtonElement | undefined;
    let before: number | null = null;
    let scroll = 0;
    back.onclick = () => {
      ++generation;
      comparison.hidden = true;
      result.replaceChildren();
      history.hidden = false;
      panel.scrollTop = scroll;
      (previous ?? list.querySelector('a'))?.focus({ preventScroll: true });
    };

    async function compare(rev: number, trigger?: HTMLButtonElement) {
      const request = ++generation;
      const current = () => active() && generation === request;
      previous = trigger;
      scroll = panel.scrollTop;
      history.hidden = true;
      comparison.hidden = false;
      result.innerHTML = '<p role="status">変更点を読み込んでいます…</p>';
      panel.scrollTop = 0;
      back.focus({ preventScroll: true });
      try {
        const versions = await Promise.all([readDiagram(diagram.id, rev), readDiagram(diagram.id)]);
        if (!current()) return;
        const pairs = versions.map((item, index) => {
          const page = item.pages.find((candidate) => candidate.page_id === pageId) ?? item.pages.at(0);
          const url = page?.preview_url;
          const label = '第' + item.revision?.rev + '版' + (index ? '（最新版）' : '');
          return `<figure><figcaption>${label}　${esc(page?.name ?? '')}</figcaption>${url?.startsWith(path + '/revisions/') ? `<img src="${esc(url)}" alt="${label}の図" decoding="async">` : '<p>表示用の画像はありません。</p>'}</figure>`;
        });
        result.innerHTML = `<div class="diagrams-compare">${pairs.join('')}</div>`;
        if (diagram.format === 'scene' && versions.every((item) => item.capabilities.can_read_source && item.revision)) {
          const [old, fresh] = await Promise.all(
            versions.map(async (item) => {
              const response = await loadOriginal(diagram.id, item.revision!, signal);
              return parseScene(await response.json());
            })
          );
          if (current()) result.insertAdjacentHTML('beforeend', describeChanges(old, fresh));
        }
      } catch (err) {
        if (current()) {
          const error = document.createElement('p');
          error.setAttribute('role', 'alert');
          error.textContent = err instanceof Error ? err.message : '版を比較できませんでした。';
          if (!result.querySelector('figure')) result.replaceChildren();
          result.append(error);
        }
      }
    }

    function addRow(item: RevisionEntry) {
      const dest = href + '?rev=' + item.rev;
      const canCompare = item.rev < latest;
      const row = document.createElement('li');
      row.innerHTML = `<div><a href="${esc(dest)}" data-nav="${esc(dest)}">第${item.rev}版を開く</a>
        ${item.rev === latest ? '<span>最新版</span>' : item.rev === revision?.rev ? '<span>表示中</span>' : ''}
        <small>${esc(purposes[item.purpose] ?? item.purpose)} · ${esc(formatDateTime(item.created_at))}</small></div>
        ${
          canCompare
            ? `<div class="diagrams-bar"><button type="button" class="btn" data-compare="${item.rev}">最新版と比較</button>
        ${capabilities.can_manage ? `<button type="button" class="btn" data-restore="${item.rev}">この版を復元</button>` : ''}</div>`
            : ''
        }`;
      list.append(row);
      const button = row.querySelector<HTMLButtonElement>('[data-compare]');
      if (button) button.onclick = () => void compare(item.rev, button);
      const restore = row.querySelector<HTMLButtonElement>('[data-restore]');
      if (restore)
        restore.onclick = async () => {
          if (!window.confirm('第' + item.rev + '版を新しい版として復元します。現在の版は履歴に残ります。')) return;
          restore.disabled = true;
          restore.textContent = '復元中…';
          try {
            await api(path + '/restore', {
              method: 'POST',
              headers: { 'Idempotency-Key': crypto.randomUUID() },
              body: { from_rev: item.rev, base_rev: diagram.head, epoch: diagram.epoch },
            });
            if (!signal.aborted) {
              if (active()) close();
              navigate(href);
            }
          } catch (err) {
            if (!active()) return;
            restore.disabled = false;
            restore.textContent = 'この版を復元';
            const problem = row.querySelector('[role=alert]') ?? document.createElement('p');
            problem.setAttribute('role', 'alert');
            problem.textContent = err instanceof Error ? err.message : '復元できませんでした。';
            row.append(problem);
          }
        };
    }

    async function load() {
      older.disabled = true;
      try {
        const response: { items: RevisionEntry[]; next_before?: number | null } = await api(
          path + '/revisions' + (before ? '?before=' + before : ''),
          { signal }
        );
        if (!active()) return;
        if (!before) latest = Math.max(latest, response.items[0]?.rev ?? 0);
        response.items.forEach(addRow);
        before = response.next_before ?? null;
        older.hidden = !before;
        status.textContent = list.childElementCount ? '' : 'まだ保存された版はありません。';
        if (compareFirst) {
          compareFirst = false;
          const rev = revision && revision.rev < latest ? revision.rev : response.items.find((item) => item.rev < latest)?.rev;
          if (rev) await compare(rev);
        }
      } catch (err) {
        if (!active()) return;
        status.textContent = err instanceof Error ? err.message : '履歴を読み込めませんでした。';
        older.textContent = 'もう一度読み込む';
        older.hidden = false;
      } finally {
        older.disabled = false;
      }
    }
    older.onclick = () => void load();
    await load();
  });
}
