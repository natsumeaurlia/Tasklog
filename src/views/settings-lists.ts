import { api, esc, safeColor, toast, type ApiData } from '../api.ts';

const COLOR_INPUT_STYLE = 'width:46px;height:34px;border:1px solid #ccc;border-radius:4px;';
const NO_COLOR = '#687076';

function moveButtonsHtml(kind: string, id: number, index: number, count: number): string {
  return `<button type="button" class="btn btn-xs" data-move-${kind}="${id}" data-dir="-1" ${index === 0 ? 'disabled' : ''}>上へ</button>
    <button type="button" class="btn btn-xs" data-move-${kind}="${id}" data-dir="1" ${index === count - 1 ? 'disabled' : ''}>下へ</button>`;
}

/** The rows of the 状態 settings table, with the ボードに表示しない tick, 上へ/下へ and 編集 on each row. */
export function statusTableHtml(statuses: ApiData[]): string {
  return `<table class="data-table" style="max-width:820px;border:1px solid #e5e5e5;">
      <thead><tr><th>状態</th><th>完了扱い</th><th>ボードに表示しない</th><th style="width:120px;">並び順</th><th style="width:130px;">操作</th></tr></thead>
      <tbody>
        ${statuses
          .map(
            (s, index) => `<tr data-status-row="${s.id}">
              <td><span class="pill pill-status" style="--pill:${safeColor(s.color, '#3E63DD')}">${esc(s.name)}</span></td>
              <td>${s.is_closed ? 'はい' : '-'}</td>
              <td><input type="checkbox" data-status-hidden="${s.id}" ${s.hidden_on_board ? 'checked' : ''} aria-label="${esc(s.name)}をボードに表示しない" /></td>
              <td>${moveButtonsHtml('status', s.id, index, statuses.length)}</td>
              <td><button type="button" class="btn btn-xs" data-edit-status="${s.id}">編集</button> <button type="button" class="btn btn-xs" data-del-status="${s.id}">削除</button></td>
            </tr>`
          )
          .join('')}
      </tbody>
    </table>`;
}

/** The カテゴリー settings: the add form with an optional colour, and the table with 上へ/下へ and 編集 on each row. */
export function categorySettingsHtml(categories: ApiData[]): string {
  const rows = categories
    .map(
      (c, index) => `<tr data-cat-row="${c.id}">
        <td><span class="items-center gap-1" style="display:inline-flex;">${c.color ? `<span class="status-dot" style="background:${safeColor(c.color)}"></span>` : ''}${esc(c.name)}</span></td>
        <td class="text-xs text-muted">${c.color ? `<code>${esc(c.color)}</code>` : '-'}</td>
        <td>${moveButtonsHtml('cat', c.id, index, categories.length)}</td>
        <td><button type="button" class="btn btn-xs" data-edit-cat="${c.id}">編集</button> <button type="button" class="btn btn-xs" data-del-cat="${c.id}">削除</button></td>
      </tr>`
    )
    .join('');
  return `<form id="add-cat-form" class="flex gap-2 mb-3 items-center" style="flex-wrap:wrap;max-width:600px;">
      <input class="form-control" name="name" required placeholder="カテゴリー名（例: フロントエンド / API）" style="flex:1;min-width:200px;" />
      ${colorPickerHtml('')}
      <button type="submit" class="btn btn-primary">追加</button>
    </form>
    <table class="data-table" style="max-width:720px;border:1px solid #e5e5e5;">
      <thead><tr><th>カテゴリー名</th><th>カラー</th><th style="width:120px;">並び順</th><th style="width:130px;">操作</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="text-muted">未登録</td></tr>'}</tbody>
    </table>`;
}

/** A colour input with a 色なし tick, ticked when `color` is empty. */
function colorPickerHtml(color: string): string {
  return `<input type="color" name="color" value="${esc(color || NO_COLOR)}" style="${COLOR_INPUT_STYLE}" aria-label="カラー" />
    <label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="no_color" ${color ? '' : 'checked'} /> 色なし</label>`;
}

function formColor(form: HTMLFormElement): string {
  const data = new FormData(form);
  return data.get('no_color') ? '' : String(data.get('color') || '');
}

/**
 * Binds editing on the 状態 and カテゴリー tabs. `refresh` reloads the project meta and re-renders the tab after a change.
 */
export function bindSettingsLists(container: HTMLElement, projectKey: string, meta: ApiData, refresh: () => Promise<void>) {
  const base = `/api/projects/${encodeURIComponent(projectKey)}`;

  async function patch(path: string, body: Record<string, unknown>, done = '更新しました'): Promise<void> {
    try {
      await api(`${base}${path}`, { method: 'PATCH', body });
      toast(done);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
    await refresh();
  }

  /** Swaps a row with its neighbour and renumbers the whole list, as rows added before ordering existed share 0. */
  async function move(list: ApiData[], path: string, id: number, dir: number) {
    const order = [...list];
    const from = order.findIndex((item) => item.id === id);
    const to = from + dir;
    if (from < 0 || to < 0 || to >= order.length) return;
    [order[from], order[to]] = [order[to], order[from]];
    try {
      await Promise.all(
        order.flatMap((item, index) =>
          item.display_order !== index + 1
            ? [api(`${base}${path}/${item.id}`, { method: 'PATCH', body: { display_order: index + 1 } })]
            : []
        )
      );
      toast('並び順を変更しました');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
    await refresh();
  }

  container.querySelectorAll<HTMLInputElement>('[data-status-hidden]').forEach((box) => {
    box.onchange = () => void patch(`/statuses/${box.dataset.statusHidden}`, { hidden_on_board: box.checked });
  });
  container.querySelectorAll<HTMLButtonElement>('[data-move-status]').forEach((b) => {
    b.onclick = () => void move(meta.statuses, '/statuses', Number(b.dataset.moveStatus), Number(b.dataset.dir));
  });
  container.querySelectorAll<HTMLButtonElement>('[data-move-cat]').forEach((b) => {
    b.onclick = () => void move(meta.categories, '/categories', Number(b.dataset.moveCat), Number(b.dataset.dir));
  });

  container.querySelectorAll<HTMLElement>('[data-edit-status]').forEach((b) => {
    b.onclick = () => {
      const status = meta.statuses.find((s: ApiData) => String(s.id) === b.dataset.editStatus);
      const row = container.querySelector<HTMLElement>(`[data-status-row="${b.dataset.editStatus}"]`);
      if (!status || !row) return;
      row.innerHTML = `<td colspan="5">
          <form class="flex gap-2 items-center" style="flex-wrap:wrap;" data-status-edit-form>
            <input class="form-control" name="name" value="${esc(status.name)}" required style="flex:1;min-width:180px;" aria-label="状態名" />
            <input type="color" name="color" value="${esc(safeColor(status.color, '#3E63DD'))}" style="${COLOR_INPUT_STYLE}" aria-label="カラー" />
            <label class="text-xs flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="is_closed" ${status.is_closed ? 'checked' : ''} /> 完了扱い</label>
            <button type="submit" class="btn btn-primary btn-xs">保存</button>
            <button type="button" class="btn btn-xs" data-edit-cancel>キャンセル</button>
          </form>
        </td>`;
      row.querySelector<HTMLElement>('[data-edit-cancel]')!.onclick = () => void refresh();
      const form = row.querySelector<HTMLFormElement>('[data-status-edit-form]')!;
      form.querySelector<HTMLInputElement>('input[name="name"]')!.focus();
      form.onsubmit = (e) => {
        e.preventDefault();
        const data = new FormData(form);
        const isClosed = data.get('is_closed') !== null;
        if (isClosed !== Boolean(status.is_closed)) {
          const ok = confirm('完了扱いを変えると、この状態の課題の期限切れ表示と未完了の件数が変わります。変更しますか？');
          if (!ok) return;
        }
        void patch(`/statuses/${status.id}`, { name: data.get('name'), color: data.get('color'), is_closed: isClosed });
      };
    };
  });

  container.querySelectorAll<HTMLElement>('[data-edit-cat]').forEach((b) => {
    b.onclick = () => {
      const category = meta.categories.find((c: ApiData) => String(c.id) === b.dataset.editCat);
      const row = container.querySelector<HTMLElement>(`[data-cat-row="${b.dataset.editCat}"]`);
      if (!category || !row) return;
      row.innerHTML = `<td colspan="4">
          <form class="flex gap-2 items-center" style="flex-wrap:wrap;" data-cat-edit-form>
            <input class="form-control" name="name" value="${esc(category.name)}" required style="flex:1;min-width:180px;" aria-label="カテゴリー名" />
            ${colorPickerHtml(category.color || '')}
            <button type="submit" class="btn btn-primary btn-xs">保存</button>
            <button type="button" class="btn btn-xs" data-edit-cancel>キャンセル</button>
          </form>
        </td>`;
      row.querySelector<HTMLElement>('[data-edit-cancel]')!.onclick = () => void refresh();
      const form = row.querySelector<HTMLFormElement>('[data-cat-edit-form]')!;
      form.querySelector<HTMLInputElement>('input[name="name"]')!.focus();
      form.onsubmit = (e) => {
        e.preventDefault();
        void patch(`/categories/${category.id}`, { name: new FormData(form).get('name'), color: formColor(form) });
      };
    };
  });

  const addCat = container.querySelector<HTMLFormElement>('#add-cat-form');
  if (addCat) {
    addCat.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api(`${base}/categories`, { method: 'POST', body: { name: new FormData(addCat).get('name'), color: formColor(addCat) } });
        toast('追加しました');
      } catch (err) {
        toast((err as Error).message, 'error');
        return;
      }
      await refresh();
    };
  }
}
