import { api, esc, ICONS, safeColor, toast, type ApiData, type ApiError } from '../api.ts';

const COLOR_STYLE = 'width:46px;height:34px;border:1px solid #ccc;border-radius:4px;';
const NO_CATEGORIES = '<tr><td colspan="4" class="text-muted">未登録</td></tr>';
type ListKind = 'status' | 'cat';
const LISTS = {
  status: { key: 'statuses', addForm: '#add-status-form' },
  cat: { key: 'categories', addForm: '#add-cat-form' },
} as const;

const hex6 = (color: unknown, fallback: string) => {
  const c = safeColor(color, fallback);
  return c.length === 4 ? `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}` : c;
};

const colorPicker = (color: string) =>
  `<input type="color" name="color" value="${esc(color ? hex6(color, '#687076') : '#687076')}" style="${COLOR_STYLE}" aria-label="カラー" />
   <label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="no_color" ${color ? '' : 'checked'} /> 色なし</label>`;

const field = (data: FormData, name: string) => {
  const value = data.get(name);
  return typeof value === 'string' ? value : '';
};

function catColor(form: HTMLFormElement): string {
  const data = new FormData(form);
  return data.get('no_color') ? '' : field(data, 'color');
}

function uncheckNoColorOnPick(form: HTMLFormElement) {
  const picker = form.querySelector<HTMLInputElement>('input[name="color"]');
  const noColor = form.querySelector<HTMLInputElement>('input[name="no_color"]');
  if (picker && noColor) picker.oninput = () => (noColor.checked = false);
}

function rowHtml(kind: ListKind, item: ApiData, i: number, n: number): string {
  const grip = n > 1 ? `<span data-grip aria-hidden="true" title="ドラッグして並べ替え">${ICONS.menu}</span>` : '';
  const cells =
    kind === 'status'
      ? `<td>${grip}<span class="pill pill-status" style="--pill:${safeColor(item.color, '#3E63DD')}">${esc(item.name)}</span></td>
        <td>${item.is_closed ? 'はい' : '-'}</td>
        <td><input type="checkbox" data-status-hidden ${item.hidden_on_board ? 'checked' : ''} aria-label="${esc(item.name)}をボードに表示しない" /></td>`
      : `<td>${grip}${item.color ? `<span class="pill pill-status" style="min-width:0;--pill:${safeColor(item.color)}">${esc(item.name)}</span>` : esc(item.name)}</td>
        <td class="text-xs text-muted">${item.color ? `<code>${esc(item.color)}</code>` : '-'}</td>`;
  return `<tr data-row="${kind}:${item.id}">
        ${cells}
        <td style="white-space:nowrap;">
          <button type="button" class="icon-btn" data-move="-1" title="上へ" aria-label="${esc(item.name)}を上へ移動" ${i === 0 ? 'disabled' : ''}>${ICONS.arrowUp}</button>
          <button type="button" class="icon-btn" data-move="1" title="下へ" aria-label="${esc(item.name)}を下へ移動" ${i === n - 1 ? 'disabled' : ''}>${ICONS.arrowDown}</button>
        </td>
        <td><button type="button" class="btn btn-xs" data-edit>編集</button> <button type="button" class="btn btn-xs" data-del>削除</button></td>
      </tr>`;
}

const rowsHtml = (kind: ListKind, list: ApiData[]) =>
  list.map((item, i) => rowHtml(kind, item, i, list.length)).join('') || (kind === 'cat' ? NO_CATEGORIES : '');

export function statusTableHtml(statuses: ApiData[]): string {
  return `<table class="data-table" style="max-width:820px;border:1px solid #e5e5e5;">
      <thead><tr><th>状態</th><th>完了扱い</th><th>ボードに表示しない</th><th style="width:88px;">並び順</th><th style="width:130px;">操作</th></tr></thead>
      <tbody data-list="status">${rowsHtml('status', statuses)}</tbody>
    </table>`;
}

export function categorySettingsHtml(categories: ApiData[]): string {
  return `<form id="add-cat-form" class="flex gap-2 mb-3 items-center" style="flex-wrap:wrap;max-width:600px;">
      <input class="form-control" name="name" required placeholder="カテゴリー名（例: フロントエンド / API）" style="flex:1;min-width:200px;" />
      ${colorPicker('')}
      <button type="submit" class="btn btn-primary">追加</button>
    </form>
    <table class="data-table" style="max-width:720px;border:1px solid #e5e5e5;">
      <thead><tr><th>カテゴリー名</th><th>カラー</th><th style="width:88px;">並び順</th><th style="width:130px;">操作</th></tr></thead>
      <tbody data-list="cat">${rowsHtml('cat', categories)}</tbody>
    </table>`;
}

// A save may still be on its way when the settings page is drawn again, or the settings of another project open. What
// has to outlive a page is kept here, for each project: the project as last read, its line of saves and reads, and the
// rows waiting in that line.
const metas = new Map<number, ApiData>();
const lines = new Map<number, Promise<unknown>>();
const waiting = new Set<string>();

/**
 * Runs `job` after everything asked of the project before it. Another project does not wait for it. The line is the
 * project's by its ID: a URL may name it in another case or by its number, and a line per name would let a later
 * move be overwritten by an earlier one.
 */
function inLine<T>(projectId: number, job: () => Promise<T>): Promise<T> {
  const done = (lines.get(projectId) ?? Promise.resolve()).then(job);
  lines.set(
    projectId,
    done.catch(() => undefined)
  );
  return done;
}

/**
 * Reads a project for the page in its line of saves. Read beside a save, the answer could be from before that save and
 * drawn after it, or already hold the row the save is about to add.
 */
export function readProject(projectKey: string, projectId: number): Promise<ApiData> {
  return inLine(projectId, async () => {
    const meta = await api(`/api/projects/${encodeURIComponent(projectKey)}`);
    metas.set(projectId, meta);
    return meta;
  });
}

type List = { projectId: number; kind: ListKind; url: string };
const itemsOf = ({ projectId, kind }: List): ApiData[] => metas.get(projectId)?.[LISTS[kind].key] ?? [];
const idOf = (row: HTMLElement) => Number(row.dataset.row!.split(':')[1]);
const lock = (row: Element, on: boolean) =>
  row.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input').forEach((el) => (el.disabled = on));

/**
 * Draws a list where the document shows it, which need not be the page the save came from: that page may have been
 * drawn again or left since. A row with an open form or a save waiting keeps its node, so what was typed, the focus
 * and an IME composition stay; the rows around it are made again.
 */
function draw(list: List) {
  const shown = document.querySelectorAll<HTMLElement>(`[data-list="${list.kind}"]`);
  const body = [...shown].find((el) => el.dataset.project === String(list.projectId));
  if (!body) return;
  const arrow = body.querySelector<HTMLButtonElement>('[data-move]:focus');
  const arrowRow = arrow?.closest<HTMLElement>('[data-row]')?.dataset.row;
  const kept = new Map<string | undefined, HTMLElement>();
  for (const row of [...body.children] as HTMLElement[]) {
    const held = waiting.has(`${list.projectId}:${row.dataset.row}`);
    if (!held && !row.querySelector('[data-edit-form]')) row.remove();
    else {
      kept.set(row.dataset.row, row);
      lock(row, held);
    }
  }
  const made = document.createElement('tbody');
  made.innerHTML = rowsHtml(list.kind, itemsOf(list));
  // Moving a row takes the focus from a field in it.
  const focused = body.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
  let prev: Element | null = null;
  for (const fresh of [...made.children] as HTMLElement[]) {
    const row = kept.get(fresh.dataset.row) ?? fresh;
    kept.delete(fresh.dataset.row);
    const next: Element | null = prev ? prev.nextElementSibling : body.firstElementChild;
    if (row !== next) body.insertBefore(row, next);
    prev = row;
  }
  for (const gone of kept.values()) gone.remove();
  focused?.focus();
  if (arrow && arrowRow) {
    const row = body.querySelector(`[data-row="${arrowRow}"]`);
    const next =
      row?.querySelector<HTMLButtonElement>(`[data-move="${arrow.dataset.move}"]:enabled`) ??
      row?.querySelector<HTMLButtonElement>('[data-move]:enabled');
    next?.focus();
  }
}

/**
 * Saves run one at a time in the order they were asked for, and the list is then drawn from what the server answered
 * instead of being read again, so no second request is left to fail or to come back out of order. Until its turn is
 * over `row` takes no other change, also on a page drawn again meanwhile.
 */
function save(list: List, row: HTMLElement | null, job: () => Promise<string | undefined>) {
  const key = `${list.projectId}:${row?.dataset.row}`;
  if (row) {
    waiting.add(key);
    lock(row, true);
  }
  void inLine(list.projectId, () =>
    job()
      .then(
        (done) => done && toast(done),
        (err: Error) => toast(err.message, 'error')
      )
      .then(() => {
        waiting.delete(key);
        draw(list);
      })
  );
}

/**
 * Sends a change. Its answer carries the whole list in the order the server keeps it, and so does the refusal of an
 * order that no longer fits the list: either way the page then shows what another session did meanwhile.
 */
async function send(list: List, path: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', body?: Record<string, unknown>) {
  const take = (rows?: ApiData[]) => rows && itemsOf(list).splice(0, Infinity, ...rows);
  try {
    take((await api(list.url + path, { method, body }))[LISTS[list.kind].key]);
  } catch (err) {
    take((err as ApiError).current);
    throw err;
  }
}

function patch(list: List, row: HTMLElement, fields: Record<string, unknown>) {
  save(list, row, async () => {
    await send(list, `/${idOf(row)}`, 'PATCH', fields);
    row.querySelector('[data-edit-form]')?.remove();
    return '更新しました';
  });
}

function move(list: List, id: number, destination: { step: number } | { target: number }) {
  save(list, null, async () => {
    // Worked out when its turn comes: a press made before an earlier move is drawn starts from where that move left the row.
    const ids = itemsOf(list).map((item) => item.id);
    const from = ids.indexOf(id);
    const to = 'step' in destination ? from + destination.step : ids.indexOf(destination.target);
    if (from < 0 || to < 0 || to >= ids.length || from === to) return undefined;
    ids.splice(from, 1);
    ids.splice(to, 0, id);
    await send(list, '/order', 'PUT', { ids });
    return '並び順を変更しました';
  });
}

function startDrag(list: List, body: HTMLElement, e: PointerEvent) {
  const source = (e.target as Element).closest('[data-grip]')?.closest<HTMLTableRowElement>('[data-row]');
  if (!source || !e.isPrimary || e.button !== 0 || waiting.has(`${list.projectId}:${source.dataset.row}`)) return;
  e.preventDefault();
  body.setPointerCapture(e.pointerId);
  source.classList.add('list-dragging');
  const drag = new window.AbortController();
  const { signal } = drag;
  let target: HTMLTableRowElement | null = null;
  const cancel = () => {
    drag.abort();
    source.classList.remove('list-dragging');
    target?.removeAttribute('data-insert');
    if (body.hasPointerCapture(e.pointerId)) body.releasePointerCapture(e.pointerId);
  };
  const track = (event: PointerEvent) => {
    if (event.pointerId !== e.pointerId) return;
    if (event.type === 'pointercancel' || event.type === 'lostpointercapture') return cancel();
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLTableRowElement>('[data-row]');
    target?.removeAttribute('data-insert');
    target = row && row !== source && row.parentElement === body && source.parentElement === body ? row : null;
    if (event.type === 'pointerup') {
      cancel();
      if (target) move(list, idOf(source), { target: idOf(target) });
    } else if (target) {
      target.dataset.insert = target.sectionRowIndex < source.sectionRowIndex ? 'before' : 'after';
    }
  };
  for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    window.addEventListener(type, track, { signal });
  }
  const escape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') cancel();
  };
  window.addEventListener('keydown', escape, { signal });
  window.addEventListener('blur', cancel, { signal });
}

function remove(list: List, row: HTMLElement) {
  save(list, row, async () => {
    await send(list, `/${idOf(row)}`, 'DELETE');
    return '削除しました';
  });
}

function add(list: List, form: HTMLFormElement) {
  const read = () => {
    const data = new FormData(form);
    return list.kind === 'status'
      ? { name: data.get('name'), color: data.get('color'), is_closed: data.has('is_closed'), hidden_on_board: data.has('hidden_on_board') }
      : { name: data.get('name'), color: catColor(form) };
  };
  const fields = read();
  save(list, null, async () => {
    await send(list, '', 'POST', fields);
    // What was typed for the next one while this save waited stays.
    if (JSON.stringify(read()) === JSON.stringify(fields)) form.reset();
    return '追加しました';
  });
}

/** Turns a row into its edit form, which saves the fields that changed and closes unchanged when there are none. */
function edit(list: List, row: HTMLElement, item: ApiData) {
  const isStatus = list.kind === 'status';
  const origColor = isStatus ? hex6(item.color, '#3E63DD') : item.color ? hex6(item.color, '') : '';
  const fields = isStatus
    ? `<input type="color" name="color" value="${esc(origColor)}" style="${COLOR_STYLE}" aria-label="カラー" />
       <label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="is_closed" ${item.is_closed ? 'checked' : ''} /> 完了扱い</label>`
    : colorPicker(item.color || '');
  row.innerHTML = `<td colspan="${isStatus ? 5 : 4}"><form class="flex gap-2 items-center" style="flex-wrap:wrap;" data-edit-form>
      <input class="form-control" name="name" value="${esc(item.name)}" required style="flex:1;min-width:180px;" aria-label="${isStatus ? '状態名' : 'カテゴリー名'}" />
      ${fields}<button type="submit" class="btn btn-primary btn-xs">保存</button><button type="button" class="btn btn-xs" data-edit-cancel>キャンセル</button>
    </form></td>`;
  const form = row.querySelector<HTMLFormElement>('[data-edit-form]')!;
  const close = () => {
    form.remove();
    draw(list);
  };
  uncheckNoColorOnPick(form);
  row.querySelector<HTMLElement>('[data-edit-cancel]')!.onclick = close;
  form.querySelector<HTMLInputElement>('input[name="name"]')!.focus();
  form.onsubmit = (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const name = field(data, 'name').trim();
    const changed: Record<string, unknown> = {};
    if (name !== item.name) changed.name = name;
    const nextColor = isStatus ? field(data, 'color') : catColor(form);
    if (nextColor.toLowerCase() !== origColor.toLowerCase()) changed.color = nextColor;
    if (isStatus) {
      const isClosed = data.get('is_closed') !== null;
      if (isClosed !== Boolean(item.is_closed)) {
        if (!confirm('完了扱いを変えると、この状態の課題の期限切れ表示と未完了の件数が変わります。変更しますか？')) return;
        changed.is_closed = isClosed;
      }
    }
    if (Object.keys(changed).length) patch(list, row, changed);
    else close();
  };
}

/** Wires the lists of a page drawn from what `readProject` answered. */
export function bindSettingsLists(container: HTMLElement, projectKey: string, projectId: number) {
  for (const kind of ['status', 'cat'] as const) {
    const list: List = { projectId, kind, url: `/api/projects/${encodeURIComponent(projectKey)}/${LISTS[kind].key}` };
    const body = container.querySelector<HTMLElement>(`[data-list="${kind}"]`);
    const addForm = container.querySelector<HTMLFormElement>(LISTS[kind].addForm);
    if (!body || !addForm) continue;
    body.dataset.project = String(projectId);
    // Rows are made again after every save, so the list listens for them.
    body.onpointerdown = (e) => startDrag(list, body, e);
    body.onchange = (e) => {
      const box = e.target as HTMLInputElement;
      const row = box.closest<HTMLElement>('[data-row]');
      if (row && 'statusHidden' in box.dataset) patch(list, row, { hidden_on_board: box.checked });
    };
    body.onclick = (e) => {
      const btn = (e.target as HTMLElement).closest('button');
      const row = btn?.closest<HTMLElement>('[data-row]');
      const item = row && itemsOf(list).find((entry) => entry.id === idOf(row));
      if (!btn || !row || !item) return;
      if (btn.dataset.move) move(list, item.id, { step: Number(btn.dataset.move) });
      else if ('edit' in btn.dataset) edit(list, row, item);
      else if ('del' in btn.dataset && confirm('削除しますか？')) remove(list, row);
    };
    uncheckNoColorOnPick(addForm);
    addForm.onsubmit = (e) => {
      e.preventDefault();
      add(list, addForm);
    };
    draw(list);
  }
}
