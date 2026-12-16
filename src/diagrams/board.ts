import { api, esc, formatDateTime, state, toast } from '../api.ts';
import { icon } from '../icons.ts';
import { diagramsPath, type DiagramInfo } from './client.ts';
import { openDiagramPanel } from './dialog.ts';
import { diagramTemplates } from '../../spec/diagrams/templates.ts';
import { templateCard } from './template-library.ts';
import './board.css';

const formats = { scene: '標準図', drawio: 'draw.io', mermaid: 'Mermaid' };

export function diagramScope(diagram: DiagramInfo): string {
  if (diagram.kind === 'personal') return '自分のみ';
  if (diagram.kind === 'team') return 'チーム共有';
  const project = state.projects.find((project) => project.id === diagram.project_id);
  return project ? String(project.name) : 'プロジェクト共有';
}

export function diagramBoard(project?: { id: number; name: string }): string {
  const choices = state.projects.filter((item) => item.my_role !== 'guest' && !item.archived);
  const canCreate = !state.user?.link && state.user?.role !== 'guest' && (!project || choices.some((item) => item.id === project.id));
  const destination = project
    ? `<span class="diagram-destination">${icon('users')}${esc(project.name)} に保存</span>`
    : `<label class="diagram-destination">新しい図の保存先<select class="form-control" name="destination">
        <option value="">個人用（自分のみ）</option>
        ${choices.map((item) => `<option value="${esc(item.id)}">${esc(item.name)} に共有</option>`).join('')}
      </select></label>`;
  return `<section class="diagrams-page diagram-board">
    <aside class="diagram-sidebar">
      <h1>${icon('diagram', 22)}作図ボード</h1>
      <section class="diagram-create" aria-label="新しい図を作成" ${canCreate ? '' : 'hidden'}>
        ${destination}
        <button type="button" class="btn btn-primary" name="new">${icon('plus')}新しい図を作成</button>
        <button type="button" class="btn" data-ai-diagram>${document.body.dataset.ai === 'on' ? icon('sparkle') + 'AIで作図' : icon('diagram') + 'テキストから作図'}</button>
        <button type="button" class="btn" data-new-room hidden>${icon('users')}共同編集で作成</button>
        <button type="button" class="btn" data-import title="JSON・draw.io・Mermaid に対応">${icon('upload')}ファイルを開く</button>
        <a class="diagram-connect" href="/connect" data-nav="/connect">${icon('link', 15)}外部AIを接続（MCP）</a>
        <input type="file" id="diagram-open-file" hidden accept=".json,.drawio,.xml,.mmd,.mermaid">
      </section>
      <nav aria-label="図の絞り込み">
        <button type="button" data-scope="all" aria-pressed="true">${icon('grid')}すべての図</button>
        <button type="button" data-scope="mine" aria-pressed="false">${icon('user')}自分の図</button>
        <button type="button" data-scope="archived" aria-pressed="false">${icon('trash')}ゴミ箱</button>
      </nav>
      ${
        project || !state.projects.length
          ? ''
          : `<div class="diagram-projects"><h2>プロジェクト</h2>${state.projects
              .map((item) => {
                const href = '/projects/' + encodeURIComponent(item.project_key) + '/diagrams';
                return `<a href="${esc(href)}" data-nav="${esc(href)}">${icon('folder')}${esc(item.name)}</a>`;
              })
              .join('')}</div>`
      }
    </aside>
    <div class="diagram-board-main">
      <section class="diagram-featured" ${canCreate ? '' : 'hidden'}>
        <header><h2>テンプレートから作成</h2><button type="button" data-templates>すべて見る<span>（${diagramTemplates.length}）</span>${icon('chevronRight', 14)}</button></header>
        <div class="diagram-templates">${diagramTemplates.slice(0, 5).map(templateCard).join('')}</div>
      </section>
      <section aria-label="保存した図">
        <header class="diagram-library"><h2 data-scope-title>すべての図</h2>
          ${project ? '' : '<details class="diagram-menu" data-diagram-updates><summary class="btn">' + icon('bell') + '購読中の更新</summary><div class="diagram-menu-panel" data-update-list aria-live="polite"></div></details>'}
        </header>
        <p data-trash-hint hidden>削除した図と、以前アーカイブした図が入ります。復元すると元の保存先で再び開けます。</p>
        <form class="diagram-filters">
          <label class="diagram-search">${icon('search')}<input class="form-control" aria-label="図の名前で検索" name="q" type="search" placeholder="図の名前で検索" maxlength="120"></label>
          <button class="btn" type="submit">検索</button>
          <select class="form-control" aria-label="図の形式" name="format"><option value="">すべての形式</option>${Object.entries(formats)
            .map(([key, label]) => `<option value="${key}">${label}</option>`)
            .join('')}</select>
          <div role="group" aria-label="表示方法" class="diagram-layout">
            <button type="button" data-layout="grid" title="カード表示" aria-label="カード表示" aria-pressed="true">${icon('grid', 17)}</button>
            <button type="button" data-layout="rows" title="リスト表示" aria-label="リスト表示" aria-pressed="false">${icon('menu', 17)}</button>
          </div>
        </form>
        <div class="diagram-list" data-layout="grid" aria-live="polite"><p>読み込み中…</p></div>
      </section>
    </div>
  </section>`;
}

export function diagramRow(item: DiagramInfo, href: string): HTMLElement {
  const row = document.createElement('article');
  row.className = 'diagram-list-row';
  if (item.head && !item.archived_at) row.dataset.tasklogDiagramSrc = href + '?view=embed&rev=' + item.head;
  const canEdit = item.can_edit && !item.archived_at && item.format === 'scene';
  const archiveAction = item.archived_at ? '復元' : '削除';
  row.innerHTML = `<a class="diagram-open" href="${esc(href)}" data-nav="${esc(href)}" aria-label="${esc(item.title)}">
    ${icon('diagram', 28)}
    <span class="diagram-row-info"><strong>${esc(item.title)}</strong>
      <span>${icon(item.kind === 'personal' ? 'lock' : 'users', 13)} ${esc(diagramScope(item))} · ${formats[item.format]} · ${item.head ? '第' + item.head + '版' : '未保存'}</span>
    </span></a>
    <span class="diagram-row-update">${item.write_mode === 'room' ? '<span>' + icon('users', 14) + '共同編集</span>' : ''}
      <time datetime="${esc(item.updated_at)}">${esc(formatDateTime(item.updated_at).slice(0, 16))} 更新</time></span>
    <div class="diagram-row-actions" ${canEdit || item.can_manage ? '' : 'hidden'}>
    ${canEdit ? `<a class="btn" href="${esc(href)}/edit" data-nav="${esc(href)}/edit" aria-label="${esc(item.title)}を編集">${icon('edit', 14)}編集</a>` : ''}
    ${item.can_manage ? `<button type="button" class="btn" data-archive aria-label="${esc(item.title)}を${archiveAction}">${icon(item.archived_at ? 'undo' : 'trash', 14)}${archiveAction}</button>` : ''}
    </div>`;
  return row;
}

export function dismissDiagramMenus(host: HTMLElement, signal: AbortSignal): void {
  for (const menu of host.querySelectorAll<HTMLDetailsElement>('.diagram-menu')) {
    const summary = menu.querySelector('summary')!;
    menu.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape' || !menu.open) return;
        menu.open = false;
        summary.focus();
      },
      { signal }
    );
    menu.addEventListener(
      'click',
      (event) => {
        if (!menu.hasAttribute('data-diagram-updates') && event.target instanceof Element && event.target.closest('button, a'))
          menu.open = false;
      },
      { signal }
    );
    const outside = (event: Event) => {
      if (menu.open && !menu.contains(event.target as Node)) menu.open = false;
    };
    document.addEventListener('pointerdown', outside, { signal });
    document.addEventListener('focusin', outside, { signal });
  }
}

export function confirmDiagramRemoval(item: DiagramInfo, signal: AbortSignal, onChanged: () => void) {
  const removing = !item.archived_at;
  const shared = item.kind === 'project' || item.kind === 'team';
  const verb = removing ? '削除' : '復元';
  const note = removing
    ? (shared ? '共有相手もこの図を開けなくなります。' : '') + '後から「ゴミ箱」で復元できます。'
    : shared
      ? '元の共有先で再び閲覧できるようになります。'
      : '元の保存先に戻します。';
  openDiagramPanel('図を' + verb + 'しますか？', signal, (panel, close, dialog) => {
    panel.innerHTML = `<div class="diagram-removal"><strong>${esc(item.title)}</strong>
      <p>${note}</p><p role="alert" hidden></p>
      <div class="diagrams-bar"><button type="button" class="btn" data-cancel>キャンセル</button>
      <button type="button" class="btn ${removing ? 'btn-danger' : 'btn-primary'}" data-confirm>${icon(removing ? 'trash' : 'undo')}${removing ? 'ゴミ箱に移動' : '復元する'}</button></div></div>`;
    const cancel = panel.querySelector<HTMLButtonElement>('[data-cancel]')!;
    const confirm = panel.querySelector<HTMLButtonElement>('[data-confirm]')!;
    const error = panel.querySelector<HTMLElement>('[role=alert]')!;
    cancel.onclick = close;
    cancel.focus();
    const request = crypto.randomUUID();
    const leftPage = () => signal.aborted;
    confirm.onclick = async () => {
      if (confirm.disabled || leftPage()) return;
      error.hidden = true;
      cancel.disabled = confirm.disabled = true;
      confirm.textContent = verb + '中…';
      try {
        await api(diagramsPath(item.id), {
          method: 'PATCH',
          headers: { 'Idempotency-Key': request },
          body: { archived: removing, expected_updated_at: item.updated_at, base_rev: item.head, epoch: item.epoch },
        });
        if (signal.aborted) return;
        if (dialog.isConnected && dialog.open) close();
        toast(removing ? '図をゴミ箱に移動しました' : '図を復元しました');
        onChanged();
      } catch (err) {
        if (signal.aborted) return;
        const conflict = err instanceof Error && 'status' in err && err.status === 409;
        const message = conflict
          ? '図が更新されました。再読み込みしてからもう一度お試しください。'
          : err instanceof Error
            ? err.message
            : '図を' + verb + 'できませんでした。';
        if (!dialog.isConnected || !dialog.open) {
          toast(message, 'error');
          return;
        }
        error.textContent = message;
        error.hidden = false;
        cancel.disabled = false;
        confirm.disabled = conflict;
        confirm.textContent = removing ? 'ゴミ箱に移動' : '復元する';
      }
    };
  });
}
