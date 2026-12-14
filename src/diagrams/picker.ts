import { api, esc, openModal, toast } from '../api.ts';
import { listDiagrams, readDiagram, type DiagramInfo } from './client.ts';

export function openDiagramPicker(projectKey: string, fixed: boolean, insert: (markdown: string) => void): void {
  openModal(
    '図を挿入',
    `<form class="diagrams-bar"><label>検索 <input name="q" type="search" maxlength="120"></label><button class="btn">検索</button></form>
    <div data-results aria-live="polite"></div>`,
    (dialog, close) => {
      const root = dialog.querySelector<HTMLElement>('[data-results]')!;
      const form = dialog.querySelector<HTMLFormElement>('form')!;
      let seq = 0;
      async function select(item: DiagramInfo): Promise<void> {
        const cursor = ++seq;
        try {
          const detail = await readDiagram(item.id);
          if (cursor !== seq || !dialog.isConnected) return;
          const pages = detail.pages;
          root.innerHTML = `<h2>${esc(item.title)}</h2><p>図の閲覧権限がある人にだけ表示します。</p>
          <label>対象 <select name="page"><option value="">全体</option>${
            detail.capabilities.can_edit
              ? pages.map((page) => `<option value="${esc(page.page_id)}">${esc(page.name)}</option>`).join('')
              : ''
          }</select></label>
          <label><input type="checkbox" name="fixed" ${fixed ? 'checked' : ''}> 版${item.head}で固定</label>
          <button type="button" class="btn btn-primary" data-insert>挿入</button>`;
          const button = root.querySelector<HTMLButtonElement>('[data-insert]')!;
          button.onclick = () => {
            button.disabled = true;
            void (async () => {
              const q = new URLSearchParams({ view: 'embed' });
              const page = root.querySelector<HTMLSelectElement>('select[name=page]')!.value;
              const rev = detail.revision?.rev ?? item.head;
              if (page) {
                const reply: { anchor_id: string } = await api('/api/diagrams/' + encodeURIComponent(item.id) + '/anchors', {
                  method: 'POST',
                  headers: { 'Idempotency-Key': crypto.randomUUID() },
                  body: { rev, target: { kind: 'page', pageId: page } },
                });
                q.set('anchor', reply.anchor_id);
              }
              if (root.querySelector<HTMLInputElement>('input[name=fixed]')?.checked && rev) q.set('rev', String(rev));
              if (!dialog.isConnected) return;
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
            button.className = 'btn';
            button.type = 'button';
            button.textContent = item.title;
            button.onclick = () => {
              void select(item);
            };
            root.append(button);
          }
          if (!root.childElementCount) root.textContent = '保存済みの図が見つかりません。検索または図の一覧から作成してください。';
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
