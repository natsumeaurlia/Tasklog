import { api, esc, isShareLink, formatDateWithTime, optionsHtml, toast, type ApiData, type ApiError } from '../api.ts';

interface EditInitial {
  id: number;
  content: string;
  assignee: string;
  dueDate: string;
  dueTime: string;
}

interface Section {
  host: HTMLElement;
  addHost: HTMLElement;
  base: string;
  members: ApiData[];
  checklists: ApiData[];
  editing: { kind: 'list' | 'item'; id: number } | null;
  editInitial: EditInitial | null;
  adding: boolean;
  addToken: number;
  editToken: number;
  /** Serialized requests and generation counter so stale replies/reads never overwrite newer state. */
  queue: Promise<unknown>;
  version: number;
  pendingWrites: number;
  checkSeq: number;
  pendingChecks: Map<number, { gen: number; checked: boolean }>;
}

const doneCount = (list: ApiData) => (list.items || []).filter((it: ApiData) => it.checked).length;

function itemHtml({ editing, members, pendingChecks }: Section, it: ApiData): string {
  if (editing?.kind === 'item' && editing.id === it.id) {
    const assignable =
      it.assignee_id == null || members.some((m) => m.id === it.assignee_id)
        ? members
        : [...members, { id: it.assignee_id, name: it.assignee_name }];
    return `<form class="flex items-center gap-2" id="cl-item-edit-${it.id}" data-cl-item-edit-form="${it.id}" style="padding:6px 16px;flex-wrap:wrap;">
      <input class="form-control" name="content" value="${esc(it.content)}" maxlength="1000" required style="flex:1;min-width:180px;" aria-label="項目の内容" />
      <select class="form-control" name="assignee_id" style="width:auto;" aria-label="担当者"><option value="">担当者なし</option>${optionsHtml(assignable, it.assignee_id ?? '')}</select>
      <input class="form-control" type="date" name="due_date" value="${esc(it.due_date || '')}" style="width:auto;" aria-label="期限日" />
      <input class="form-control" type="time" name="due_time" value="${esc(it.due_time || '')}" style="width:auto;" aria-label="期限時刻" ${it.due_time ? '' : 'hidden'} />
      <button type="button" class="btn btn-xs" data-cl-time-toggle>${it.due_time ? '時刻を外す' : '時刻を設定'}</button>
      <button type="submit" class="btn btn-xs btn-primary">保存</button>
      <button type="button" class="btn btn-xs" data-cl-cancel>キャンセル</button>
    </form>`;
  }
  const checked = pendingChecks.has(it.id) ? pendingChecks.get(it.id)!.checked : Boolean(it.checked);
  const side = [
    it.assignee_name ? esc(it.assignee_name) : '',
    it.due_date ? `期限 ${esc(formatDateWithTime(it.due_date, it.due_time))}` : '',
  ]
    .filter(Boolean)
    .join(' / ');
  return `<div class="flex justify-between items-center gap-2" style="padding:6px 16px;">
    <label class="flex items-center gap-2" style="flex:1;min-width:0;cursor:pointer;">
      <input type="checkbox" id="cl-check-${it.id}" data-cl-check="${it.id}" ${isShareLink() ? 'disabled' : ''} ${checked ? 'checked' : ''} />
      <span style="${checked ? 'text-decoration:line-through;color:#888;' : ''}word-break:break-word;">${esc(it.content)}</span>
    </label>
    <div class="flex items-center gap-2" style="flex-shrink:0;">
      ${side ? `<span class="text-xs text-muted">${side}</span>` : ''}
      <button type="button" class="btn btn-xs" data-needs="member" data-cl-item-edit="${it.id}">編集</button>
      <button type="button" class="btn btn-xs" data-needs="member" data-cl-item-del="${it.id}">削除</button>
    </div>
  </div>`;
}

function listHtml(section: Section, list: ApiData): string {
  const items: ApiData[] = list.items || [];
  const head =
    section.editing?.kind === 'list' && section.editing.id === list.id
      ? `<form class="flex items-center gap-2" id="cl-rename-${list.id}" data-cl-rename-form="${list.id}" style="flex:1;">
          <input class="form-control" name="title" value="${esc(list.title)}" maxlength="255" required style="flex:1;" aria-label="チェックリスト名" />
          <button type="submit" class="btn btn-xs btn-primary">保存</button>
          <button type="button" class="btn btn-xs" data-cl-cancel>キャンセル</button>
        </form>`
      : `<div class="flex items-center gap-2" style="min-width:0;"><strong style="word-break:break-word;">${esc(list.title)}</strong><span class="board-count-pill">${doneCount(list)}/${items.length}</span></div>
        <div class="flex items-center gap-2" style="flex-shrink:0;"><button type="button" class="btn btn-xs" data-needs="member" data-cl-rename="${list.id}">名前を変更</button><button type="button" class="btn btn-xs" data-needs="member" data-cl-del="${list.id}">削除</button></div>`;
  return `<div style="border-bottom:1px solid #ececec;padding-bottom:6px;">
    <div class="flex justify-between items-center gap-2" style="padding:8px 16px;">${head}</div>
    ${items.map((it) => itemHtml(section, it)).join('')}
    <form class="flex items-center gap-2" id="cl-items-${list.id}" data-needs="member" data-cl-item-form="${list.id}" style="padding:6px 16px;">
      <input class="form-control" name="content" placeholder="項目を追加" maxlength="1000" required style="flex:1;" aria-label="追加する項目" />
      <button type="submit" class="btn btn-xs">追加</button>
    </form>
  </div>`;
}

const ADD_FORM = `<form class="flex items-center gap-2" id="cl-add-form" style="padding:8px 16px;">
  <input class="form-control" name="title" placeholder="チェックリスト名" maxlength="255" required style="flex:1;" aria-label="チェックリスト名" />
  <button type="submit" class="btn btn-xs btn-primary">追加</button><button type="button" class="btn btn-xs" data-cl-cancel>キャンセル</button>
</form>`;

function render(section: Section, forms = [...section.host.querySelectorAll('form')]) {
  const { host, addHost, checklists, adding } = section;
  const active = document.activeElement as HTMLElement | null;
  const focused = active && (host.contains(active) || addHost.contains(active)) ? active : null;
  const empty = checklists.length === 0 && !adding;
  addHost.innerHTML = empty
    ? '<button type="button" class="btn-pill" style="height:30px;" data-cl-add>+ チェックリストを追加</button>'
    : '';
  host.innerHTML = empty
    ? ''
    : `<div class="card mb-3">
        <div class="card-header"><span>チェックリスト</span>${adding ? '' : '<button type="button" class="btn btn-xs" data-needs="member" data-cl-add>+ チェックリストを追加</button>'}</div>
        ${checklists.map((list) => listHtml(section, list)).join('')}${adding ? ADD_FORM : ''}
      </div>`;
  for (const form of forms) host.querySelector(`#${form.id}`)?.replaceWith(form);
  (focused?.isConnected ? focused : focused?.id ? document.getElementById(focused.id) : null)?.focus();
}

// The codes of a save of a time refused for want of its date: the item had none, or lost it while the save was on its way.
const NO_DATE_FOR_TIME = ['TIME_WITHOUT_DATE', 'CONFLICT'];

/** Null once the server took the write, else the refusal, which is already shown. */
async function send(section: Section, path: string, method: 'POST' | 'PATCH' | 'DELETE', body?: Record<string, unknown>) {
  section.version += 1;
  section.pendingWrites += 1;
  const request = section.queue.then(() => api(`${section.base}${path}`, { method, body }));
  section.queue = request.catch(() => {});
  try {
    section.checklists = (await request).checklists ?? section.checklists;
    return null;
  } catch (err) {
    toast((err as Error).message, 'error');
    return err as ApiError;
  } finally {
    section.pendingWrites -= 1;
    section.version += 1;
  }
}

const fieldOf = (form: HTMLFormElement, name: string): string =>
  form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)?.value ?? '';

const formSnapshot = (form: HTMLFormElement): string[] =>
  ['title', 'content', 'assignee_id', 'due_date', 'due_time'].map((name) => fieldOf(form, name));

const sameSnapshot = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

const editBase = (it: ApiData): EditInitial => ({
  id: it.id,
  content: String(it.content || ''),
  assignee: it.assignee_id == null ? '' : String(it.assignee_id),
  dueDate: String(it.due_date || ''),
  dueTime: String(it.due_time || ''),
});

const editValues = (form: HTMLFormElement): EditInitial => ({
  id: Number(form.dataset.clItemEditForm),
  content: fieldOf(form, 'content'),
  assignee: fieldOf(form, 'assignee_id'),
  dueDate: fieldOf(form, 'due_date'),
  dueTime: fieldOf(form, 'due_time'),
});

function formRequest(section: Section, form: HTMLFormElement): [string, 'POST' | 'PATCH', Record<string, unknown>] | null {
  const fd = new FormData(form);
  const { clItemForm, clRenameForm, clItemEditForm } = form.dataset;
  if (clItemForm) return [`/checklists/${clItemForm}/items`, 'POST', { content: fd.get('content') }];
  if (clRenameForm) return [`/checklists/${clRenameForm}`, 'PATCH', { title: fd.get('title') }];
  if (!clItemEditForm) return ['/checklists', 'POST', { title: fd.get('title') }];

  const { id, content, assignee, dueDate, dueTime } = editValues(form);
  const init = section.editInitial?.id === id ? section.editInitial : null;
  const patch: Record<string, unknown> = {};
  if (!init || content !== init.content) patch.content = content;
  if (!init || assignee !== init.assignee) patch.assignee_id = assignee ? Number(assignee) : null;
  if (!init || dueDate !== init.dueDate) patch.due_date = dueDate;
  if (!init || dueTime !== init.dueTime) patch.due_time = dueTime;
  return Object.keys(patch).length > 0 ? [`/checklist-items/${id}`, 'PATCH', patch] : null;
}

function onClick(section: Section, e: MouseEvent) {
  const button = (e.target as HTMLElement).closest<HTMLElement>('button');
  if (!button) return;
  const { clAdd, clCancel, clTimeToggle, clRename, clItemEdit, clDel, clItemDel } = button.dataset;
  if (clAdd !== undefined) {
    section.adding = true;
    section.addToken += 1;
    render(section);
    section.host.querySelector<HTMLInputElement>('#cl-add-form input')?.focus();
  } else if (clCancel !== undefined) {
    if (button.closest('form')?.id === 'cl-add-form') {
      section.adding = false;
      section.addToken += 1;
    } else {
      section.editing = null;
      section.editInitial = null;
      section.editToken += 1;
    }
    render(section);
  } else if (clRename) {
    section.editing = { kind: 'list', id: Number(clRename) };
    section.editInitial = null;
    section.editToken += 1;
    render(section);
  } else if (clItemEdit) {
    const id = Number(clItemEdit);
    const it = section.checklists.flatMap((l) => l.items || []).find((row: ApiData) => row.id === id);
    section.editing = { kind: 'item', id };
    section.editToken += 1;
    section.editInitial = it ? editBase(it) : null;
    render(section);
  } else if (clTimeToggle !== undefined) {
    const time = button.closest('form')?.querySelector<HTMLInputElement>('input[name="due_time"]');
    if (!time) return;
    time.hidden = !time.hidden;
    if (time.hidden) time.value = '';
    button.textContent = time.hidden ? '時刻を設定' : '時刻を外す';
  } else if (clDel && confirm('このチェックリストを項目ごと削除しますか？')) {
    if (section.editing?.kind === 'list' && String(section.editing.id) === clDel) {
      section.editing = null;
      section.editInitial = null;
      section.editToken += 1;
    }
    void send(section, `/checklists/${clDel}`, 'DELETE').then(() => render(section));
  } else if (clItemDel && confirm('この項目を削除しますか？')) {
    if (section.editing?.kind === 'item' && String(section.editing.id) === clItemDel) {
      section.editing = null;
      section.editInitial = null;
      section.editToken += 1;
    }
    void send(section, `/checklist-items/${clItemDel}`, 'DELETE').then(() => render(section));
  }
}

export function mountIssueChecklists(
  host: HTMLElement,
  addHost: HTMLElement,
  issueKey: string,
  checklists: ApiData[],
  members: ApiData[],
  previous?: Section,
  fetchedAtVersion?: number
): Section {
  const forms = previous ? [...previous.host.querySelectorAll('form')] : [];
  const keepCurrent =
    previous !== undefined && (previous.pendingWrites > 0 || (fetchedAtVersion !== undefined && previous.version !== fetchedAtVersion));
  const section: Section = Object.assign(
    previous ?? {
      editing: null,
      editInitial: null,
      adding: false,
      addToken: 0,
      editToken: 0,
      queue: Promise.resolve(),
      version: 0,
      pendingWrites: 0,
      checkSeq: 0,
      pendingChecks: new Map(),
    },
    {
      host,
      addHost,
      base: `/api/issues/${encodeURIComponent(issueKey)}`,
      members,
      checklists: keepCurrent ? previous.checklists : checklists,
    }
  );
  host.onclick = (e) => onClick(section, e);
  addHost.onclick = (e) => onClick(section, e);
  host.onsubmit = (e) => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    if (form.dataset.sending) return;
    const req = formRequest(section, form);
    if (!req) {
      section.editing = null;
      section.editInitial = null;
      section.editToken += 1;
      render(section);
      return;
    }
    form.dataset.sending = '1';
    const snapshot = formSnapshot(form);
    const addToken = section.addToken;
    const editToken = section.editToken;
    const addInput = form.dataset.clItemForm ? form.querySelector<HTMLInputElement>('input[name="content"]') : null;
    const sent = form.dataset.clItemEditForm ? editValues(form) : null;
    void send(section, ...req).then((refused) => {
      delete form.dataset.sending;
      const ok = !refused;
      if (ok) {
        const unchanged = sameSnapshot(formSnapshot(form), snapshot);
        if (form.dataset.clItemForm) {
          if (unchanged) form.reset();
        } else if (form.id === 'cl-add-form') {
          if (section.addToken === addToken && unchanged) {
            form.reset();
            section.adding = false;
            section.addToken += 1;
          }
        } else if (section.editToken === editToken && unchanged) {
          form.reset();
          section.editing = null;
          section.editInitial = null;
          section.editToken += 1;
        } else if (sent && section.editToken === editToken) {
          // The form stays open with what was typed meanwhile: its next save is compared with what this one stored.
          // A date stored empty took its time with it, also a time the form still shows.
          section.editInitial = sent.dueDate ? sent : { ...sent, dueTime: '' };
        }
      } else if (section.editToken === editToken && section.editInitial && NO_DATE_FOR_TIME.includes(refused.code)) {
        // The item holds no date for the time sent, whatever the form was opened with. Its next save sends the date it shows.
        Object.assign(section.editInitial, { dueDate: '', dueTime: '' });
      }
      const active = document.activeElement;
      render(section);
      if (ok && addInput && (!active || active === document.body || form.contains(active))) addInput.focus();
    });
  };
  host.onchange = (e) => {
    const input = e.target as HTMLInputElement;
    if (input.dataset.clCheck) {
      const itemId = Number(input.dataset.clCheck);
      const gen = ++section.checkSeq;
      section.pendingChecks.set(itemId, { gen, checked: input.checked });
      void send(section, `/checklist-items/${itemId}`, 'PATCH', { checked: input.checked }).then(() => {
        if (section.pendingChecks.get(itemId)?.gen === gen) section.pendingChecks.delete(itemId);
        render(section);
      });
    } else if (input.name === 'due_date' && !input.value) {
      const dueTime = input.form?.querySelector<HTMLInputElement>('input[name="due_time"]');
      if (dueTime) dueTime.value = '';
    }
  };
  render(section, forms);
  return section;
}
