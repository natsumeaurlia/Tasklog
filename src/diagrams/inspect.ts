import { api, esc, toast } from '../api.ts';
import { diagramsPath, type DiagramDetail } from './client.ts';

type Panel = 'links' | 'review' | 'backlinks';

interface Item {
  id: string;
  issue_id: number;
  issue_key: string;
  summary: string;
  status_name?: string;
}
interface Review {
  id: string;
  rev: number;
  resolved_at: string | null;
}
interface ReviewMessage {
  thread_id: string;
  author: string | null;
  body: string;
}

export async function mountDiagramInspector(host: HTMLElement, detail: DiagramDetail, panel: Panel, anchor = 'whole'): Promise<void> {
  const { diagram, revision, capabilities } = detail;
  if (!revision) {
    host.textContent = '先に図の版を保存してください。';
    return;
  }
  const path = diagramsPath(diagram.id);
  const url = (value: string) => path + value;
  const write = (route: string, method: string, body?: unknown): Promise<unknown> =>
    api(url(route), {
      method,
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body,
    });

  if (panel === 'backlinks') {
    const result: { items: Array<{ source_type: string; label: string; pinned_rev: number | null }> } = await api(url('/backlinks'));
    if (!host.isConnected) return;
    host.innerHTML =
      '<h2>参照元</h2>' +
      (result.items.length
        ? result.items
            .map((item) => {
              const type = { issue: '課題', comment: 'コメント', wiki: 'Wiki', document: 'ドキュメント' }[item.source_type] ?? '参照';
              return `<p>${esc(type)} · ${esc(item.label)}${item.pinned_rev ? '（版' + item.pinned_rev + '）' : ''}</p>`;
            })
            .join('')
        : '<p>表示できる参照元はありません。</p>');
    return;
  }

  const error = (err: unknown) => toast(err instanceof Error ? err.message : '図の情報を更新できません', 'error');

  if (panel === 'links') {
    const result: { items: Item[]; counts: { total: number; open: number; closed: number; unknown: number } } = await api(url('/issues'));
    if (!host.isConnected) return;
    const { total, open, closed, unknown } = result.counts;
    host.innerHTML = `<h2>関連課題</h2>
      <p>${total ? `完了 ${closed}/${total}、未完了 ${open}${unknown ? '、状態不明 ' + unknown : ''}` : 'まだ関連課題はありません'}</p>
      <ul>${result.items
        .map((item) => {
          const href = '/view/' + encodeURIComponent(item.issue_key);
          return `<li><a href="${esc(href)}" data-nav="${esc(href)}">${esc(item.issue_key)} ${esc(item.summary)}</a> · ${esc(item.status_name ?? '状態不明')}
          ${capabilities.can_edit ? `<button type="button" class="btn btn-sm" data-remove="${esc(item.id)}">解除</button>` : ''}</li>`;
        })
        .join('')}</ul>
      ${capabilities.can_edit ? '<form data-link-form class="diagrams-bar"><label>課題キー <input name="key" required maxlength="96"></label><button type="submit" class="btn">既存課題を関連づける</button></form><form data-new-issue class="diagrams-bar"><label>件名 <input name="summary" required maxlength="200"></label><button type="submit" class="btn">図から課題を作成</button></form>' : ''}`;
    for (const button of host.querySelectorAll<HTMLButtonElement>('[data-remove]')) {
      button.onclick = () => {
        button.disabled = true;
        void write('/links/' + encodeURIComponent(button.dataset.remove ?? ''), 'DELETE')
          .then(() => mountDiagramInspector(host, detail, panel, anchor))
          .catch(error)
          .finally(() => {
            button.disabled = false;
          });
      };
    }
    const linkForm = host.querySelector<HTMLFormElement>('[data-link-form]');
    formAction(
      linkForm,
      async (fields) => {
        const key = fields.get('key');
        if (typeof key !== 'string' || !key.trim()) return;
        const issue: { issue: { id: number } } = await api('/api/issues/' + encodeURIComponent(key.trim()));
        await write('/links', 'POST', { anchor_id: anchor, issue_id: issue.issue.id, role: 'work' });
        await mountDiagramInspector(host, detail, panel, anchor);
      },
      error
    );
    formAction(
      host.querySelector<HTMLFormElement>('[data-new-issue]'),
      async (fields) => {
        const summary = fields.get('summary');
        if (typeof summary !== 'string' || !summary.trim()) return;
        await write('/issues', 'POST', { anchor_id: anchor, role: 'work', embed: true, issue: { summary: summary.trim() } });
        await mountDiagramInspector(host, detail, panel, anchor);
      },
      error
    );
    return;
  }

  const result: { items: Review[]; messages: ReviewMessage[] } = await api(url('/threads?anchor_id=' + encodeURIComponent(anchor)));
  if (!host.isConnected) return;
  host.innerHTML = `<h2>レビュー</h2>
    ${result.items
      .map(
        (item) => `<article class="diagram-review-entry"><header>版${item.rev} · ${item.resolved_at ? '解決済み' : '未解決'}</header>
       ${result.messages
         .filter((m) => m.thread_id === item.id)
         .reverse()
         .map((m) => `<p>${esc(m.author ?? '退会済み')}：${esc(m.body)}</p>`)
         .join('')}
      ${
        capabilities.can_comment
          ? `<button type="button" class="btn btn-sm" data-thread="${esc(item.id)}" data-resolved="${Boolean(item.resolved_at)}">
        ${item.resolved_at ? '再開する' : '解決済みにする'}</button>
        ${item.resolved_at ? '' : `<form data-reply="${esc(item.id)}"><label>返信 <input name="body" required maxlength="10000"></label><button class="btn btn-sm">返信</button></form>`}`
          : ''
      }
      </article>`
      )
      .join('')}
    ${capabilities.can_comment ? '<form data-new-thread class="diagrams-bar"><label>指摘 <textarea name="body" required maxlength="10000"></textarea></label><button class="btn">この版に指摘を追加</button></form>' : ''}`;
  const reload = () => mountDiagramInspector(host, detail, panel, anchor);
  for (const button of host.querySelectorAll<HTMLButtonElement>('[data-thread]')) {
    button.onclick = () => {
      button.disabled = true;
      void write('/threads/' + encodeURIComponent(button.dataset.thread ?? ''), 'PATCH', { resolved: button.dataset.resolved !== 'true' })
        .then(reload)
        .catch(error)
        .finally(() => {
          button.disabled = false;
        });
    };
  }
  for (const form of host.querySelectorAll<HTMLFormElement>('form[data-reply]')) {
    formAction(
      form,
      async (data) => {
        const body = data.get('body');
        if (typeof body === 'string' && body.trim())
          await write('/threads/' + encodeURIComponent(form.dataset.reply ?? '') + '/messages', 'POST', { body });
        await reload();
      },
      error
    );
  }
  formAction(
    host.querySelector<HTMLFormElement>('[data-new-thread]'),
    async (data) => {
      const body = data.get('body');
      if (typeof body === 'string' && body.trim()) await write('/threads', 'POST', { body, anchor_id: anchor, rev: revision.rev });
      await reload();
    },
    error
  );
}

function formAction(form: HTMLFormElement | null, run: (data: FormData) => Promise<void>, report: (e: unknown) => void): void {
  if (!form) return;
  form.onsubmit = (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    if (button) button.disabled = true;
    void run(new FormData(form))
      .catch(report)
      .finally(() => {
        if (button) button.disabled = false;
      });
  };
}
