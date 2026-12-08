import { api, esc, formatDateWithTime, optionsHtml, toast, type ApiData } from '../api.ts';

/**
 * The チェックリスト section of the issue detail: a card per issue with each checklist, its 完了数/全数 and its items.
 * Every change answers with the issue's whole checklist list, so the section re-renders itself without reloading the issue.
 */
export function mountIssueChecklists(host: HTMLElement, addHost: HTMLElement, issueKey: string, initial: ApiData[], members: ApiData[]) {
  const base = `/api/issues/${encodeURIComponent(issueKey)}`;
  let checklists: ApiData[] = initial;
  /** The checklist or item open in its edit form, at most one at a time. */
  let editing: { kind: 'list' | 'item'; id: number } | null = null;
  let adding = false;

  async function send(path: string, method: 'POST' | 'PATCH' | 'DELETE', body?: Record<string, unknown>) {
    try {
      const res = await api(`${base}${path}`, { method, body });
      checklists = res.checklists ?? checklists;
      editing = null;
      return true;
    } catch (err) {
      toast((err as Error).message, 'error');
      return false;
    } finally {
      render();
    }
  }

  const doneCount = (list: ApiData) => (list.items || []).filter((it: ApiData) => it.checked).length;

  function itemHtml(it: ApiData): string {
    if (editing?.kind === 'item' && editing.id === it.id) {
      return `<form class="flex items-center gap-2" data-cl-item-edit-form="${it.id}" style="padding:6px 16px;flex-wrap:wrap;">
          <input class="form-control" name="content" value="${esc(it.content)}" maxlength="1000" required style="flex:1;min-width:180px;" aria-label="項目の内容" />
          <select class="form-control" name="assignee_id" style="width:auto;" aria-label="担当者">
            <option value="">担当者なし</option>${optionsHtml(members, it.assignee_id ?? '')}
          </select>
          <input class="form-control" type="date" name="due_date" value="${esc(it.due_date || '')}" style="width:auto;" aria-label="期限日" />
          <input class="form-control issue-time-input" type="time" name="due_time" value="${esc(it.due_time || '')}" aria-label="期限時刻" ${it.due_time ? '' : 'hidden'} />
          <button type="button" class="btn btn-xs" data-cl-time-toggle>${it.due_time ? '時刻を外す' : '時刻を設定'}</button>
          <button type="submit" class="btn btn-xs btn-primary">保存</button>
          <button type="button" class="btn btn-xs" data-cl-cancel>キャンセル</button>
        </form>`;
    }
    const side = [
      it.assignee_name ? esc(it.assignee_name) : '',
      it.due_date ? `期限 ${esc(formatDateWithTime(it.due_date, it.due_time))}` : '',
    ]
      .filter(Boolean)
      .join(' / ');
    return `<div class="flex justify-between items-center gap-2" style="padding:6px 16px;">
        <label class="flex items-center gap-2" style="flex:1;min-width:0;cursor:pointer;">
          <input type="checkbox" data-cl-check="${it.id}" ${it.checked ? 'checked' : ''} />
          <span style="${it.checked ? 'text-decoration:line-through;color:#888;' : ''}word-break:break-word;">${esc(it.content)}</span>
        </label>
        <div class="flex items-center gap-2" style="flex-shrink:0;">
          ${side ? `<span class="text-xs text-muted">${side}</span>` : ''}
          <button type="button" class="btn btn-xs" data-cl-item-edit="${it.id}">編集</button>
          <button type="button" class="btn btn-xs" data-cl-item-del="${it.id}">削除</button>
        </div>
      </div>`;
  }

  function listHtml(list: ApiData): string {
    const items: ApiData[] = list.items || [];
    const head =
      editing?.kind === 'list' && editing.id === list.id
        ? `<form class="flex items-center gap-2" data-cl-rename-form="${list.id}" style="flex:1;">
            <input class="form-control" name="title" value="${esc(list.title)}" maxlength="255" required style="flex:1;" aria-label="チェックリスト名" />
            <button type="submit" class="btn btn-xs btn-primary">保存</button>
            <button type="button" class="btn btn-xs" data-cl-cancel>キャンセル</button>
          </form>`
        : `<div class="flex items-center gap-2" style="min-width:0;">
            <strong style="word-break:break-word;">${esc(list.title)}</strong>
            <span class="board-count-pill">${doneCount(list)}/${items.length}</span>
          </div>
          <div class="flex items-center gap-2" style="flex-shrink:0;">
            <button type="button" class="btn btn-xs" data-cl-rename="${list.id}">名前を変更</button>
            <button type="button" class="btn btn-xs" data-cl-del="${list.id}">削除</button>
          </div>`;
    return `<div style="border-bottom:1px solid #ececec;padding-bottom:6px;">
        <div class="flex justify-between items-center gap-2" style="padding:8px 16px;">${head}</div>
        ${items.map(itemHtml).join('')}
        <form class="flex items-center gap-2" data-cl-item-form="${list.id}" style="padding:6px 16px;">
          <input class="form-control" name="content" placeholder="項目を追加" maxlength="1000" required style="flex:1;" aria-label="追加する項目" />
          <button type="submit" class="btn btn-xs">追加</button>
        </form>
      </div>`;
  }

  function addFormHtml(): string {
    return `<form class="flex items-center gap-2" id="cl-add-form" style="padding:8px 16px;">
        <input class="form-control" name="title" placeholder="チェックリスト名" maxlength="255" required style="flex:1;" aria-label="チェックリスト名" />
        <button type="submit" class="btn btn-xs btn-primary">追加</button>
        <button type="button" class="btn btn-xs" data-cl-cancel>キャンセル</button>
      </form>`;
  }

  function render() {
    // Without checklists the section is only an add button beside 子課題を追加, so an issue that has none looks as before.
    const empty = checklists.length === 0 && !adding;
    addHost.innerHTML = empty
      ? '<button type="button" class="btn-pill" style="height:30px;" data-cl-add>+ チェックリストを追加</button>'
      : '';
    if (empty) {
      host.innerHTML = '';
    } else {
      host.innerHTML = `<div class="card mb-3">
          <div class="card-header">
            <span>チェックリスト</span>
            ${adding ? '' : '<button type="button" class="btn btn-xs" data-cl-add>+ チェックリストを追加</button>'}
          </div>
          ${checklists.map(listHtml).join('')}
          ${adding ? addFormHtml() : ''}
        </div>`;
    }
    bind();
  }

  function bind() {
    [...host.querySelectorAll<HTMLElement>('[data-cl-add]'), ...addHost.querySelectorAll<HTMLElement>('[data-cl-add]')].forEach((b) => {
      b.onclick = () => {
        adding = true;
        render();
        host.querySelector<HTMLInputElement>('#cl-add-form input')?.focus();
      };
    });
    host.querySelectorAll<HTMLElement>('[data-cl-cancel]').forEach((b) => {
      b.onclick = () => {
        adding = false;
        editing = null;
        render();
      };
    });
    host.querySelector<HTMLFormElement>('#cl-add-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const title = new FormData(e.currentTarget as HTMLFormElement).get('title');
      adding = false;
      void send('/checklists', 'POST', { title });
    });
    host.querySelectorAll<HTMLInputElement>('[data-cl-check]').forEach((box) => {
      box.onchange = () => void send(`/checklist-items/${box.dataset.clCheck}`, 'PATCH', { checked: box.checked });
    });
    host.querySelectorAll<HTMLFormElement>('[data-cl-item-form]').forEach((form) => {
      form.onsubmit = (e) => {
        e.preventDefault();
        const content = new FormData(form).get('content');
        void send(`/checklists/${form.dataset.clItemForm}/items`, 'POST', { content }).then((ok) => {
          if (ok) host.querySelector<HTMLInputElement>(`[data-cl-item-form="${form.dataset.clItemForm}"] input`)?.focus();
        });
      };
    });
    host.querySelectorAll<HTMLElement>('[data-cl-rename]').forEach((b) => {
      b.onclick = () => {
        editing = { kind: 'list', id: Number(b.dataset.clRename) };
        render();
      };
    });
    host.querySelectorAll<HTMLFormElement>('[data-cl-rename-form]').forEach((form) => {
      form.onsubmit = (e) => {
        e.preventDefault();
        void send(`/checklists/${form.dataset.clRenameForm}`, 'PATCH', { title: new FormData(form).get('title') });
      };
    });
    host.querySelectorAll<HTMLElement>('[data-cl-del]').forEach((b) => {
      b.onclick = () => {
        if (!confirm('このチェックリストを項目ごと削除しますか？')) return;
        void send(`/checklists/${b.dataset.clDel}`, 'DELETE');
      };
    });
    host.querySelectorAll<HTMLElement>('[data-cl-item-edit]').forEach((b) => {
      b.onclick = () => {
        editing = { kind: 'item', id: Number(b.dataset.clItemEdit) };
        render();
      };
    });
    host.querySelectorAll<HTMLFormElement>('[data-cl-item-edit-form]').forEach((form) => {
      const time = form.querySelector<HTMLInputElement>('input[name="due_time"]')!;
      const toggle = form.querySelector<HTMLButtonElement>('[data-cl-time-toggle]')!;
      toggle.onclick = () => {
        time.hidden = !time.hidden;
        if (time.hidden) time.value = '';
        toggle.textContent = time.hidden ? '時刻を設定' : '時刻を外す';
      };
      form.querySelector<HTMLInputElement>('input[name="due_date"]')!.addEventListener('change', (e) => {
        if (!(e.target as HTMLInputElement).value) time.value = '';
      });
      form.onsubmit = (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        const assignee = String(fd.get('assignee_id') || '');
        void send(`/checklist-items/${form.dataset.clItemEditForm}`, 'PATCH', {
          content: fd.get('content'),
          assignee_id: assignee ? Number(assignee) : null,
          due_date: fd.get('due_date') || '',
          due_time: fd.get('due_time') || '',
        });
      };
    });
    host.querySelectorAll<HTMLElement>('[data-cl-item-del]').forEach((b) => {
      b.onclick = () => {
        if (!confirm('この項目を削除しますか？')) return;
        void send(`/checklist-items/${b.dataset.clItemDel}`, 'DELETE');
      };
    });
  }

  render();
}
