import { api, esc, navigate, openModal, state, toast } from '../api.ts';
import { createBlankScene, parseScene, type Scene } from '../../spec/diagrams/scene.ts';
import {
  blobPath,
  cloneDiagram,
  prepareDiagramBlobs,
  commitDiagramRevision,
  diagramsPath,
  listDiagrams,
  loadOriginal,
  readDiagram,
  reserveDiagram,
  revisionUpload,
  saveRoomTitle,
  uploadDiagramBlob,
  uploadDiagramPreviews,
  type DiagramDetail,
  type DiagramInfo,
  type PreviewPage,
} from '../diagrams/client.ts';
import { checkedDraft, removeDraftVersion, sceneDrafts, type DiagramDraft, type StoredDraft } from '../diagrams/drafts.ts';
import { reconcileDraft, showOtherDrafts } from '../diagrams/draft-recovery.ts';
import { modeControls, mountDiagramModes, type ViewerTarget } from '../diagrams/view-modes.ts';
import { openDiagramPanel } from '../diagrams/dialog.ts';
import { mountDiagramVotes, mountVotingSettings } from '../diagrams/votes.ts';
import { openDiagramHistory } from '../diagrams/version-history.ts';
import { icon } from '../icons.ts';
import { isImeComposing } from '../ime.ts';
import { confirmDiagramRemoval, diagramBoard, diagramRow, diagramScope, dismissDiagramMenus } from '../diagrams/board.ts';
import { diagramTemplates, templateById, type TemplateName } from '../../spec/diagrams/templates.ts';
import { openDiagramGenerator } from '../diagrams/ai-dialog.ts';
import { openTemplateLibrary } from '../diagrams/template-library.ts';
import { paintTemplates } from '../diagrams/template-previews.ts';
import { observeDiagramEmbeds } from '../diagrams/embeds.ts';
import '../css/diagrams.css';
import '../diagrams/import.css';

interface Options {
  id?: string;
  edit?: boolean;
  project?: { key: string; id: number; name: string };
  realtime: boolean;
}

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : '操作できませんでした';
}

function diagramHref(id: string): string {
  return '/diagrams/' + encodeURIComponent(id);
}

export function renderDiagrams(host: HTMLElement, options: Options) {
  const life = new AbortController();
  const { signal } = life;
  const stillHere = () => !signal.aborted && host.isConnected;
  const listHref = options.project ? '/projects/' + encodeURIComponent(options.project.key) + '/diagrams' : '/diagrams';
  let opening = 0;
  let beforeLeave: (() => Promise<boolean> | undefined) | undefined;
  let disposeEditor: (() => void) | undefined;

  function displayError(e: unknown): void {
    if (!stillHere()) return;
    host.innerHTML = `<div class="card"><p role="alert">${esc(message(e))}</p><a href="${esc(listHref)}" data-nav="${esc(listHref)}">作図ボードへ</a></div>`;
  }

  async function start(): Promise<void> {
    if (options.id) {
      const id = options.id;
      const search = new URLSearchParams(location.search);
      const rev = Number(search.get('rev'));
      const atRevision = Number.isSafeInteger(rev) && rev > 0 ? rev : undefined;
      let detail = await readDiagram(id, atRevision, search.get('archived') === '1');
      const revision = detail.revision;
      if (
        stillHere() &&
        !detail.diagram.archived_at &&
        detail.capabilities.can_edit &&
        revision?.preview_pending &&
        (atRevision !== undefined || detail.diagram.write_mode === 'single' || revision.room_seq === null)
      ) {
        const generate = async () => {
          const { finishRevisionPreview } = await import('../diagrams/revision-preview.ts');
          await finishRevisionPreview(id, revision.rev, revision.room_seq ?? null, signal);
          if (!options.edit && stillHere()) detail = await readDiagram(id, atRevision);
        };
        const rendered = generate().catch(() => {
          if (stillHere()) toast('原本は保存されています。表示用画像を作成できなかったため、再読み込みしてください。', 'error');
        });
        if (!options.edit) {
          host.innerHTML = '<p role="status">保存済みの図から表示用画像を作成しています。</p>';
          await rendered;
        }
      }
      const pinnedAnchor = search.get('anchor');
      let target: ViewerTarget | undefined;
      if (pinnedAnchor && !options.edit && !detail.diagram.archived_at && detail.revision) {
        const resolved: { items: ViewerTarget[] } = await api('/api/diagrams/resolve', {
          method: 'POST',
          body: { items: [{ id, anchor_id: pinnedAnchor, rev: detail.revision.rev }] },
        });
        target = resolved.items.at(0);
        if (target?.page_id) search.set('page', target.page_id);
      }
      if (!stillHere()) return;
      if (
        options.edit &&
        atRevision === undefined &&
        !detail.diagram.archived_at &&
        detail.capabilities.can_edit &&
        detail.diagram.format === 'scene'
      ) {
        const original = detail.revision ? await loadOriginal(id, detail.revision, signal) : null;
        const scene = original ? parseScene(await original.json()) : createBlankScene();
        if (stillHere()) await mountEditor(scene, detail);
      } else {
        showDetail(detail, search, target);
      }
      return;
    }
    await showList();
  }

  async function showList(): Promise<void> {
    host.innerHTML = diagramBoard(options.project);
    dismissDiagramMenus(host, signal);
    const updates = host.querySelector<HTMLDetailsElement>('[data-diagram-updates]');
    if (updates) {
      const list = updates.querySelector<HTMLElement>('[data-update-list]')!;
      let active: AbortController | undefined;
      async function readUpdates() {
        active?.abort();
        const controller = new AbortController();
        active = controller;
        list.innerHTML = '<p>読み込み中…</p>';
        try {
          const response: { items: { id: string; title: string; rev: number; unread: number }[] } = await api('/api/diagrams/updates', {
            signal: controller.signal,
          });
          if (!stillHere() || controller.signal.aborted) return;
          list.replaceChildren();
          if (!response.items.length) {
            list.textContent = '未読の更新はありません。図の詳細から購読できます。';
            return;
          }
          const items = document.createElement('ul');
          for (const item of response.items) {
            const row = document.createElement('li');
            const link = document.createElement('a');
            const href = diagramHref(item.id) + '?rev=' + item.rev;
            link.href = href;
            link.dataset.nav = href;
            link.textContent = item.title + '（未読 ' + item.unread + ' 版）';
            row.append(link, ' ');
            const mark = document.createElement('button');
            mark.type = 'button';
            mark.className = 'btn btn-sm';
            mark.textContent = '版' + item.rev + 'まで既読';
            mark.onclick = () => {
              mark.disabled = true;
              void api(diagramsPath(item.id) + '/subscription', {
                method: 'PATCH',
                headers: { 'Idempotency-Key': crypto.randomUUID() },
                body: { through_rev: item.rev },
              })
                .then(() => {
                  if (stillHere() && updates?.open) return readUpdates();
                })
                .catch((e: unknown) => {
                  if (stillHere()) toast(message(e), 'error');
                })
                .finally(() => {
                  mark.disabled = false;
                });
            };
            row.append(mark);
            items.append(row);
          }
          list.append(items);
        } catch (e) {
          if (stillHere() && !controller.signal.aborted) list.textContent = message(e);
        }
      }
      updates.addEventListener(
        'toggle',
        () => {
          if (updates.open) void readUpdates();
          else active?.abort();
        },
        { signal }
      );
      signal.addEventListener('abort', () => active?.abort(), { once: true });
    }
    const list = host.querySelector<HTMLElement>('.diagram-list')!;
    const form = host.querySelector<HTMLFormElement>('form')!;
    let seq = 0;
    let saveProjectId = options.project?.id;
    let scope = 'all';
    const scopes = host.querySelectorAll<HTMLButtonElement>('[data-scope]');
    for (const button of scopes)
      button.onclick = () => {
        scope = button.dataset.scope!;
        host.querySelector<HTMLElement>('[data-trash-hint]')!.hidden = scope !== 'archived';
        host.querySelector('[data-scope-title]')!.textContent = button.textContent;
        for (const item of scopes) item.setAttribute('aria-pressed', String(button === item));
        void refresh();
      };
    const layouts = host.querySelectorAll<HTMLButtonElement>('button[data-layout]');
    for (const button of layouts)
      button.onclick = () => {
        list.dataset.layout = button.dataset.layout;
        for (const item of layouts) item.setAttribute('aria-pressed', String(item === button));
      };
    const createRoomButton = host.querySelector<HTMLButtonElement>('[data-new-room]')!;
    const destination = host.querySelector<HTMLSelectElement>('select[name="destination"]');
    let roomsEnabled = false;
    function updateRoomButton() {
      createRoomButton.hidden = !roomsEnabled || !saveProjectId;
    }
    if (destination)
      destination.onchange = () => {
        saveProjectId = destination.value ? Number(destination.value) : undefined;
        updateRoomButton();
      };
    createRoomButton.onclick = () => {
      const turn = ++opening;
      createRoomButton.disabled = true;
      void reserveDiagram('無題の共同編集図', 'scene', saveProjectId, true)
        .then((created) => {
          if (turn === opening && stillHere()) navigate(diagramHref(created.id) + '/edit');
        })
        .catch((e: unknown) => {
          if (stillHere()) toast(message(e), 'error');
        })
        .finally(() => {
          createRoomButton.disabled = false;
        });
    };

    function filters() {
      const data = new FormData(form);
      const query = new URLSearchParams();
      const q = data.get('q');
      const format = data.get('format');
      if (typeof q === 'string' && q.trim()) query.set('q', q.trim());
      if (typeof format === 'string' && format) query.set('format', format);
      if (scope === 'archived') query.set('archived', '1');
      if (scope === 'mine') query.set('owner_id', 'me');
      return query;
    }

    async function refresh(query = filters()): Promise<void> {
      const turn = ++seq;
      // A cursor belongs to the request that produced this page, even while the search field is being edited.
      list.querySelector('[data-more]')?.remove();
      const append = query.has('cursor');
      const endpoint = options.project ? '/api/projects/' + encodeURIComponent(options.project.key) + '/diagrams' : '/api/diagrams';
      try {
        const result = await listDiagrams(endpoint, query);
        if (turn !== seq || signal.aborted || !list.isConnected) return;
        if (!append) list.replaceChildren();
        for (const item of result.items) {
          const href = diagramHref(item.id) + (item.archived_at ? '?archived=1' : '');
          const row = diagramRow(item, href);
          const remove = row.querySelector<HTMLButtonElement>('[data-archive]');
          if (remove)
            remove.onclick = () =>
              confirmDiagramRemoval(item, signal, () => {
                if (!row.isConnected) {
                  void refresh();
                  return;
                }
                const adjacent = row.nextElementSibling ?? row.previousElementSibling;
                row.remove();
                if (!list.querySelector('article')) void refresh();
                else adjacent?.querySelector<HTMLElement>('.diagram-open')?.focus({ preventScroll: true });
              });
          list.append(row);
        }
        observeDiagramEmbeds(list);
        roomsEnabled = options.realtime && !!result.rooms_enabled;
        updateRoomButton();
        const more = result.next_cursor;
        if (more) {
          const next = document.createElement('button');
          next.dataset.more = '';
          next.className = 'btn';
          next.type = 'button';
          next.textContent = 'さらに表示';
          next.onclick = () => {
            if (turn !== seq) return;
            const page = new URLSearchParams(query);
            page.set('cursor', more);
            void refresh(page);
          };
          list.append(next);
        }
        if (!list.childElementCount) {
          const filtered = query.has('q') || query.has('format');
          list.innerHTML = filtered
            ? '<p>条件に合う図がありません。<button type="button" class="btn" data-reset>絞り込みを解除</button></p>'
            : scope === 'archived'
              ? '<p>ゴミ箱は空です。</p>'
              : '<p>保存した図がここに表示されます。</p>';
          const reset = list.querySelector<HTMLButtonElement>('[data-reset]');
          if (reset)
            reset.onclick = () => {
              form.reset();
              void refresh();
            };
        }
      } catch (e) {
        if (turn === seq && !signal.aborted) list.textContent = message(e);
      }
    }

    form.onsubmit = (event) => {
      event.preventDefault();
      void refresh();
    };
    form.onchange = (event) => {
      const el = event.target;
      if (el instanceof HTMLSelectElement) void refresh();
    };
    form.querySelector('input[type="search"]')!.addEventListener(
      'search',
      (event) => {
        if (event.target instanceof HTMLInputElement && !event.target.value) void refresh();
      },
      { signal }
    );
    const createBlank = () => {
      void mountEditor(createBlankScene(), undefined, { projectId: saveProjectId }).catch(displayError);
    };
    host.querySelector<HTMLButtonElement>('button[name="new"]')!.onclick = createBlank;
    const generator = host.querySelector<HTMLButtonElement>('[data-ai-diagram]')!;
    const destinationName = () => options.project?.name ?? state.projects.find((p) => p.id === saveProjectId)?.name ?? '個人用（自分のみ）';
    function generateDiagram() {
      if (!stillHere() || host.querySelector('.diagram-create[hidden]')) return;
      openDiagramGenerator(signal, {
        destinations: destination,
        destination: destinationName(),
        onUse(scene, title, projectId) {
          void mountEditor(scene, undefined, { title, projectId: options.project?.id ?? projectId, createNow: true }).catch(displayError);
        },
      });
    }
    generator.onclick = generateDiagram;
    function library(start?: TemplateName, premiumOnly = false) {
      openTemplateLibrary(host, {
        signal,
        start,
        useLabel: 'このテンプレートを使う',
        onBlank: createBlank,
        premiumOnly,
        destinations: destination,
        destination: destinationName(),
        onUse(scene, title, projectId) {
          void mountEditor(scene, undefined, { title: title ?? scene.pages[0].name, projectId: options.project?.id ?? projectId }).catch(
            displayError
          );
        },
      });
    }
    host.querySelector<HTMLButtonElement>('[data-templates]')!.onclick = () => library();
    for (const [key] of diagramTemplates.slice(0, 5)) {
      const button = host.querySelector<HTMLButtonElement>(`[data-template="${key}"]`);
      if (button) button.onclick = () => library(key);
    }
    if (!host.querySelector('.diagram-create[hidden]')) {
      paintTemplates(host);
      const params = new URLSearchParams(location.search);
      const template = templateById(params.get('template') ?? '');
      if (params.get('ai') === '1') generateDiagram();
      else if (template || params.has('templates')) library(template?.[0], params.get('templates') === 'premium');
    }
    const picker = host.querySelector<HTMLInputElement>('#diagram-open-file')!;
    host.querySelector<HTMLButtonElement>('[data-import]')!.onclick = () => picker.click();
    picker.onchange = () => {
      const file = picker.files?.[0];
      if (file) {
        const turn = ++opening;
        void importFile(file, saveProjectId, destinationName(), turn).catch((e: unknown) => {
          if (turn === opening && stillHere()) toast(message(e), 'error');
        });
      }
      picker.value = '';
    };
    await refresh();
  }

  async function importFile(file: File, saveProjectId: number | undefined, destination: string, turn: number): Promise<void> {
    const { importDiagram } = await import('../diagrams/formats/index.ts');
    if (turn !== opening || !stillHere()) return;
    const imported = await importDiagram(file, signal);
    if (turn !== opening || !stillHere()) return;
    const title = file.name.replace(/\.[^.]+$/, '').slice(0, 200) || '取り込んだ図';
    if (imported.format === 'scene') {
      await mountEditor(imported.scene, undefined, { title, projectId: saveProjectId });
      return;
    }
    const detail = document.createElement('section');
    detail.className = 'diagrams-page diagram-import';
    const scope = imported.format;
    const drawio = scope === 'drawio';
    detail.innerHTML = `<a class="diagram-back" href="${esc(listHref)}" data-nav="${esc(listHref)}">${icon('chevronLeft')}作図ボード</a>
      <header class="diagrams-header">
        <div><h1>${esc(title)}</h1>
          <p>${drawio ? 'draw.io' : 'Mermaid'} ・ ${imported.scene.pages.length}ページ ・ 保存先　${esc(destination)}</p>
        </div>
        <div class="diagram-import-actions">
          <div class="diagrams-bar">
            <button class="btn${drawio ? '' : ' btn-primary'}" type="button" data-keep disabled>${icon('file')}${drawio ? '原本だけ保存' : '原本のまま保存'}</button>
            ${drawio ? `<button class="btn btn-primary" type="button" data-convert disabled>${icon('edit')}変換して編集</button>` : ''}
          </div>
          ${drawio ? '<p>変換すると、原本と編集用の標準図を別々に保存します。</p>' : ''}
        </div>
      </header>
      <p role="status" class="diagram-notice"></p>
      <p role="alert"></p>
      <div data-preview></div>`;
    host.replaceChildren(detail);
    const notice = detail.querySelector<HTMLElement>('.diagram-notice')!;
    const error = detail.querySelector<HTMLElement>('[role=alert]')!;
    const preview = detail.querySelector<HTMLElement>('[data-preview]')!;
    const actions = detail.querySelectorAll<HTMLButtonElement>('[data-keep], [data-convert]');
    function enableActions(ready: boolean) {
      for (const button of actions) button.disabled = !ready;
    }
    const reservation = crypto.randomUUID();
    let startImport: (convert: boolean) => Promise<void>;
    if (scope === 'mermaid') {
      const { prepareMermaidSnapshot, publishMermaidSnapshot } = await import('../diagrams/mermaid-share.ts');
      const snapshot = await prepareMermaidSnapshot(imported, preview);
      enableActions(true);
      const saveKey = crypto.randomUUID();
      let diagram: DiagramInfo | undefined;
      startImport = async () => {
        diagram ??= await reserveDiagram(title, 'mermaid', saveProjectId, false, reservation);
        const { id, epoch } = diagram;
        await publishMermaidSnapshot(id, 0, epoch, title, saveKey, snapshot);
        if (stillHere()) navigate(diagramHref(id));
      };
    } else {
      const { drawioReview } = await import('../diagrams/formats/drawio-files.ts');
      if (!stillHere()) return;
      const review = drawioReview(preview, imported, signal, enableActions);
      const copyReservation = crypto.randomUUID();
      let originalId: string | undefined;
      startImport = async (convert) => {
        if (!originalId) {
          const snapshot = review.snapshot();
          const original = await reserveDiagram(title, 'drawio', saveProjectId, false, reservation);
          // A retry after publication must not append a duplicate revision.
          if (!original.head) await snapshot(original);
          originalId = original.id;
        }
        if (!stillHere()) return;
        if (convert) {
          notice.textContent = '原本を保存しました。標準図を作成中…';
          try {
            const copy = await reserveDiagram(title.slice(0, 196) + '（変換）', 'scene', saveProjectId, false, copyReservation);
            if (!copy.head) await review.copyTo(copy);
            if (stillHere()) navigate(diagramHref(copy.id) + '/edit');
          } catch (cause) {
            review.lockOriginal();
            detail.querySelector('[data-keep]')!.textContent = '保存済みの原本を開く';
            throw new Error('原本は保存済みです。標準図の保存を確認できませんでした。' + message(cause), { cause });
          }
        } else navigate(diagramHref(originalId));
        review.release();
      };
    }
    if (!stillHere()) return;
    for (const button of actions) {
      button.onclick = () => {
        const convert = button.hasAttribute('data-convert');
        enableActions(false);
        preview.inert = true;
        button.setAttribute('aria-busy', 'true');
        error.textContent = '';
        notice.classList.add('is-saving');
        notice.textContent = convert ? '原本と標準図を保存中…' : '原本を保存中…';
        void startImport(convert).catch((e: unknown) => {
          if (!stillHere()) return;
          notice.textContent = '';
          notice.classList.remove('is-saving');
          error.textContent = message(e);
          button.removeAttribute('aria-busy');
          preview.inert = false;
          enableActions(true);
        });
      };
    }
  }

  function showDetail(detail: DiagramDetail, params: URLSearchParams, target?: ViewerTarget): void {
    const { diagram, revision, capabilities } = detail;
    const href = diagramHref(diagram.id);
    const requested = params.get('page');
    const page = detail.pages.find((item) => item.page_id === requested) ?? detail.pages.at(0);
    const preview = page?.preview_url;
    const safePreview = !diagram.archived_at && preview && preview.startsWith(diagramsPath(diagram.id) + '/revisions/') ? preview : '';
    const fallback = page?.previous_preview;
    const previousPreview =
      !diagram.archived_at &&
      revision?.preview_pending &&
      fallback &&
      fallback.rev < revision.rev &&
      fallback.url.startsWith(diagramsPath(diagram.id) + '/revisions/' + fallback.rev + '/blobs/')
        ? fallback
        : undefined;
    const shared = (diagram.kind === 'team' || diagram.kind === 'project') && !diagram.archived_at;
    const voteRevision = shared && (diagram.voting_enabled || capabilities.can_manage) ? revision?.rev : undefined;
    const canReplaceDrawio =
      !diagram.archived_at &&
      capabilities.can_edit &&
      capabilities.can_read_source &&
      diagram.format === 'drawio' &&
      revision?.rev === diagram.head &&
      !params.has('rev');
    const noPreview = canReplaceDrawio
      ? '原本にプレビュー画像がありません。「ファイルで新しい版を保存」で、原本と各ページのPNGを選ぶと表示できます。'
      : '表示用画像はまだありません。原本の保存状態は維持されています。';
    const moreActions = [
      !diagram.archived_at && capabilities.can_read_source && revision
        ? `<button type="button" class="btn" data-copy>${icon('copy')}複製</button>
        <button type="button" class="btn" data-download>${icon('download')}原本をダウンロード</button>
        <button type="button" class="btn" data-git-file>${icon('git')}Git用にダウンロード</button>`
        : '',
      safePreview ? `<button type="button" class="btn" data-print>${icon('printer')}印刷・PDFに保存</button>` : '',
      capabilities.can_manage && !diagram.archived_at
        ? `<button type="button" class="btn" data-archive>${icon('trash')}図を削除</button>`
        : '',
    ].join('');
    host.innerHTML = `<section class="diagrams-page diagram-detail">
      <header class="diagrams-header"><div><a class="diagram-back" href="${esc(listHref)}" data-nav="${esc(listHref)}">${icon('chevronLeft')}作図ボード</a>
      <h1>${esc(diagram.title)}</h1><p>${esc(diagramScope(diagram))} · ${revision ? '第' + revision.rev + '版' + (revision.rev < diagram.head ? '・最新版あり' : '') : '未保存'}${diagram.archived_at ? ' · ゴミ箱' : ''}</p></div>
      <div class="diagrams-bar diagram-actions">
      ${diagram.archived_at && capabilities.can_manage ? `<button type="button" class="btn btn-primary" data-archive>${icon('undo')}図を復元</button>` : ''}
      ${!diagram.archived_at && capabilities.can_edit && diagram.format === 'scene' ? `<a class="btn btn-primary" href="${esc(href)}/edit" data-nav="${esc(href)}/edit">${icon('edit')}${revision && revision.rev < diagram.head ? '最新版で編集' : '図を編集'}</a>` : ''}
      ${detail.drawio_editor && capabilities.can_edit && capabilities.can_read_source && diagram.format === 'drawio' && revision && !diagram.archived_at ? `<a class="btn btn-primary" href="${esc(diagramsPath(diagram.id))}/drawio-editor" data-external-editor>${revision.rev < diagram.head ? '最新版を' : ''}draw.ioで編集（外部）</a>` : ''}
      ${canReplaceDrawio ? '<button class="btn" type="button" data-reupload>ファイルで新しい版を保存</button>' : ''}
      ${!diagram.archived_at && capabilities.can_edit && capabilities.can_read_source && diagram.format === 'mermaid' && revision?.rev === diagram.head ? '<button type="button" class="btn btn-primary" data-mermaid-revise>Mermaidの原本を編集</button>' : ''}
      ${!diagram.archived_at ? `<button type="button" class="btn" data-history aria-haspopup="dialog" title="過去の版を開く・比較する">${icon('clock')}変更履歴</button>` : ''}
      ${!diagram.archived_at && revision ? `<button type="button" class="btn" data-subscription title="${detail.seen_rev != null ? 'クリックして購読を解除します' : '作図ボードの「購読中の更新」に表示します'}" aria-pressed="${detail.seen_rev != null}">${icon('bell')}<span>${detail.seen_rev != null ? '購読中' : '更新を購読'}</span></button>` : ''}
      ${capabilities.can_manage && diagram.kind === 'project' && !diagram.archived_at && page && revision ? `<button type="button" class="btn" data-public-crops aria-haspopup="dialog" title="この版の一部を画像にして既存の共有リンクに追加します">${icon('link')}範囲を外部共有</button>` : ''}
      ${moreActions ? `<details class="diagram-menu"><summary class="btn">${icon('dots')}その他</summary><div class="diagram-menu-panel">${moreActions}</div></details>` : ''}
      </div></header>
      <div data-drawio-files></div>
      <nav class="diagrams-pages" aria-label="図のページ" ${diagram.archived_at || detail.pages.length <= 1 ? 'hidden' : ''}>${detail.pages
        .map((item) => {
          const query = new URLSearchParams({ page: item.page_id });
          if (diagram.archived_at) query.set('archived', '1');
          if (revision && (params.has('rev') || revision.rev !== diagram.head)) query.set('rev', String(revision.rev));
          const pageHref = href + '?' + query;
          return `<a class="btn" href="${esc(pageHref)}" data-nav="${esc(pageHref)}" ${item === page ? 'aria-current="page"' : ''}>${esc(item.name)}</a>`;
        })
        .join('')}</nav>
      <p role="status" data-detached hidden></p>
      ${
        !diagram.archived_at
          ? `<div class="diagram-view-toolbar">${modeControls(detail, params)}
      <div class="diagrams-bar">
        ${voteRevision ? `<button type="button" class="btn" data-votes aria-haspopup="dialog" ${diagram.voting_enabled ? '' : 'hidden'}>${icon('checkSquare')}投票</button>` : ''}
        ${shared && capabilities.can_manage ? `<button type="button" class="btn" data-diagram-settings aria-haspopup="dialog" title="この図の投票を設定">${icon('settings')}図の設定</button>` : ''}
        <button type="button" class="btn" data-view-help aria-haspopup="dialog">${icon('help')}使い方</button>
      </div></div>`
          : ''
      }
      <div class="diagram-view-layout">
      <div class="diagram-preview">${
        diagram.archived_at
          ? '<p>この図はゴミ箱にあります。復元すると、図と変更履歴を再び開けます。</p>'
          : safePreview
            ? `<div class="diagram-preview-surface"><img src="${esc(safePreview)}" alt="${esc(page?.name ?? '図')}" decoding="async" /><div data-diagram-overlay></div></div>`
            : previousPreview
              ? `<figure><img src="${esc(previousPreview.url)}" alt="ひとつ前の表示可能な版" decoding="async"><figcaption role="status">最新の版の画像を準備中。表示は版${previousPreview.rev}です。</figcaption></figure>`
              : revision?.preview_pending
                ? '<p role="status">保存済みの版の表示用画像を準備中です。</p>'
                : `<p>${noPreview}</p>`
      }</div>
      <aside data-inspector hidden aria-label="図の情報"></aside></div>
    </section>`;
    dismissDiagramMenus(host, signal);
    const openHistory = (compare = false) => openDiagramHistory(detail, page?.page_id, signal, compare);
    mountDiagramModes(host, detail, params, page, target, signal, () => openHistory(true));
    const historyButton = host.querySelector<HTMLButtonElement>('[data-history]');
    if (historyButton) historyButton.onclick = () => openHistory();
    const action = (selector: string, run: () => Promise<void>) => {
      const button = host.querySelector<HTMLButtonElement>(selector);
      if (button)
        button.onclick = () => {
          button.disabled = true;
          void run()
            .catch((e: unknown) => {
              if (stillHere()) toast(message(e), 'error');
            })
            .finally(() => {
              button.disabled = false;
            });
        };
    };
    const print = host.querySelector<HTMLButtonElement>('[data-print]');
    if (print) print.onclick = () => window.print();
    action('[data-subscription]', async () => {
      const next = detail.seen_rev == null;
      const result: { seen_rev: number | null } = await api(diagramsPath(diagram.id) + '/subscription', {
        method: 'PUT',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: { subscribed: next },
      });
      if (!stillHere()) return;
      detail.seen_rev = result.seen_rev;
      const button = host.querySelector('[data-subscription]')!;
      button.setAttribute('aria-pressed', String(result.seen_rev != null));
      button.querySelector('span')!.textContent = result.seen_rev != null ? '購読中' : '更新を購読';
      button.setAttribute('title', next ? 'クリックして購読を解除します' : '作図ボードの「購読中の更新」に表示します');
      toast(result.seen_rev == null ? '図の更新購読を解除しました' : '作図ボードの「購読中の更新」で確認できます');
    });
    const votes = host.querySelector<HTMLButtonElement>('[data-votes]');
    const settings = host.querySelector<HTMLButtonElement>('[data-diagram-settings]');
    if (settings)
      settings.onclick = () => {
        openDiagramPanel('図の設定', signal, (panel) => mountVotingSettings(panel, diagram, settings, votes, signal));
      };
    if (votes && voteRevision)
      votes.onclick = () => {
        if (!diagram.voting_enabled) return;
        openDiagramPanel('第' + voteRevision + '版への投票', signal, (panel, _close, dialog) => {
          panel.classList.add('diagram-vote-panel');
          const stop = mountDiagramVotes(panel, { id: diagram.id, rev: voteRevision, anchor: 'whole', canEdit: capabilities.can_edit });
          dialog.addEventListener('close', stop, { once: true });
        });
      };
    const share = host.querySelector<HTMLButtonElement>('[data-public-crops]');
    if (share && revision && page)
      share.onclick = () => {
        openDiagramPanel('図の一部を外部共有', signal, async (panel, _close, dialog) => {
          const { mountPublicCrops } = await import('../diagrams/public-crops.ts');
          if (!dialog.open || signal.aborted) return;
          panel.classList.add('diagram-share-panel');
          await mountPublicCrops(panel, diagram.id, revision.rev, page);
        });
      };
    const remove = host.querySelector<HTMLButtonElement>('[data-archive]');
    if (remove) remove.onclick = () => confirmDiagramRemoval(diagram, signal, () => navigate(listHref));
    action('[data-mermaid-revise]', async () => {
      if (
        !revision ||
        revision.rev !== diagram.head ||
        !capabilities.can_edit ||
        !capabilities.can_read_source ||
        diagram.format !== 'mermaid'
      )
        return;
      const original = await loadOriginal(diagram.id, revision, signal);
      const previousSource = await original.text();
      if (!stillHere()) return;
      openModal(
        'Mermaidの原本を編集',
        `<form class="diagram-form"><label>Mermaidの原本 <textarea class="form-control" name="source" rows="8" required maxlength="200000"></textarea></label>
        <button type="submit" class="btn btn-primary">新しい版として保存</button><p role="status"></p><div data-preview></div></form>`,
        (dialog, close) => {
          const form = dialog.querySelector<HTMLFormElement>('form')!;
          const source = form.querySelector<HTMLTextAreaElement>('textarea')!;
          source.value = previousSource;
          const button = form.querySelector<HTMLButtonElement>('button')!;
          const status = form.querySelector<HTMLElement>('[role=status]')!;
          const preview = form.querySelector<HTMLElement>('[data-preview]')!;
          const open = () => stillHere() && dialog.isConnected && dialog.open;
          let attempt: { text: string; key: string; snapshot?: import('../diagrams/mermaid-share.ts').MermaidSnapshot } | undefined;
          form.onsubmit = (event) => {
            event.preventDefault();
            const text = source.value;
            if (button.disabled) return;
            if (text === previousSource) {
              status.textContent = '原本は変更されていません。';
              return;
            }
            if (attempt?.text !== text) attempt = { text, key: crypto.randomUUID() };
            const pending = attempt;
            button.disabled = true;
            status.textContent = '図を検証しています…';
            void (async () => {
              const [{ importDiagram }, { prepareMermaidSnapshot, publishMermaidSnapshot }] = await Promise.all([
                import('../diagrams/formats/index.ts'),
                import('../diagrams/mermaid-share.ts'),
              ]);
              pending.snapshot ??= await prepareMermaidSnapshot(await importDiagram(new File([text], 'diagram.mmd'), signal), preview);
              if (!open()) return;
              const rev = await publishMermaidSnapshot(
                diagram.id,
                revision.rev,
                diagram.epoch,
                diagram.title,
                pending.key,
                pending.snapshot
              );
              if (!open()) return;
              close();
              navigate(href + '?rev=' + rev);
            })()
              .catch((err: unknown) => {
                if (open()) status.textContent = message(err).split('\n')[0];
              })
              .finally(() => {
                button.disabled = false;
              });
          };
        }
      );
    });
    action('[data-reupload]', async () => {
      const panel = host.querySelector<HTMLElement>('[data-drawio-files]')!;
      if (panel.childElementCount) return;
      const { replaceDrawio } = await import('../diagrams/formats/drawio-files.ts');
      if (stillHere()) replaceDrawio(panel, detail, signal, () => navigate(href));
    });
    action('[data-download]', async () => {
      if (!revision) return;
      const response = await loadOriginal(diagram.id, revision, signal);
      const blob = await response.blob();
      if (stillHere()) download(blob, diagram.title + (diagram.format === 'scene' ? '.json' : '.' + diagram.format));
    });
    action('[data-git-file]', async () => {
      if (!revision || !capabilities.can_read_source) return;
      const { diagramGitFile } = await import('../diagrams/git-export.ts');
      if (!stillHere()) return;
      const response = await loadOriginal(diagram.id, revision, signal);
      const { filename, file } = await diagramGitFile(diagram.id, diagram.format, await response.blob());
      if (stillHere()) download(file, filename);
    });
    action('[data-copy]', async () => {
      if (!revision || !capabilities.can_read_source) return;
      const source = revision.rev;
      const {
        items,
        projects,
      }: {
        items: { id: string; kind: string; name: string; can_edit: boolean }[];
        projects?: { id: number; name: string }[];
      } = await api('/api/diagram-spaces?copy_targets=1', { signal });
      if (!stillHere()) return;
      const team = items.filter((item) => item.kind === 'team' && item.can_edit);
      const destinations = [
        { key: 'personal', label: '個人（非公開）', destination: { destination_space_id: 'personal' } },
        ...team.map((space) => ({ key: space.id, label: 'チーム: ' + space.name, destination: { destination_space_id: space.id } })),
        ...(projects ?? []).map((project) => ({
          key: 'project:' + project.id,
          label: 'プロジェクト: ' + project.name,
          destination: { destination_project_id: project.id },
        })),
      ];
      openModal(
        '図を複製',
        `<form class="diagram-form"><p>版${source}の原本・素材をコピーします。元の課題リンク、指摘、購読、共有権限は引き継ぎません。</p>
        <label for="diagram-copy-destination">複製先</label> <select class="form-control" id="diagram-copy-destination" name="destination">${destinations.map((d) => `<option value="${esc(d.key)}">${esc(d.label)}</option>`).join('')}</select>
        <p role="status"></p><button type="submit" class="btn btn-primary">複製する</button></form>`,
        (dialog, close) => {
          const form = dialog.querySelector<HTMLFormElement>('form')!;
          const submit = dialog.querySelector<HTMLButtonElement>('button[type=submit]')!;
          const status = dialog.querySelector('[role=status]')!;
          const copyRequests = new Map<string, string>();
          form.onsubmit = (event) => {
            event.preventDefault();
            if (submit.disabled || !stillHere()) return;
            const selected = destinations.find((d) => d.key === new FormData(form).get('destination'));
            if (!selected) return;
            const request = copyRequests.get(selected.key) ?? crypto.randomUUID();
            copyRequests.set(selected.key, request);
            submit.disabled = true;
            status.textContent = '複製しています…';
            void cloneDiagram(
              diagram.id,
              diagram.title.slice(0, 194) + '（複製）',
              source,
              selected.destination,
              request,
              (copied, total) => {
                status.textContent = `複製しています… ${copied} / ${total} ファイル`;
              },
              signal
            )
              .then((res) => {
                if (!stillHere() || !dialog.isConnected || !dialog.open) return;
                close();
                navigate(diagramHref(res.diagram.id));
              })
              .catch((e: unknown) => {
                if (dialog.isConnected) status.textContent = message(e);
              })
              .finally(() => {
                submit.disabled = false;
              });
          };
        }
      );
    });
  }

  async function mountEditor(
    initial: Scene,
    detail?: DiagramDetail,
    source?: { title?: string; projectId?: number; createNow?: boolean },
    resume?: StoredDraft
  ): Promise<void> {
    const turn = ++opening;
    const defaultTitle = source?.title ?? '無題の図';
    const saveProjectId = source?.projectId;
    disposeEditor?.();
    const { mountDiagramEditor } = await import('../diagrams/editor.ts');
    if (turn !== opening || !stillHere()) return;
    let info: DiagramInfo | undefined = detail?.diagram;
    let base = info?.head ?? 0;
    let local = initial;
    const userId = Number(state.user?.id);
    let drafts = sceneDrafts(userId, info?.id ?? 'new:' + (saveProjectId ?? 'personal'));
    let pending: DiagramDraft['pending'];
    let createKey: string = crypto.randomUUID();
    let createTitle: string | undefined;
    let restored: StoredDraft | undefined;
    let others: StoredDraft[] = [];
    let lastSaveTitle = info?.title ?? defaultTitle;
    let dirty = !detail;
    let locked = false;
    let failed = 0;
    let firstChange = 0;
    let lastChange = firstChange;
    let timer: number | undefined;
    let writing: Promise<void> | undefined;
    let creating: Promise<DiagramInfo> | undefined;
    let clientStore = Promise.resolve();
    let activeEditor = true;
    const editorLive = () => activeEditor && stillHere() && turn === opening && state.user?.id === userId;
    let recoveredTitle: string | undefined;
    const roomMode = info?.write_mode === 'room';
    const memories = new Map<string, Blob>();
    const uploads = new Map<string, Blob>();
    if (!roomMode) {
      try {
        others = await drafts.list();
        // A template, an AI preview or an imported file always wins. Drafts
        // from other tabs and versions remain available by explicit choice.
        const previous = info && !resume ? drafts.previousKey() : undefined;
        let draft = resume ?? others.find((row) => row.key === previous);
        if (draft) {
          draft = checkedDraft(draft);
          const oldKey = draft.key;
          if (info && draft.base < base && draft.pending?.blobs && stillHere() && turn === opening) {
            try {
              draft = await reconcileDraft(draft, info);
            } catch (err) {
              // A conflict or an offline receipt lookup never destroys the local copy.
              console.warn('Could not confirm diagram receipt', err instanceof Error ? err.name : 'Error');
            }
          }
          if (!draft || (draft.base === base && draft.epoch === (info?.epoch ?? 1))) {
            others = others.filter((row) => row.key !== oldKey);
            restored = draft;
          }
        }
        if (restored) {
          local = restored.scene;
          recoveredTitle = restored.title;
          pending = restored.pending;
          createKey = restored.createKey ?? createKey;
          createTitle = restored.createTitle;
          for (const [id, blob] of restored.assets ?? []) uploads.set(id, blob);
          dirty = true;
          firstChange = lastChange = Date.now();
        }
      } catch (e) {
        if (stillHere()) toast(message(e), 'error');
      }
    }
    if (turn !== opening || !stillHere()) return;

    const backHref = info ? diagramHref(info.id) : listHref;
    const destination = info
      ? diagramScope(info)
      : (options.project?.name ?? state.projects.find((p) => p.id === saveProjectId)?.name ?? '自分のみ');
    host.innerHTML = `<section class="diagrams-page diagrams-editor-page">
      <header class="diagram-editor-header">
        <a class="diagram-back" href="${esc(backHref)}" data-nav="${esc(backHref)}">${icon('chevronLeft')}${info ? '図の詳細' : '作図ボード'}</a>
        <label class="diagram-title">図の名前
          <input class="form-control" name="diagram-title" type="text" autocomplete="off" maxlength="200" placeholder="例：公開までの流れ" value="${esc(recoveredTitle ?? lastSaveTitle)}">
        </label>
        <div class="diagrams-bar diagram-editor-actions">
          <details class="diagram-menu">
            <summary class="btn">${icon('download')}書き出し</summary>
            <div class="diagram-menu-panel">
              <button type="button" class="btn" data-png>${icon('image')}このページをPNGで保存</button>
              <button type="button" class="btn" data-json>${icon('file')}図全体をJSONで保存</button>
            </div>
          </details>
          <button type="button" class="btn btn-primary" data-save>${icon('check')}保存</button>
        </div>
      </header>
      <div class="diagram-editor-meta"><span>${icon(roomMode ? 'users' : 'folder', 14)}${esc(destination)}${roomMode ? ' · 共同編集中' : ''}</span>
        <p class="diagram-notice" role="status"></p>
        <span role="status" data-title-status hidden></span></div>
      <div class="diagram-stage" data-editor></div>
      </section>`;
    dismissDiagramMenus(host, signal);
    const input = host.querySelector<HTMLInputElement>('input[name="diagram-title"]')!;
    let titleComposing = false;
    let committedTitle = input.value;
    const msg = host.querySelector<HTMLElement>('.diagram-notice')!;
    const titleStatus = host.querySelector<HTMLElement>('[data-title-status]')!;
    let titleWrite: Promise<void> | undefined;
    let titleTimer: number | undefined;
    function showTitleStatus(text: string) {
      titleStatus.hidden = !text;
      titleStatus.textContent = text;
    }
    async function flushRoomTitle(): Promise<void> {
      if (!roomMode || !info) return;
      clearTimeout(titleTimer);
      while (titleWrite) await titleWrite;
      if (titleComposing || signal.aborted || !activeEditor) return;
      const title = committedTitle.trim() || lastSaveTitle;
      if (title === lastSaveTitle) return;
      showTitleStatus('名前を保存中…');
      titleWrite = saveRoomTitle(info, lastSaveTitle, title, signal)
        .then(() => {
          lastSaveTitle = title;
          showTitleStatus((committedTitle.trim() || lastSaveTitle) === title ? '' : '名前は未保存です');
        })
        .catch((error: unknown) => {
          showTitleStatus('名前を保存できません。' + message(error));
          throw error;
        })
        .finally(() => {
          titleWrite = undefined;
        });
      await titleWrite;
    }
    const stage = host.querySelector<HTMLElement>('[data-editor]')!;
    const saveButton = host.querySelector<HTMLButtonElement>('[data-save]')!;
    const saveDialog = document.createElement('dialog');
    saveDialog.className = 'diagram-save-progress';
    saveDialog.setAttribute('aria-labelledby', 'diagram-saving-title');
    saveDialog.setAttribute('aria-describedby', 'diagram-saving-step');
    saveDialog.innerHTML = `<div class="diagram-spinner" aria-hidden="true"></div>
        <h2 id="diagram-saving-title">図を保存しています</h2>
        <p id="diagram-saving-step" role="status"></p>
        <form method="dialog"><button type="submit" class="btn">保存を続けたまま閉じる</button></form>`;
    const saveStep = saveDialog.querySelector<HTMLElement>('[role=status]')!;
    let room: ReturnType<typeof import('../diagrams/sync.ts').connectRoom> | undefined;

    const status = (label: string) => {
      if (activeEditor && !signal.aborted) msg.textContent = label;
    };
    function savingStep(text: string) {
      saveStep.textContent = text;
      status(saveButton.disabled ? '保存中…' : '自動保存中…');
    }
    status(
      restored
        ? '端末の下書きから再開しました'
        : others.length
          ? 'ほかの下書きは「端末の下書き」から確認できます'
          : dirty
            ? '新規・未保存'
            : '同期済み'
    );
    showOtherDrafts(
      host.querySelector<HTMLElement>('.diagram-editor-actions')!,
      others,
      base,
      info?.epoch ?? 1,
      (row) => {
        if (writing || locked || base !== row.base || info?.id !== detail?.diagram.id) {
          status('最新の保存状態を確認して、編集画面を開き直してください。');
          return;
        }
        if (dirty && !window.confirm('今の図から離れて端末の下書きの編集を再開しますか？')) return;
        void mountEditor(initial, detail, source && { projectId: source.projectId }, row).catch(displayError);
      },
      (row) => download(new Blob([JSON.stringify(row.scene)], { type: 'application/json' }), '図の下書き.json')
    );
    const offerConflictRecovery = () => {
      if (!stillHere() || !info) return;
      const latest = document.createElement('a');
      latest.className = 'btn';
      latest.href = diagramHref(info.id);
      latest.dataset.nav = latest.href.replace(location.origin, '');
      latest.textContent = '最新版を開く';
      const exportDraft = document.createElement('button');
      exportDraft.className = 'btn';
      exportDraft.type = 'button';
      exportDraft.textContent = '端末の下書きJSONを取得';
      exportDraft.onclick = () => download(new Blob([JSON.stringify(local)], { type: 'application/json' }), '図の下書き.json');
      const discard = document.createElement('button');
      discard.className = 'btn';
      discard.type = 'button';
      discard.textContent = '下書きを破棄して最新版を編集';
      const href = diagramHref(info.id) + '/edit';
      discard.onclick = async () => {
        if (!window.confirm('この端末の下書きを破棄して、サーバーの最新版を開きますか？')) return;
        discard.disabled = true;
        try {
          await clientStore.catch(() => undefined);
          await drafts.clear();
          if (restored) await removeDraftVersion(restored);
          if (stillHere()) location.replace(href);
        } catch (err) {
          discard.disabled = false;
          status(message(err));
        }
      };
      msg.after(latest, exportDraft, discard);
    };

    async function ensureDiagram(): Promise<DiagramInfo> {
      if (info) return info;
      if (creating) return creating;
      createTitle ??= committedTitle.trim() || lastSaveTitle;
      const reservedTitle = createTitle;
      creating = (async () => {
        // Save the reservation identity before sending it. Renaming after a
        // lost response must not change the payload associated with the key.
        await persist();
        if (!editorLive()) throw new Error('編集画面を開き直してください。');
        info = await reserveDiagram(reservedTitle, 'scene', saveProjectId, false, createKey);
        const prior = drafts;
        drafts = sceneDrafts(userId, info.id);
        if (await persist()) {
          try {
            await prior.clear();
          } catch (e) {
            console.error('図の新規下書き整理に失敗', e);
          }
        }
        if (editorLive()) history.replaceState(null, '', diagramHref(info.id) + '/edit');
        return info;
      })();
      try {
        return await creating;
      } finally {
        creating = undefined;
      }
    }

    async function persist(): Promise<boolean> {
      if (roomMode || locked) return false;
      const snapshot: DiagramDraft = {
        scene: structuredClone(local),
        title: committedTitle,
        base,
        epoch: info?.epoch ?? 1,
        changed: Date.now(),
        pending,
        createKey,
        createTitle,
        assets: uploads.size ? new Map(uploads) : undefined,
      };
      const target = drafts;
      clientStore = clientStore.catch(() => undefined).then(() => target.write(snapshot));
      try {
        await clientStore;
        if (restored) {
          const prior = restored;
          restored = undefined;
          await removeDraftVersion(prior);
        }
        return true;
      } catch (e) {
        status('端末保存に失敗しました。JSONを取得してください。' + message(e));
        return false;
      }
    }
    function queue(): void {
      if (timer !== undefined) clearTimeout(timer);
      if (roomMode || locked || !activeEditor || writing) return;
      // Edits made in flight have already spent part of their quiet period waiting.
      const delay = failed
        ? Math.min(30_000, 1000 * 2 ** (failed - 1)) + Math.random() * 200
        : Math.max(0, Math.min(lastChange + 500, firstChange + 8_000) - Date.now());
      timer = window.setTimeout(() => void writeSnapshot(false), delay);
    }
    function update(scene: Scene): void {
      if (!activeEditor || locked || signal.aborted) return;
      local = scene;
      if (roomMode) {
        room?.edit(scene);
        return;
      }
      lastChange = Date.now();
      if (!dirty || !firstChange) firstChange = lastChange;
      dirty = true;
      if (!writing) status('端末に保存中…');
      void persist().then((stored) => {
        if (stored && dirty && !writing && !failed) status('保存待ち');
      });
      queue();
    }
    const projectId = info ? (info.kind === 'project' ? info.project_id : null) : saveProjectId;
    const batchButton = document.createElement('button');
    let openingBatch = false;
    function selectionCount(count: number) {
      batchButton.disabled = openingBatch || locked || !count;
      batchButton.textContent = count ? '課題を作成（' + count + '件）' : '図形から課題を作成';
    }
    if (projectId && !state.user?.link && state.user?.role !== 'guest') {
      batchButton.type = 'button';
      batchButton.className = 'btn';
      batchButton.dataset.batchIssues = '';
      batchButton.title = '図形を選択し、図の保存後に課題の内容を確認します';
      saveButton.parentElement!.prepend(batchButton);
      batchButton.onclick = async () => {
        if (openingBatch || locked || !prepareExplicitSnapshot()) return;
        const { pageId, ids } = editor.getSelection();
        const snapshot = local;
        const page = snapshot.pages.find((p) => p.id === pageId);
        if (!page || !ids.length) return;
        openingBatch = true;
        batchButton.disabled = true;
        const live = () => activeEditor && stillHere() && !locked && state.user?.id === userId;
        try {
          if (roomMode) {
            if (!room) throw new Error('共同編集の同期後に再試行してください');
            await flushRoomTitle();
            const checkpoint = await room.checkpoint();
            base = checkpoint.rev;
            status('版' + base + 'を保存しました');
          } else {
            // A previous write can be saving an older scene. Do not attach to
            // that revision while this selection is still a local draft.
            if (writing) await writing;
            if (dirty && !failed && live()) await writeSnapshot(false);
          }
          if (!live()) return;
          if (!info || !base || dirty || pending || failed) throw new Error('図の保存を確認できません。保存後に再試行してください');
          const rev = base;
          const { openBatchIssues } = await import('../diagrams/batch-issues-dialog.ts');
          await openBatchIssues(stage, {
            actor: userId,
            diagramId: info.id,
            projectId,
            rev,
            epoch: info.epoch,
            page,
            ids,
            live,
            current() {
              const current = editor.getSelection();
              return (
                snapshot === local &&
                rev === base &&
                current.pageId === pageId &&
                current.ids.length === ids.length &&
                ids.every((id, i) => id === current.ids[i])
              );
            },
          });
        } catch (e) {
          if (live()) status(message(e));
        } finally {
          openingBatch = false;
          if (activeEditor) selectionCount(editor.getSelection().ids.length);
        }
      };
    }

    const editor = mountDiagramEditor(stage, local, {
      readOnly: roomMode,
      onChange: update,
      onSelectionCount: selectionCount,
      onPresence: (pageId, point, selectedIds) => {
        room?.presence({ pageId, point, selectedIds });
      },
      history: roomMode ? { undo: () => room?.undo(), redo: () => room?.redo() } : undefined,
      saveImage: async (file) => {
        const current = await ensureDiagram();
        const id = await uploadDiagramBlob(current.id, 'asset', file);
        uploads.set(id, file);
        return id;
      },
      loadImage: async (asset) => {
        const cached = uploads.get(asset) ?? memories.get(asset);
        if (cached) return cached;
        if (!info || !base) throw new Error('画像を取得できません');
        const result = await fetch(blobPath(info.id, base, asset), { signal, credentials: 'same-origin' });
        if (!result.ok) throw new Error('画像を取得できません');
        const blob = await result.blob();
        memories.set(asset, blob);
        return blob;
      },
    });

    const viewParams = new URLSearchParams(location.search);
    const initialPage = viewParams.get('page');
    const initialElement = viewParams.get('element');
    if (initialPage && local.pages.some((page) => page.id === initialPage)) {
      editor.focus(
        initialElement ? { kind: 'element', pageId: initialPage, elementId: initialElement } : { kind: 'page', pageId: initialPage }
      );
    }

    function prepareExplicitSnapshot(): boolean {
      if (!titleComposing && editor.flush()) return true;
      status('文字の変換を確定してから、もう一度操作してください。');
      return false;
    }

    async function saveExplicitly(): Promise<void> {
      const canSave = () => activeEditor && stillHere() && !locked;
      if (!canSave() || saveButton.disabled || !prepareExplicitSnapshot()) return;
      saveButton.disabled = true;
      saveButton.setAttribute('aria-busy', 'true');
      const prior = writing;
      savingStep(roomMode ? '共同編集の変更を同期しています' : prior ? '自動保存の完了を待っています' : '保存の準備をしています');
      try {
        stage.after(saveDialog);
        saveDialog.showModal();
        if (roomMode) {
          if (!room) throw new Error('共同編集に接続してから保存してください。');
          await flushRoomTitle();
          const { rev } = await room.checkpoint();
          base = rev;
          status('版' + rev + 'を保存しました');
        } else {
          // A click during autosave must also cover edits newer than its snapshot.
          if (prior) await prior;
          if (!canSave() || (prior && failed)) return;
          if (!prior || dirty) {
            const replay = !!pending;
            await writeSnapshot(true);
            if (replay && dirty && !failed && canSave()) await writeSnapshot(true);
          }
          if (locked || failed || dirty) return;
        }
        if (activeEditor && stillHere()) toast('第' + base + '版を保存しました');
      } catch (e) {
        status(message(e));
        if (activeEditor && stillHere()) toast(message(e), 'error');
      } finally {
        saveButton.disabled = locked;
        saveButton.removeAttribute('aria-busy');
        if (saveDialog.open) saveDialog.close();
        saveDialog.remove();
      }
    }

    // A timed save persists the last committed snapshot without stealing focus
    // or prematurely committing an inline label or IME composition.
    function writeSnapshot(manual: boolean): Promise<void> {
      if (signal.aborted || locked || (!dirty && !manual)) return Promise.resolve();
      if (writing) return writing;
      if (timer !== undefined) clearTimeout(timer);
      writing = (async () => {
        msg.classList.add('is-saving');
        savingStep('保存先を確認しています');
        const title = committedTitle.trim() || lastSaveTitle;
        const current = await ensureDiagram();
        if (!editorLive()) return;
        // Only a snapshot with prepared blobs could already have reached the commit endpoint.
        if (!pending || (!pending.blobs && (pending.title !== title || JSON.stringify(pending.scene) !== JSON.stringify(local)))) {
          pending = { scene: structuredClone(local), title, key: crypto.randomUUID(), purpose: manual ? 'manual' : 'auto' };
          firstChange = 0;
        }
        const snapshot = pending;
        const snapshotContent = JSON.stringify(snapshot.scene);
        await persist();
        if (!snapshot.blobs) {
          const upload = revisionUpload(current.id);
          const pages: PreviewPage[] = [];
          for (const page of snapshot.scene.pages) {
            savingStep('プレビューを保存しています　' + (pages.length + 1) + ' / ' + snapshot.scene.pages.length + ' ページ');
            const data = await editor.getPreview(page.id, snapshot.scene);
            pages.push({
              page_id: page.id,
              name: page.name,
              ...(await uploadDiagramPreviews(current.id, data, upload)),
              world_bounds: data.bounds,
              pixel_width: data.width,
              pixel_height: data.height,
              elements: data.elements,
            });
          }
          savingStep('図のデータを送信しています');
          snapshot.blobs = await prepareDiagramBlobs(current.id, snapshot.scene, pages, undefined, undefined, upload);
          await persist();
        }
        if (!editorLive()) return;
        savingStep('変更を確定しています');
        const next = await commitDiagramRevision(
          current.id,
          base,
          current.epoch,
          snapshot.title,
          snapshot.key,
          snapshot.purpose,
          snapshot.blobs
        );
        base = next;
        pending = undefined;
        lastSaveTitle = snapshot.title;
        failed = 0;
        dirty = snapshotContent !== JSON.stringify(local) || (committedTitle.trim() || lastSaveTitle) !== lastSaveTitle;
        if (dirty) await persist();
        else {
          const saved = drafts;
          // Order the delete before any newer edits queued while IndexedDB is busy.
          clientStore = clientStore.catch(() => undefined).then(() => saved.clear());
          try {
            await clientStore;
          } catch (e) {
            console.error('保存済みの下書きを整理できません', e);
          }
        }
        if (editorLive()) {
          status(dirty ? '次の変更を保存待ち' : '同期済み · 版' + next);
        }
      })()
        .catch((e: unknown) => {
          if (activeEditor && stillHere() && saveButton.disabled) toast('図を保存できませんでした。' + message(e), 'error');
          if (e instanceof Error && 'status' in e && e.status === 409) {
            locked = true;
            input.readOnly = true;
            editor.setReadOnly(true);
            saveButton.disabled = true;
            status('他の版が先に保存されました。端末の下書きは保持しています。');
            offerConflictRecovery();
          } else {
            dirty = true;
            failed++;
            status('サーバーへの保存を再試行します。' + message(e));
          }
        })
        .finally(() => {
          writing = undefined;
          msg.classList.remove('is-saving');
          if (dirty) queue();
        });
      return writing;
    }

    function commitTitleInput(): void {
      if (titleComposing || input.value === committedTitle) return;
      committedTitle = input.value.trim() ? input.value : lastSaveTitle;
      if (roomMode) {
        showTitleStatus((committedTitle.trim() || lastSaveTitle) !== lastSaveTitle ? '名前は未保存です' : '');
        clearTimeout(titleTimer);
        titleTimer = window.setTimeout(() => void flushRoomTitle().catch(() => status('図の名前を確認してください。')), 500);
      } else update(editor.getScene());
    }
    input.addEventListener(
      'compositionstart',
      () => {
        titleComposing = true;
      },
      { signal }
    );
    input.addEventListener(
      'compositionend',
      () => {
        titleComposing = false;
        commitTitleInput();
      },
      { signal }
    );
    input.oninput = (event) => {
      if (!event.isComposing) commitTitleInput();
    };
    input.onfocus = () => {
      if (!detail && !recoveredTitle && input.value === defaultTitle) input.select();
    };
    input.onblur = () => {
      if (titleComposing) return;
      input.value = input.value.trim() || lastSaveTitle;
      commitTitleInput();
      if (roomMode) void flushRoomTitle().catch(() => status('図の名前を確認してください。'));
    };
    input.onkeydown = (event) => {
      if (event.key === 'Enter' && !titleComposing && !isImeComposing(event)) input.blur();
    };
    if (roomMode) {
      const unsaved = () => titleComposing || !!titleWrite || (committedTitle.trim() || lastSaveTitle) !== lastSaveTitle;
      beforeLeave = () => {
        if (!unsaved()) return;
        const leaveWithoutTitle = () => window.confirm('図の名前を保存できませんでした。変更した名前を破棄して移動しますか？');
        if (input.readOnly && !titleWrite) return Promise.resolve(leaveWithoutTitle());
        return flushRoomTitle().then(
          () => !unsaved(),
          () => {
            if (leaveWithoutTitle()) return true;
            input.focus();
            return false;
          }
        );
      };
      window.addEventListener(
        'beforeunload',
        (event) => {
          if (unsaved()) event.preventDefault();
        },
        { signal }
      );
    }
    saveButton.onclick = () => {
      void saveExplicitly();
    };
    host.querySelector<HTMLButtonElement>('[data-json]')!.onclick = () => {
      if (!prepareExplicitSnapshot()) return;
      download(
        new Blob([JSON.stringify(editor.getScene(), null, 2)], { type: 'application/json' }),
        (committedTitle.trim() || lastSaveTitle) + '.json'
      );
    };
    host.querySelector<HTMLButtonElement>('[data-png]')!.onclick = () => {
      if (!prepareExplicitSnapshot()) return;
      const target = editor.getTarget();
      const pageId = 'pageId' in target ? target.pageId : editor.getScene().pages[0]?.id;
      if (pageId)
        void editor
          .getPreview(pageId, undefined, 12_000_000)
          .then(({ blob }) => {
            if (stillHere()) download(blob, (committedTitle.trim() || lastSaveTitle) + '.png');
          })
          .catch((e: unknown) => status(message(e)));
    };

    disposeEditor = () => {
      activeEditor = false;
      if (saveDialog.open) saveDialog.close();
      if (timer !== undefined) clearTimeout(timer);
      clearTimeout(titleTimer);
      editor.dispose();
      room?.dispose();
    };
    if (roomMode && info && options.realtime) {
      const roomId = info.id;
      let previewJob: Promise<void> = Promise.resolve();
      let newestRequested = 0;
      function queueRoomPreview(rev: number, throughSeq: number, attempt = 0) {
        if (rev < newestRequested || (rev === newestRequested && !attempt) || !stillHere()) return;
        newestRequested = rev;
        previewJob = previewJob
          .then(async () => {
            if (rev !== newestRequested || !stillHere()) return;
            const { finishRevisionPreview } = await import('../diagrams/revision-preview.ts');
            await finishRevisionPreview(roomId, rev, throughSeq, signal);
          })
          .catch((e: unknown) => {
            if (!stillHere()) return;
            if (newestRequested !== rev) return;
            if (attempt < 2) {
              const retry = window.setTimeout(() => queueRoomPreview(rev, throughSeq, attempt + 1), 1000 * (attempt + 1));
              signal.addEventListener('abort', () => clearTimeout(retry), { once: true });
            } else {
              newestRequested = 0;
              console.error('保存版の表示用画像を生成できません', e);
            }
          });
      }
      const { connectRoom } = await import('../diagrams/sync.ts');
      if (!stillHere()) return;
      room = connectRoom({
        diagramId: info.id,
        userId,
        epoch: info.epoch,
        onScene: (scene) => {
          local = scene;
          editor.applyRemote(scene);
          editor.setReadOnly(false);
        },
        onStatus: (s) => {
          if (s === 'denied' || s === 'reset' || s === 'error') {
            editor.setReadOnly(true);
            input.readOnly = true;
          } else if (s === 'synced') input.readOnly = false;
          status(
            {
              connecting: '接続待ち',
              synced: '同期済み',
              pending: '同期待ち',
              denied: '閲覧専用',
              reset: '版が変更されました',
              error: '同期エラー',
            }[s]
          );
        },
        onCheckpoint: (rev, throughSeq, renderPreview) => {
          base = Math.max(base, rev);
          editor.retryImages();
          if (renderPreview) queueRoomPreview(rev, throughSeq);
        },
        onPresence: (presence) => editor.updatePresence(presence),
        onRecovery: (scene) => {
          const button = document.createElement('button');
          button.className = 'btn btn-sm';
          button.type = 'button';
          button.textContent = '同期前の図をJSONで取得';
          button.onclick = () => download(new Blob([JSON.stringify(scene)], { type: 'application/json' }), '図の同期復旧用.json');
          stage.before(button);
        },
      });
      const revision = detail?.revision;
      if (revision?.preview_pending && typeof revision.room_seq === 'number') {
        // The most recent change may have checkpointed after the last editor left.
        // On opening, stagger contenders; the server still finalizes a revision only once.
        const timer = window.setTimeout(() => queueRoomPreview(revision.rev, revision.room_seq!), 500 + Math.random() * 1500);
        signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      }
    }
    if (source?.createNow) await saveExplicitly();
    else if (recoveredTitle !== undefined) queue();
  }

  void start().catch(displayError);
  return Object.assign(
    () => {
      life.abort();
      disposeEditor?.();
    },
    { path: location.pathname + location.search + location.hash, beforeLeave: () => beforeLeave?.() }
  );
}
