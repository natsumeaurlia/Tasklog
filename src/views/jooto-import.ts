import { api, esc, navigate, openModal, toast } from '../api.ts';
import type { ApiError } from '../api.ts';
import {
  ISSUE_REQUEST_LIMITS,
  issuePieces,
  issuesToSend,
  nextIssueRequest,
  oversizedIssues,
  oversizedText,
} from '../../importers/bundle.ts';
import type {
  ImportCreateResponse,
  ImportIssuesResponse,
  ImportPlanResponse,
  ImportRefKind,
  ImportRefsResponse,
  UserLinkChoices,
} from '../../importers/bundle.ts';
import { JootoCsvError, readJootoCsv } from '../../importers/jooto/csv-files.ts';
import type { CsvFile, CsvRead } from '../../importers/jooto/csv-files.ts';
import { DEFAULT_TIMEZONE } from '../../importers/jooto/model.ts';
import { boardToImport } from '../../importers/jooto/to-bundle.ts';
import type { MappingOptions, ProjectImport } from '../../importers/jooto/to-bundle.ts';
import { COMMON_TIMEZONES } from '../time-zones.ts';

/*
 * Imports one Jooto CSV export as a new project from the project settings, through the same import API and with the
 * same reading and chunking as `tasklog import jooto run`, so both give the same project.
 */

/** A person of the export as the user-linking dialog lists them, and the Tasklog user the plan links them to. */
export interface LinkedUser {
  ref: string;
  name: string;
  email: string;
}

/** The settings screen's user-linking dialog: resolves to the links, or null when closed without importing. */
export type ChooseUserLinks = (users: LinkedUser[], preselected: ReadonlyMap<string, number>) => Promise<UserLinkChoices | null>;

/** What the person chose on the confirmation dialog. */
interface Choices {
  name: string;
  projectKey: string;
  /** The names of the lists to treat as closed; the others are open. */
  closed: Set<string>;
  asNew: boolean;
  /** The zone the CSV's dates and times are read in, as `--timezone` is. */
  timeZone: string;
}

/** The import of `csv` with the person's choices, as `tasklog import jooto` maps it. */
function mapBoard(csv: CsvRead, choices: Choices | null, authors?: MappingOptions['authors']): ProjectImport {
  const board = csv.snapshot.boards[0];
  const lists = board.lists.filter((list) => !list.archived);
  const ids = (closed: boolean) =>
    lists.filter((list) => choices?.closed.has(list.name) === closed).map((list) => `${board.title}/${list.name}`);
  return boardToImport(csv.snapshot, board, {
    now: new Date(),
    ...(choices ? { projectKeys: new Map([[board.title, choices.projectKey]]), closedLists: ids(true), openLists: ids(false) } : {}),
    ...(authors ? { authors } : {}),
  });
}

function planFor(csv: CsvRead, project: ProjectImport): Promise<ImportPlanResponse> {
  return api('/api/migration/imports/plan', {
    method: 'POST',
    body: {
      source: csv.snapshot.source.id,
      has_ids: csv.snapshot.source.has_ids,
      users: project.bundle.users.map(({ ref, name, email, role }) => ({ ref, name, email, role })),
      user_links: {},
      projects: [
        {
          source_project_key: project.source_project_key,
          name: project.name,
          project_key: project.project_key,
          fingerprint: project.fingerprint,
        },
      ],
    },
  });
}

const countsText = (project: ProjectImport): string =>
  `課題 ${project.counts.issues}、コメント ${project.counts.comments}、チェックリスト ${project.counts.checklists}（アイテム ${project.counts.items}）`;

/** The state of an import of the same files started before, and whether going on needs a new project. */
function existingText(planned: ImportPlanResponse['projects'][number]): { text: string; needsNew: boolean } | null {
  if (planned.existing_hidden) {
    return { text: 'このファイルは、ほかの人が取り込み済みです。取り込むには、別のプロジェクトとして取り込みます。', needsNew: true };
  }
  const { existing } = planned;
  if (!existing) return null;
  if (existing.status === 'importing' && existing.resumable !== false)
    return { text: `このファイルの取り込みが途中で止まっています（${existing.project_key}）。続きから進めます。`, needsNew: false };
  if (existing.status === 'importing') {
    return {
      text: `同じボードの別のファイルの取り込みが途中で止まっています（${existing.project_key}）。このファイルを取り込むには、別のプロジェクトとして取り込みます。`,
      needsNew: true,
    };
  }
  return {
    text: `このファイルは取り込み済みです（${existing.project_key}）。もう一度取り込むには、別のプロジェクトとして取り込みます。`,
    needsNew: true,
  };
}

function confirmHtml(csv: CsvRead, files: CsvFile[], project: ProjectImport, plan: ImportPlanResponse): string {
  const planned = plan.projects[0];
  const existing = existingText(planned);
  const warnings = [...csv.snapshot.warnings, ...project.warnings];
  const rows = project.lists
    .filter((list) => !list.archived)
    .map(
      (list) => `<tr>
        <td>${esc(list.name)}</td>
        <td>${esc(list.status_name)}</td>
        <td><input type="checkbox" data-jooto-list="${esc(list.name)}" ${list.closed ? 'checked' : ''} aria-label="${esc(list.name)}を完了扱いにする" /></td>
        <td class="text-right">${list.tasks}</td>
      </tr>`
    )
    .join('');
  return `
    <form id="jooto-confirm-form">
      <p class="text-sm text-muted" style="margin-top:0;">${esc(csv.label)}（${esc(files.map((file) => file.name).join('、'))}）から新しいプロジェクトを作ります。リストは状態に、ラベルはカテゴリーになります。</p>
      <div class="form-group">
        <label class="form-label">プロジェクト名 <span style="color:#d9383a;">*</span></label>
        <input class="form-control" name="name" value="${esc(project.name)}" required />
      </div>
      <div class="form-group">
        <label class="form-label">プロジェクトキー <span style="color:#d9383a;">*</span></label>
        <input class="form-control" name="projectKey" value="${esc(planned.project_key)}" required pattern="[A-Za-z][A-Za-z0-9_]{0,19}" />
        <div class="text-xs text-muted mt-2">使われているキーのときは、末尾に _2 などを付けます。</div>
      </div>
      <div class="form-group">
        <label class="form-label" for="jooto-timezone">時刻のタイムゾーン</label>
        <select class="form-control" id="jooto-timezone" name="timeZone">
          ${COMMON_TIMEZONES.map((tz) => `<option value="${tz}" ${tz === DEFAULT_TIMEZONE ? 'selected' : ''}>${tz}</option>`).join('')}
        </select>
        <div class="text-xs text-muted mt-2">CSV の日時を、この地域の日付と時刻として取り込みます。</div>
      </div>
      <div style="max-height:40vh;overflow:auto;" class="mb-2">
        <table class="data-table">
          <thead><tr><th>リスト</th><th>状態</th><th>完了扱い</th><th class="text-right">課題</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="text-sm" style="margin:0 0 8px;">${esc(countsText(project))}</p>
      ${csv.notes.map((note) => `<p class="text-xs text-muted" style="margin:0 0 8px;">${esc(note)}</p>`).join('')}
      ${warnings.length > 0 ? `<ul class="text-xs" style="margin:0 0 8px;padding-left:20px;">${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      ${
        existing
          ? `<p class="text-sm" style="margin:0 0 8px;">${esc(existing.text)}</p>${
              existing.needsNew
                ? '<label class="text-sm flex items-center gap-1" style="cursor:pointer;"><input type="checkbox" name="asNew" /> 別のプロジェクトとして取り込む</label>'
                : ''
            }`
          : ''
      }
      ${plan.importer.is_admin ? '' : '<p class="text-xs text-muted" style="margin:8px 0 0;">スペース管理者でないため、課題の登録者とコメントの投稿者はあなたになります。</p>'}
      <div class="flex gap-2" style="justify-content:flex-end;margin-top:14px;">
        <button type="button" class="btn" id="jooto-confirm-cancel">キャンセル</button>
        <button type="submit" class="btn btn-primary">次へ（ユーザーの割り当て）</button>
      </div>
    </form>`;
}

/** Shows what the import would do and resolves to the person's choices, or null when they close it. */
function confirmImport(csv: CsvRead, files: CsvFile[], project: ProjectImport, plan: ImportPlanResponse): Promise<Choices | null> {
  return new Promise((resolve) => {
    let chosen = false;
    openModal('Jooto から取り込む内容の確認', confirmHtml(csv, files, project, plan), (dlg, close) => {
      dlg.addEventListener('close', () => {
        if (!chosen) resolve(null);
      });
      dlg.querySelector<HTMLElement>('#jooto-confirm-cancel')!.onclick = close;
      const form = dlg.querySelector<HTMLFormElement>('#jooto-confirm-form')!;
      form.onsubmit = (e: SubmitEvent) => {
        e.preventDefault();
        const data = new FormData(form);
        const asNew = data.get('asNew') === 'on';
        if (existingText(plan.projects[0])?.needsNew && !asNew) {
          toast('取り込み済みのファイルです。別のプロジェクトとして取り込むときはチェックを付けてください', 'error');
          return;
        }
        const closed = new Set<string>();
        dlg.querySelectorAll<HTMLInputElement>('[data-jooto-list]').forEach((box) => {
          if (box.checked) closed.add(box.dataset.jootoList!);
        });
        chosen = true;
        close();
        resolve({
          name: String(data.get('name')).trim(),
          projectKey: String(data.get('projectKey')).trim().toUpperCase(),
          closed,
          asNew,
          timeZone: String(data.get('timeZone') || DEFAULT_TIMEZONE),
        });
      };
    });
  });
}

async function importedKeys(importId: number, kind: ImportRefKind): Promise<Set<string>> {
  const keys = new Set<string>();
  let after: string | null = '';
  while (after !== null) {
    const query = new URLSearchParams({ kind, limit: '5000', ...(after ? { after } : {}) });
    const page: ImportRefsResponse = await api(`/api/migration/imports/${importId}/refs?${query.toString()}`);
    for (const ref of page.refs) keys.add(ref.source_key);
    after = page.next;
  }
  return keys;
}

/** A dialog that says how far the import has got. */
/** The dialog that shows how far the import is, with what to say next and how to close it once the import ends. */
function progressDialog(): { show: (text: string) => void; close: () => void } {
  const close = openModal(
    'Jooto から取り込み中',
    '<p class="text-sm" id="jooto-progress" style="margin:0;" role="status">準備しています...</p>'
  );
  return {
    show: (text) => {
      const line = document.getElementById('jooto-progress');
      if (line) line.textContent = text;
    },
    close,
  };
}

/** Sends the issues in requests the server takes, halving a request it finds too large, as the CLI does. */
async function sendIssues(created: ImportCreateResponse, project: ProjectImport, progress: (text: string) => void) {
  const totals = { issues: 0, comments: 0, checklists: 0, items: 0 };
  const warnings: string[] = [];
  const fresh = created.state === 'created';
  const importedIssues = fresh ? new Set<string>() : await importedKeys(created.import_id, 'issue');
  const importedComments = fresh ? new Set<string>() : await importedKeys(created.import_id, 'comment');
  const pieces = issuesToSend(project.bundle.issues, importedIssues, importedComments).flatMap((issue) => issuePieces(issue));
  let size: number = ISSUE_REQUEST_LIMITS.issues;
  let sent = 0;
  while (sent < pieces.length) {
    const chunk = nextIssueRequest(pieces, sent, size);
    let answer: ImportIssuesResponse;
    try {
      answer = await api(`/api/migration/imports/${created.import_id}/issues`, { method: 'POST', body: { issues: chunk } });
    } catch (err) {
      if ((err as ApiError).status !== 413 || chunk.length <= 1) throw err;
      size = Math.ceil(chunk.length / 2);
      continue;
    }
    sent += chunk.length;
    for (const kind of ['issues', 'comments', 'checklists', 'items'] as const) totals[kind] += answer.inserted[kind];
    warnings.push(...answer.warnings);
    progress(`課題を送っています: ${sent} / ${pieces.length}`);
  }
  return { totals, warnings };
}

/** Imports the chosen Jooto CSV files as a new project. */
export async function importJootoCsv(fileList: FileList, chooseUserLinks: ChooseUserLinks): Promise<void> {
  const files: CsvFile[] = await Promise.all(
    Array.from(fileList, async (file) => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) }))
  );
  let csv: CsvRead;
  try {
    csv = await readJootoCsv(files, { timeZone: DEFAULT_TIMEZONE });
  } catch (err) {
    if (err instanceof JootoCsvError) {
      toast(err.message, 'error');
      return;
    }
    throw err;
  }
  const first = mapBoard(csv, null);
  const choices = await confirmImport(csv, files, first, await planFor(csv, first));
  if (!choices) return;

  // The project's name is the board's name and so part of what tells this import from another, as `--name` is.
  // Reuse the re-read CSV across both planning and final mapping so changing name or time zone parses the file only once.
  const activeCsv =
    choices.name !== csv.snapshot.boards[0].title || choices.timeZone !== DEFAULT_TIMEZONE
      ? await readJootoCsv(files, { timeZone: choices.timeZone, name: choices.name })
      : csv;
  // Planned again with the choices: the name and key may differ, and the plan says whom the server would link.
  const chosen = mapBoard(activeCsv, choices);
  const plan = await planFor(activeCsv, chosen);
  // A new name can be one imported before: ask again, as the dialog asked about the name it opened with.
  const again = choices.asNew ? null : existingText(plan.projects[0]);
  if (again?.needsNew) {
    if (!window.confirm(`${again.text}\n別のプロジェクトとして取り込みますか？`)) return;
    choices.asNew = true;
  }
  const preselected = new Map(plan.users.flatMap((user) => (user.user_id === null ? [] : [[user.ref, user.user_id] as const])));
  const people = chosen.bundle.users.map((user) => ({ ref: user.ref, name: user.name, email: user.email.toLowerCase() }));
  const links = people.length > 0 ? await chooseUserLinks(people, preselected) : {};
  if (!links) return;

  // A comment keeps its author only when the author is linked to a Tasklog user, as `tasklog import jooto run` decides.
  const linked = new Set(
    plan.users.filter((user) => (user.ref in links ? links[user.ref] !== null : user.result !== 'none')).map((user) => user.ref)
  );
  const project = mapBoard(activeCsv, choices, { isAdmin: plan.importer.is_admin, linked });
  const oversized = oversizedIssues(project.bundle.issues);
  if (oversized.length > 0) {
    toast(oversizedText(oversized), 'error');
    return;
  }
  const progress = progressDialog();
  let created: ImportCreateResponse;
  try {
    created = await api('/api/migration/imports', {
      method: 'POST',
      body: {
        project: project.bundle.project,
        users: project.bundle.users,
        issueTypes: project.bundle.issueTypes,
        statuses: project.bundle.statuses,
        categories: project.bundle.categories,
        customFields: project.bundle.customFields,
        source: project.source,
        source_project_key: project.source_project_key,
        fingerprint: project.fingerprint,
        has_ids: project.has_ids,
        user_links: links,
        ...(choices.asNew ? { as_new: true } : {}),
      },
    });
    const { totals, warnings } = await sendIssues(created, project, progress.show);
    const notes = [...csv.notes];
    if (project.excluded_viewers.length > 0) notes.push(`閲覧者 ${project.excluded_viewers.length} 人は招待していない`);
    progress.show('仕上げています...');
    await api(`/api/migration/imports/${created.import_id}/finish`, { method: 'POST', body: { notes } });
    progress.close();
    const key = created.project.project_key;
    toast(
      `Jooto から取り込みました: ${key}（課題 ${totals.issues}件 / コメント ${totals.comments}件 / チェックリスト ${totals.checklists}件）`
    );
    navigate(`/projects/${key}`);
    if (warnings.length > 0) {
      openModal(
        'Jooto からの取り込み結果',
        `<ul class="text-sm" style="margin:0;padding-left:20px;">${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`
      );
    }
  } catch (err) {
    progress.close();
    toast(`${(err as Error).message}（同じファイルをもう一度選ぶと、続きから進みます）`, 'error');
  }
}
