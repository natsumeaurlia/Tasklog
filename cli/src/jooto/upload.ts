import { ApiError } from '../../../spec/client.ts';
import { SINGLE_UPLOAD_LIMIT } from '../../../importers/bundle.ts';
import type { ImportAttachmentMeta, ImportAttachmentResponse } from '../../../importers/bundle.ts';
import type { AttachmentToSend } from '../../../importers/jooto/to-bundle.ts';
import type { ImportClient } from './client.ts';
import type { AttachmentFiles } from './source.ts';

export interface UploadResult {
  sent: number;
  /** Imported before, or their issue was deleted in Tasklog since. */
  skipped: number;
  /** The names of files whose issue the import does not hold. */
  orphaned: string[];
  /** The names of files larger than the server takes. */
  tooLarge: string[];
}

export interface UploadOptions {
  /** Files up to this size go in one request; larger ones in parts. */
  limit?: number;
  concurrency?: number;
}

const metaOf = ({ size: _size, locator: _locator, ...meta }: AttachmentToSend): ImportAttachmentMeta => meta;

/**
 * What the server answers when an upload in parts can only go on from its start: the upload is gone (it was completed
 * by a request whose answer was lost, or dropped after a failure), a part never arrived, or two starts crossed.
 */
const RESTART_CODES: ReadonlySet<string> = new Set(['IMPORT_UPLOAD_NOT_FOUND', 'IMPORT_PARTS_MISSING', 'IMPORT_UPLOAD_CONFLICT']);

async function sendInParts(
  client: ImportClient,
  importId: number,
  attachment: AttachmentToSend,
  files: AttachmentFiles,
  size: number
): Promise<ImportAttachmentResponse> {
  const upload = await client.startMultipart(importId, metaOf(attachment), size);
  if ('skipped' in upload) return upload;
  // A resumed upload names the parts the server holds; they are read past and not sent again.
  const held = new Set(upload.uploaded_parts);
  let part = 0;
  for await (const piece of files.pieces(attachment.locator, upload.part_size)) {
    part++;
    if (!held.has(part)) await client.part(importId, upload.upload_id, part, piece);
  }
  return client.completeMultipart(importId, upload.upload_id);
}

async function sendOne(
  client: ImportClient,
  importId: number,
  attachment: AttachmentToSend,
  files: AttachmentFiles,
  limit: number
): Promise<ImportAttachmentResponse> {
  let content: Uint8Array | null = null;
  let size = attachment.size;
  if (size === null) {
    content = await files.read(attachment.locator);
    size = content.length;
  }
  if (size <= limit) return client.attachment(importId, metaOf(attachment), content ?? (await files.read(attachment.locator)));
  content = null;
  try {
    return await sendInParts(client, importId, attachment, files, size);
  } catch (err) {
    if (!(err instanceof ApiError && RESTART_CODES.has(err.code))) throw err;
    // Starting again asks the server where the file stands: imported already, the parts it holds, or a new upload.
    return sendInParts(client, importId, attachment, files, size);
  }
}

/**
 * Sends the attachments the import does not hold yet, a few at a time. A file whose issue is missing, or that is larger
 * than the server takes, is reported and passed over; any other failure stops the sending once the files under way are
 * done, and is thrown.
 */
export async function sendAttachments(
  client: ImportClient,
  importId: number,
  attachments: readonly AttachmentToSend[],
  files: AttachmentFiles,
  progress: (text: string) => void,
  options: UploadOptions = {}
): Promise<UploadResult> {
  const limit = options.limit ?? SINGLE_UPLOAD_LIMIT;
  const held = await client.refs(importId, 'attachment');
  const queue = attachments.filter((attachment) => !held.has(attachment.source_key));
  const result: UploadResult = { sent: 0, skipped: attachments.length - queue.length, orphaned: [], tooLarge: [] };
  let next = 0;
  let done = 0;
  const failures: unknown[] = [];

  const worker = async (): Promise<void> => {
    while (failures.length === 0 && next < queue.length) {
      const attachment = queue[next++];
      try {
        const answer = await sendOne(client, importId, attachment, files, limit);
        if ('skipped' in answer) result.skipped++;
        else result.sent++;
      } catch (err) {
        if (err instanceof ApiError && err.code === 'IMPORT_ISSUE_NOT_FOUND') result.orphaned.push(attachment.filename);
        else if (err instanceof ApiError && err.code === 'IMPORT_FILE_TOO_LARGE') result.tooLarge.push(attachment.filename);
        else failures.push(err);
      }
      progress(`添付 ${++done}/${queue.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 2, queue.length) }, worker));
  if (failures.length > 0) throw failures[0];
  return result;
}
