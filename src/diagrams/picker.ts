import { api, esc, ICONS, openModal, toast } from '../api.ts';
import { listDiagrams, readDiagram, reserveDiagram, type DiagramInfo } from './client.ts';

export { selectedTopLevelMermaid } from '../../spec/diagrams/mermaid-fence.ts';

interface MermaidSelection {
  source: string;
  apply(markdown: string, replace: boolean): boolean;
}

export function openDiagramPicker(
  projectKey: string,
  fixed: boolean,
  insert: (markdown: string) => void,
  mermaid?: MermaidSelection
): void {
  openModal(
    '図を挿入',
    `<form class="diagram-picker-search"><label>作図ボードから選択<input class="form-control" name="q" type="search" maxlength="120" placeholder="図の名前で検索" autofocus></label><button class="btn">${ICONS.search}検索</button></form>
    <div class="diagram-form" data-results aria-live="polite"></div>${
      projectKey && mermaid
        ? `<form class="diagram-form" data-save-mermaid><h2>選択したMermaidを共有図として保存</h2>
      <label>図の名前 <input class="form-control" name="title" placeholder="例：公開までの流れ" required maxlength="200"></label>
      <label>Mermaidの原本 <textarea class="form-control" name="source" rows="6" required maxlength="200000"></textarea></label>
      <label><input type="checkbox" name="replace"> 元のコードブロックを埋め込み図に置き換える</label>
      <button class="btn btn-primary">プロジェクトに保存</button><p data-mermaid-status role="status"></p><div data-mermaid-image></div></form>`
        : ''
    }`,
    (dialog, close) => {
      const root = dialog.querySelector<HTMLElement>('[data-results]')!;
      const form = dialog.querySelector<HTMLFormElement>('form')!;
      let seq = 0;
      if (projectKey && mermaid) enableMermaidSave(dialog, projectKey, fixed, mermaid, close);
      async function select(item: DiagramInfo): Promise<void> {
        const cursor = ++seq;
        try {
          const detail = await readDiagram(item.id);
          if (cursor !== seq || !dialog.isConnected) return;
          const pages = detail.pages;
          root.innerHTML = `<h2>${esc(item.title)}</h2><p>挿入するとプレビューが開きます。図は閲覧権限がある人にだけ表示されます。</p>
          <label>挿入する範囲<select class="form-control" name="page"><option value="">図全体</option>${
            detail.capabilities.can_edit
              ? pages.map((page) => `<option value="${esc(page.page_id)}">${esc(page.name)}</option>`).join('')
              : ''
          }</select></label>
          <label><input type="checkbox" name="fixed" ${fixed ? 'checked' : ''}> 第${detail.revision?.rev ?? item.head}版に固定する（更新を反映しない）</label>
          <button type="button" class="btn btn-primary" data-insert>この図を挿入</button>`;
          const button = root.querySelector<HTMLButtonElement>('[data-insert]')!;
          button.onclick = () => {
            button.disabled = true;
            const selectedSeq = seq;
            const fixedSelection = root.querySelector<HTMLInputElement>('input[name=fixed]')?.checked === true;
            const rev = detail.revision?.rev ?? item.head;
            void (async () => {
              const q = new URLSearchParams({ view: 'embed' });
              const page = root.querySelector<HTMLSelectElement>('select[name=page]')!.value;
              if (page) {
                const reply: { anchor_id: string } = await api('/api/diagrams/' + encodeURIComponent(item.id) + '/anchors', {
                  method: 'POST',
                  headers: { 'Idempotency-Key': crypto.randomUUID() },
                  body: { rev, target: { kind: 'page', pageId: page } },
                });
                q.set('anchor', reply.anchor_id);
              }
              if (fixedSelection && rev) q.set('rev', String(rev));
              if (!dialog.isConnected || selectedSeq !== seq) return;
              const title = item.title.replace(/[\\[\]\\\n\r]/g, ' ');
              insert(`\n\n[${title}](/diagrams/${encodeURIComponent(item.id)}?${q})\n\n`);
              close();
            })().catch((e: unknown) => {
              if (dialog.isConnected) toast(e instanceof Error ? e.message : '挿入できませんでした', 'error');
              button.disabled = false;
            });
          };
        } catch (e) {
          if (dialog.isConnected) root.textContent = e instanceof Error ? e.message : '図を開けません';
        }
      }

      async function search(): Promise<void> {
        const cursor = ++seq;
        root.textContent = '読み込み中…';
        try {
          const value = new FormData(form).get('q');
          const q = typeof value === 'string' ? value.trim() : '';
          const query = new URLSearchParams({ q, limit: '30' });
          const path = q || !projectKey ? '/api/diagrams' : '/api/projects/' + encodeURIComponent(projectKey) + '/diagrams';
          const data = await listDiagrams(path, query);
          if (!dialog.isConnected || cursor !== seq) return;
          root.textContent = '';
          for (const item of data.items.filter((row) => row.head > 0)) {
            const button = document.createElement('button');
            button.className = 'btn diagram-picker-result';
            button.type = 'button';
            button.innerHTML = `${ICONS.diagram}<span>${esc(item.title)}</span>${ICONS.chevronRight}`;
            button.onclick = () => {
              void select(item);
            };
            root.append(button);
          }
          if (!root.childElementCount) {
            const href = projectKey ? '/projects/' + encodeURIComponent(projectKey) + '/diagrams' : '/diagrams';
            root.innerHTML = `<p>${q ? '条件に合う図がありません。' : '挿入できる図がまだありません。'}</p>
              <a href="${esc(href)}" target="_blank" rel="noopener">作図ボードを別のタブで開く ${ICONS.externalLink}</a>`;
          }
        } catch (e) {
          if (dialog.isConnected) root.textContent = e instanceof Error ? e.message : '図を検索できません';
        }
      }
      form.onsubmit = (e) => {
        e.preventDefault();
        void search();
      };
      void search();
    }
  );
}

function enableMermaidSave(
  dialog: HTMLDialogElement,
  projectKey: string,
  fixed: boolean,
  selection: MermaidSelection,
  close: () => void
): void {
  const form = dialog.querySelector<HTMLFormElement>('[data-save-mermaid]')!;
  const source = form.querySelector<HTMLTextAreaElement>('textarea[name=source]')!;
  const status = form.querySelector<HTMLElement>('[data-mermaid-status]')!;
  const result = form.querySelector<HTMLElement>('[data-mermaid-image]')!;
  const button = form.querySelector<HTMLButtonElement>('button')!;
  source.value = selection.source;
  const isOpen = () => dialog.isConnected && dialog.open;
  let pending:
    | {
        source: string;
        title: string;
        reserveKey: string;
        saveKey: string;
        diagram?: DiagramInfo;
        snapshot?: import('./mermaid-share.ts').MermaidSnapshot;
      }
    | undefined;
  form.onsubmit = (event) => {
    event.preventDefault();
    const fields = new FormData(form);
    const titleValue = fields.get('title');
    const title = typeof titleValue === 'string' ? titleValue.trim() : '';
    const text = source.value;
    if (!title || !text.trim() || button.disabled) return;
    button.disabled = true;
    status.textContent = '図を検証しています…';
    if (pending?.source !== text || pending.title !== title) {
      pending = { source: text, title, reserveKey: crypto.randomUUID(), saveKey: crypto.randomUUID() };
    }
    const attempt = pending;
    void (async () => {
      const [{ importDiagram }, { prepareMermaidSnapshot, publishMermaidSnapshot }] = await Promise.all([
        import('./formats/index.ts'),
        import('./mermaid-share.ts'),
      ]);
      attempt.snapshot ??= await prepareMermaidSnapshot(await importDiagram(new File([text], 'diagram.mmd')), result);
      if (!isOpen()) return;
      if (!attempt.diagram) {
        const { project }: { project: { id: number; project_key: string } } = await api('/api/projects/' + encodeURIComponent(projectKey));
        if (!Number.isSafeInteger(project.id) || project.project_key !== projectKey)
          throw new Error('共有先のプロジェクトを確認できません。');
        if (!isOpen()) return;
        attempt.diagram = await reserveDiagram(title, 'mermaid', project.id, false, attempt.reserveKey);
      }
      const { id, epoch } = attempt.diagram;
      const rev = await publishMermaidSnapshot(id, 0, epoch, title, attempt.saveKey, attempt.snapshot);
      if (!isOpen()) return;
      const query = new URLSearchParams({ view: 'embed' });
      if (fixed) query.set('rev', String(rev));
      const markdown = `[${title.replace(/[\\[\]\n\r]/g, ' ')}](/diagrams/${encodeURIComponent(id)}?${query})`;
      if (selection.apply(markdown, fields.get('replace') === 'on')) close();
      else {
        status.textContent = '図は保存済みです。編集中の本文が変わったため、挿入はしていません。';
        const copy = document.createElement('input');
        copy.readOnly = true;
        copy.value = markdown;
        copy.setAttribute('aria-label', '保存済みの図へのMarkdownリンク');
        result.append(copy);
        copy.select();
        source.readOnly = true;
      }
    })()
      .catch((err: unknown) => {
        if (dialog.isConnected) status.textContent = err instanceof Error ? err.message.split('\n')[0] : 'Mermaid を保存できません。';
      })
      .finally(() => {
        button.disabled = source.readOnly;
      });
  };
}
