import { ApiError, send } from '../../../spec/client.ts';
import type { Transport } from '../../../spec/client.ts';
import type { AttachmentToSend } from '../../../importers/jooto/to-bundle.ts';
import type { Connection, Io } from '../io.ts';
import { isRecord } from './push.ts';
import type { ImportRecord } from './record.ts';
import type { AttachmentFiles } from './source.ts';

/** How many files are on their way at once. */
const PARALLEL = 2;

/** The answer's JSON, or null for one that is not JSON, which is then reported by its status. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

/** A file name as the comparison sees it: the same name in composed or decomposed form is one name. */
const nameKey = (filename: string, size: number): string => `${filename.normalize('NFC')}\0${size}`;

export interface AttachmentsSent {
  sent: number;
  /** Already on the issue though the record missed them, as when the CLI stopped right after an upload. */
  found: number;
  /** Larger than the limit once read, for a file whose size the export did not give. */
  tooLarge: string[];
}

interface Target {
  io: Io;
  connection: Connection;
  transport: Transport;
  project: { id: number; project_key: string };
  files: AttachmentFiles;
  record: ImportRecord;
  entry: string;
  maxBytes: number;
}

/** The issue's id and the attachments it holds, by the key the comparison uses, with their ids. */
async function issueFiles(target: Target, keyId: number): Promise<{ id: number; files: Map<string, number[]> }> {
  const data = await send(target.transport, { method: 'GET', path: `/api/issues/${target.project.project_key}-${keyId}`, query: {} });
  if (!isRecord(data) || !isRecord(data.issue) || typeof data.issue.id !== 'number')
    throw new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました');
  const files = new Map<string, number[]>();
  for (const attachment of Array.isArray(data.attachments) ? data.attachments : []) {
    if (!isRecord(attachment) || typeof attachment.id !== 'number') continue;
    const key = nameKey(String(attachment.filename ?? ''), Number(attachment.size_bytes));
    let ids = files.get(key);
    if (!ids) {
      ids = [];
      files.set(key, ids);
    }
    ids.push(attachment.id);
  }
  return { id: data.issue.id, files };
}

async function upload(target: Target, issueId: number, attachment: AttachmentToSend, bytes: Uint8Array): Promise<number> {
  const form = new FormData();
  form.append('file', new File([bytes], attachment.filename, { type: attachment.content_type }));
  form.append('issue_id', String(issueId));
  const res = await target.io.fetch(
    target.connection,
    `/api/projects/${encodeURIComponent(target.project.project_key)}/files/upload`,
    { method: 'POST', body: form },
    { sameOriginOnly: true }
  );
  const text = await res.text();
  const data = parseJson(text);
  if (!res.ok) {
    const failure = isRecord(data) && isRecord(data.error) ? data.error : {};
    throw new ApiError(
      res.status,
      String(failure.code ?? 'ERROR'),
      `${attachment.filename}: ${String(failure.message ?? `HTTP ${res.status}`)}`
    );
  }
  if (!isRecord(data) || !isRecord(data.attachment) || typeof data.attachment.id !== 'number')
    throw new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました');
  return data.attachment.id;
}

/**
 * Sends the attachments of one project that are not on it yet, two at a time, and records each one as its answer
 * comes, so a run that stops is picked up by the same command. Before sending to an issue, the files already on it
 * are counted by name and size: one the record missed is recorded instead of sent again.
 */
export async function sendAttachments(
  target: Target,
  attachments: readonly AttachmentToSend[],
  progress: (text: string) => void
): Promise<AttachmentsSent> {
  const result: AttachmentsSent = { sent: 0, found: 0, tooLarge: [] };
  const recordedAttachments = target.record.get(target.entry)?.attachments ?? {};

  const byIssue = new Map<number, AttachmentToSend[]>();
  let total = 0;
  for (const attachment of attachments) {
    if (Object.hasOwn(recordedAttachments, attachment.source_key)) continue;
    let list = byIssue.get(attachment.key_id);
    if (!list) {
      list = [];
      byIssue.set(attachment.key_id, list);
    }
    list.push(attachment);
    total++;
  }
  if (total === 0) return result;

  const taken = new Set(Object.values(recordedAttachments).map((entry) => entry.id));
  const foundPairs: [string, number][] = [];
  const jobs: { issueId: number; attachment: AttachmentToSend }[] = [];
  for (const [keyId, list] of byIssue) {
    const issue = await issueFiles(target, keyId);
    for (const attachment of list) {
      const existingId = issue.files.get(nameKey(attachment.filename, attachment.size ?? -1))?.find((id) => !taken.has(id));
      if (existingId !== undefined) {
        taken.add(existingId);
        foundPairs.push([attachment.source_key, existingId]);
        result.found++;
      } else {
        jobs.push({ issueId: issue.id, attachment });
      }
    }
  }
  target.record.recordAttachments(target.entry, foundPairs);

  // A failure stops taking new files but lets the one on its way finish, so the record has every file that arrived.
  let next = 0;
  let failure: unknown = null;
  const worker = async () => {
    while (failure === null && next < jobs.length) {
      const { issueId, attachment } = jobs[next++];
      try {
        // Read at most one byte past maxBytes so an unknown-size file over the limit is never buffered whole.
        const bytes = await target.files.read(attachment.locator!, 0, target.maxBytes + 1);
        if (bytes.byteLength > target.maxBytes) {
          result.tooLarge.push(attachment.filename);
          continue;
        }
        target.record.recordAttachment(target.entry, attachment.source_key, await upload(target, issueId, attachment, bytes));
        result.sent++;
        progress(`添付ファイル ${result.sent + result.found}/${total}`);
      } catch (err) {
        failure ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, worker));
  if (failure !== null) throw failure;
  return result;
}
