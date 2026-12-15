import { ApiError } from '../../../spec/client.ts';
import type { Transport } from '../../../spec/client.ts';
import type { Prepared } from '../import-jooto.ts';
import type { Connection, Io } from '../io.ts';
import { sendProject, withImportId } from './push.ts';
import type { ImportResult, ProjectAction } from './push.ts';
import { ImportRecord } from './record.ts';
import { SKIP_TEXT, isLost, skippedByReason } from './report.ts';
import type { JootoSource } from './source.ts';
import { sendAttachments } from './upload.ts';
import type { AttachmentsSent } from './upload.ts';

/** What a project can go on to once the run has not stopped. */
export type Go = Exclude<ProjectAction, { action: 'stop' }>;

/** Where a push sends: the server, the record of what it sent, and the files of the export. */
export interface Push {
  io: Io;
  connection: Connection;
  transport: Transport;
  record: ImportRecord;
  files: JootoSource['files'];
  maxBytes: number;
}

/** What one project of a push came to. */
export interface ProjectOutcome {
  name: string;
  state: 'imported' | 'skipped' | 'resumed';
  project: { id: number; project_key: string };
  counts: ImportResult['counts'] | null;
  users: ImportResult['users'] | null;
  attachments: { sent: number; found: number };
  warnings: string[];
}

/** Makes the project in one request, with the record at `sending` until the answer tells what was made. */
async function sendNew(push: Push, prepared: Prepared, entry: string) {
  const { io, record } = push;
  record.set(entry, { status: 'sending', import_id: prepared.importId, attachments: {} });
  io.err(`Tasklog へ送信中: ${prepared.key}（${prepared.project.name}）...`);
  try {
    const result = await sendProject(push.transport, withImportId(prepared.project.bundle, prepared.importId), prepared.links);
    return { result, project: { id: result.project.id, project_key: result.project.project_key } };
  } catch (err) {
    // The server answers 401 and 403 before the import writes anything, so nothing was made.
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) record.delete(entry);
    else io.err(`送信の結果が分かりません: ${prepared.key}。同じコマンドをもう一度実行すると、Tasklog の状態を確かめてから続けます`);
    throw err;
  }
}

/** Sends the attachments not sent yet to the project. */
async function sendFiles(push: Push, prepared: Prepared, project: ProjectOutcome['project'], entry: string, warn: (text: string) => void) {
  const { io, files } = push;
  if (prepared.send.length === 0 || !files) return { sent: 0, found: 0, tooLarge: [] };
  let sent: AttachmentsSent;
  try {
    sent = await sendAttachments({ ...push, files, project, entry }, prepared.send, (text) => io.err(`${project.project_key}: ${text}`));
  } catch (err) {
    io.err(`${project.project_key}: 添付ファイルの送信が途中で止まりました。同じコマンドをもう一度実行すると、続きから送ります`);
    throw err;
  }
  if (sent.found > 0) io.err(`${project.project_key}: 前回送り終えていた添付ファイル ${sent.found} 件は送り直しませんでした`);
  for (const file of sent.tooLarge) warn(`${file.filename} は読み込むと 25MB を超えていたため送りませんでした`);
  return sent;
}

/** Sends one project, or only what is left of it, and keeps the record up to date at each step. */
export async function pushProject(push: Push, prepared: Prepared, action: Go): Promise<ProjectOutcome> {
  const { io, record } = push;
  const { name } = prepared.project;
  const entry = ImportRecord.entryKey(prepared.project.source_project_key, prepared.key);
  const warnings: string[] = [];
  const warn = (warning: string) => {
    io.err(`警告: ${warning}`);
    warnings.push(warning);
  };
  if (action.action === 'skip') {
    io.err(
      `${name}: 取り込み済みのため飛ばしました（${action.project.project_key}。もう一度作るには --target-key で別のキーを指定してください）`
    );
    return { name, state: 'skipped', project: action.project, counts: null, users: null, attachments: { sent: 0, found: 0 }, warnings };
  }

  const { result, project } = action.action === 'new' ? await sendNew(push, prepared, entry) : { result: null, project: action.project };
  if (action.action === 'resume' && action.confirmed) io.err(`${project.project_key}: 前回の送信で作られていたプロジェクトを使います`);
  if (action.action === 'new' || action.confirmed) {
    if (project.project_key !== prepared.key)
      warn(`プロジェクトキー ${prepared.key} は使われていたため、${project.project_key} として取り込みました`);
    record.set(entry, { ...record.get(entry)!, status: 'imported', project });
  }
  // Free issue payloads before uploading attachments.
  prepared.project.bundle.issues = [];
  const sent = await sendFiles(push, prepared, project, entry, warn);
  for (const { reason, files } of skippedByReason(prepared.skipped, isLost))
    warn(`${project.project_key}: ${SKIP_TEXT[reason]} ${files.length} 個（${files.join('、')}）。Home の Wiki にも書きました`);
  // The Wiki reflects the plan; the final report also includes changes observed while transferring.
  if (sent.tooLarge.length) {
    const missed = new Set(sent.tooLarge);
    prepared.send = prepared.send.filter((file) => !missed.has(file));
    for (const attachment of missed) prepared.skipped.push({ attachment, reason: 'too_large' });
  }
  record.set(entry, { ...record.get(entry)!, status: 'done' });
  const counts = result?.counts ?? null;
  const users = result?.users ?? null;
  return {
    name,
    state: action.action === 'new' ? 'imported' : 'resumed',
    project,
    counts,
    users,
    attachments: { sent: sent.sent, found: sent.found },
    warnings,
  };
}
