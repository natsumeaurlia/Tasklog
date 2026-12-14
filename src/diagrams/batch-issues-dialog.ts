import type { Page } from '../../spec/diagrams/scene.ts';
import { api, esc, optionsHtml } from '../api.ts';
import { customFieldRowsHtml } from '../views/custom-fields.ts';
import { fixedRow, issueBatch, issueRow, type BatchRow } from './batch-issues.ts';
import { readDiagram } from './client.ts';
import { labels } from './editor-commands.ts';
import './batch-issues.css';

interface Review {
  actor: number;
  diagramId: string;
  projectId: number;
  rev: number;
  epoch: number;
  page: Page;
  ids: string[];
  live: () => boolean;
  current(): boolean;
}

type Choice = { id: number; name: string };
interface ProjectMeta {
  project: { id: number; project_key: string; name: string; subtasking_enabled: number; archived: number; my_role: string };
  members: Choice[];
  issueTypes: Choice[];
  customFields: (Choice & { required: number })[];
}

const pageSize = 20;
const remembered = new WeakMap<HTMLElement, Map<string, BatchRow>>();
type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function selectionRows(host: HTMLElement, review: Review, meta: ProjectMeta) {
  const { actor, diagramId, projectId, page, ids, epoch } = review;
  const memory = remembered.get(host) ?? new Map<string, BatchRow>();
  remembered.set(host, memory);
  const byId = new Map(page.elements.map((shape) => [shape.id, shape]));
  return Array.from(new Set(ids), (id) => {
    const shape = byId.get(id);
    if (!shape || shape.hidden || shape.locked) throw new Error('対象の図形を選び直してください');
    const key = JSON.stringify([actor, diagramId, projectId, epoch, page.id, id]);
    const prior = memory.get(key);
    // Reopening a partial batch in the same editor must not create a second
    // issue. Nothing about the work is persisted to shared browser storage.
    if (prior && prior.state !== 'ready') return prior;
    const text = shape.kind === 'image' ? shape.alt : 'text' in shape ? shape.text : undefined;
    const summary =
      text
        ?.trim()
        .replace(/\s+/g, ' ')
        .slice(0, 200)
        .replace(/[\uD800-\uDBFF]$/, '') || labels[shape.kind];
    const row = issueRow(id, summary, meta.issueTypes.at(0)?.id ?? null);
    memory.set(key, row);
    return row;
  });
}

function rowHtml(row: BatchRow, i: number, meta: ProjectMeta) {
  const f = row.fields;
  const label = (name: string) => `aria-label="${i + 1}行目の${name}"`;
  const required = meta.customFields.filter((field) => field.required);
  return `<tr data-index="${i}">
      <th scope="row">${i + 1}</th>
      <td data-label="件名"><input ${label('件名')} class="form-control" type="text" name="summary" maxlength="200" required value="${esc(f.summary)}"></td>
      <td data-label="担当者"><select ${label('担当者')} class="form-control" name="assignee">
        <option value="">未設定</option>${optionsHtml(meta.members, f.assigneeId)}</select></td>
      <td data-label="期限"><input ${label('期限')} class="form-control" type="date" name="due" value="${esc(f.dueDate)}"></td>
      <td data-label="親課題">${
        meta.project.subtasking_enabled
          ? `<input ${label('親課題キー')} class="form-control" type="text" name="parent" maxlength="96" placeholder="${esc(meta.project.project_key)}-123" value="${esc(f.parentKey)}">`
          : '利用不可'
      }</td>
      <td data-label="種別"><select ${label('種別')} class="form-control" name="type">
        ${meta.issueTypes.length ? optionsHtml(meta.issueTypes, f.typeId) : '<option value="">未設定</option>'}</select></td>
      ${required.length ? `<td data-label="必須項目">${customFieldRowsHtml(required, f.custom)}</td>` : ''}
      <td data-label="図を埋め込む"><label class="diagram-batch-check"><input ${label('図の埋め込み')} type="checkbox" name="embed" ${f.embed ? 'checked' : ''}></label></td>
      <td data-label="結果" data-result></td>
    </tr>`;
}

function displayResult(tr: HTMLTableRowElement, row: BatchRow) {
  const cell = tr.querySelector<HTMLElement>('[data-result]')!;
  tr.dataset.state = row.state;
  if (row.state === 'created' && row.issueKey) {
    const a = document.createElement('a');
    a.textContent = row.issueKey;
    a.href = '/view/' + encodeURIComponent(row.issueKey);
    a.target = '_blank';
    a.rel = 'noopener';
    cell.replaceChildren(a);
  } else {
    cell.textContent = row.error || (row.state === 'sending' ? '作成中' : '未作成');
  }
}

function readRow(tr: HTMLTableRowElement, row: BatchRow) {
  const field = (name: string) => tr.querySelector<HTMLInputElement>('[name="' + name + '"]');
  row.fields.summary = field('summary')!.value;
  row.fields.assigneeId = Number(field('assignee')!.value) || null;
  row.fields.dueDate = field('due')!.value;
  row.fields.parentKey = field('parent')?.value ?? '';
  row.fields.typeId = Number(field('type')!.value) || null;
  row.fields.embed = field('embed')!.checked;
  for (const control of tr.querySelectorAll<Control>('[name^="cf_"]')) row.fields.custom[control.name.slice(3)] = control.value;
}

/** Only loaded from the project editor, after its write or room barrier has completed. */
export async function openBatchIssues(host: HTMLElement, review: Review) {
  const { diagramId, projectId, rev, epoch, page, ids, live } = review;
  if (!ids.length || !live() || host.querySelector('dialog.diagram-batch')) return;
  const { diagram, capabilities, revision } = await readDiagram(diagramId);
  if (!live()) return;
  if (
    !capabilities.can_edit ||
    diagram.id !== diagramId ||
    diagram.kind !== 'project' ||
    diagram.project_id !== projectId ||
    diagram.archived_at ||
    diagram.format !== 'scene' ||
    diagram.head !== rev ||
    diagram.epoch !== epoch ||
    revision?.rev !== rev
  )
    throw new Error('図の最新版と編集権限を確認してください');
  const meta: ProjectMeta = await api('/api/projects/' + projectId);
  if (!live()) return;
  if (meta.project.id !== projectId || meta.project.archived || !['admin', 'member'].includes(meta.project.my_role))
    throw new Error('このプロジェクトに課題を作成できません');

  if (!review.current()) throw new Error('選択や図の内容が変わりました。図形を選び直してください');
  const rows = selectionRows(host, review, meta);
  const dialog = document.createElement('dialog');
  dialog.className = 'tasklog-dialog diagram-batch';
  dialog.setAttribute('aria-labelledby', 'diagram-batch-title');
  const active = () => live() && dialog.isConnected;
  const batch = issueBatch({ diagramId, projectId, projectKey: meta.project.project_key, pageId: page.id, rev }, rows, api, active);
  const required = meta.customFields.filter((field) => field.required);
  dialog.innerHTML = `<header class="modal-header"><h1 id="diagram-batch-title">図形を一括課題化</h1>
    <button type="button" class="btn" data-close>閉じる</button></header>
    <p class="diagram-batch-context">${esc(meta.project.name)} ・ ${esc(page.name)}（版${rev}）の図形${rows.length}件。図形ごとに1件の課題を作成し、関連付けます。</p>
    <div class="diagram-batch-scroll"><table aria-label="課題の内容を確認">
    <thead><tr><th scope="col">#</th><th scope="col">件名</th><th scope="col">担当者</th><th scope="col">期限</th>
    <th scope="col">親課題キー</th><th scope="col">種別</th>${required.length ? '<th scope="col">必須項目</th>' : ''}
    <th scope="col">埋め込み</th><th scope="col">結果</th></tr></thead><tbody></tbody></table></div>
    <footer class="modal-footer">
      <span role="status" aria-live="polite"></span>
      <div data-pagination><button type="button" class="btn" data-prev>前へ</button> <span data-page></span>
      <button type="button" class="btn" data-next>次へ</button></div>
      <button type="button" class="btn btn-primary" data-submit></button>
    </footer>`;
  const body = dialog.querySelector('tbody')!;
  const message = dialog.querySelector<HTMLElement>('[role=status]')!;
  const close = dialog.querySelector<HTMLButtonElement>('[data-close]')!;
  const submit = dialog.querySelector<HTMLButtonElement>('[data-submit]')!;
  const prev = dialog.querySelector<HTMLButtonElement>('[data-prev]')!;
  const next = dialog.querySelector<HTMLButtonElement>('[data-next]')!;
  const visible = new Map<BatchRow, HTMLTableRowElement>();
  let start = 0;
  let busy = false;
  let stopped = '';
  let created = rows.filter((r) => r.state === 'created').length;
  dialog.querySelector<HTMLElement>('[data-pagination]')!.hidden = rows.length <= pageSize;

  function showPage() {
    const slice = rows.slice(start, start + pageSize);
    visible.clear();
    body.innerHTML = slice.map((row, i) => rowHtml(row, start + i, meta)).join('');
    for (const tr of body.rows) {
      const i = Number(tr.dataset.index);
      const row = rows[i];
      visible.set(row, tr);
      for (const control of tr.querySelectorAll<Control>('[name]')) {
        control.disabled = busy || !!stopped || fixedRow(row);
        if (control.name.startsWith('cf_')) {
          const name = required.find((field) => String(field.id) === control.name.slice(3))?.name;
          control.setAttribute('aria-label', i + 1 + '行目の' + name);
        }
      }
      displayResult(tr, row);
    }
    prev.disabled = busy || start === 0;
    next.disabled = busy || start + pageSize >= rows.length;
    close.disabled = busy;
    dialog.querySelector<HTMLElement>('[data-page]')!.textContent = `${start + 1}〜${start + slice.length} / ${rows.length}`;
    const count = rows.length - created;
    const retry = rows.some((r) => r.state === 'failed') && !rows.some((r) => r.state === 'ready');
    submit.disabled = busy || !!stopped || count === 0;
    submit.textContent = busy ? '作成中…' : count === 0 ? '作成完了' : retry ? `失敗した${count}件のみ再送` : `${count}件を作成`;
    message.textContent = stopped || `作成済み ${created} / ${rows.length}件`;
  }
  function collect() {
    for (const [row, tr] of visible) {
      if (fixedRow(row)) continue;
      for (const control of tr.querySelectorAll<Control>('[name]')) {
        if (!control.reportValidity()) return false;
      }
      readRow(tr, row);
    }
    return true;
  }
  function turn(delta: number) {
    if (busy || !collect()) return;
    start += delta;
    showPage();
    dialog.querySelector<HTMLElement>('.diagram-batch-scroll')!.scrollTop = 0;
  }
  prev.onclick = () => turn(-pageSize);
  next.onclick = () => turn(pageSize);
  close.onclick = () => dialog.close();
  dialog.oncancel = (e) => {
    if (busy) e.preventDefault();
  };
  dialog.onclose = () => dialog.remove();
  submit.onclick = async () => {
    if (busy || !active() || stopped || !collect()) return;
    if (!review.current()) {
      stopped = '図が変更されました。閉じてから図形を選び直してください';
      showPage();
      close.focus();
      return;
    }
    const missing = rows.findIndex(
      (r) => !fixedRow(r) && (!r.fields.summary.trim() || required.some((f) => !r.fields.custom[f.id]?.trim()))
    );
    if (missing !== -1) {
      start = Math.floor(missing / pageSize) * pageSize;
      showPage();
      message.textContent = missing + 1 + '行目の件名と必須項目を入力してください';
      visible.get(rows[missing])?.querySelector<Control>('[name]')?.focus();
      return;
    }
    busy = true;
    showPage();
    try {
      stopped =
        (await batch.submit((row) => {
          if (row.state === 'created') created++;
          const tr = visible.get(row);
          if (tr) displayResult(tr, row);
          message.textContent = `作成済み ${created} / ${rows.length}件`;
        })) ?? '';
    } finally {
      busy = false;
      if (active()) {
        const failed = rows.findIndex((r) => r.state === 'failed');
        if (failed !== -1) start = Math.floor(failed / pageSize) * pageSize;
        showPage();
        if (failed !== -1) visible.get(rows[failed])?.scrollIntoView({ block: 'nearest' });
        if (created === rows.length || stopped) close.focus();
      } else dialog.remove();
    }
  };
  showPage();
  host.append(dialog);
  dialog.showModal();
}
