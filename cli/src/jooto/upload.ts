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
}

export interface UploadOptions {
  /** Files up to this size go in one request; larger ones in parts. */
  limit?: number;
  concurrency?: number;
}

const metaOf = ({ size: _size, locator: _locator, ...meta }: AttachmentToSend): ImportAttachmentMeta => meta;

async function sendOne(
  client: ImportClient,
  importId: number,
  attachment: AttachmentToSend,
  files: AttachmentFiles,
  limit: number
): Promise<ImportAttachmentResponse> {
  const meta = metaOf(attachment);
  const size = attachment.size ?? (await files.read(attachment.locator)).length;
  if (size <= limit) return client.attachment(importId, meta, await files.read(attachment.locator));

  const upload = await client.startMultipart(importId, meta, size);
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

/**
 * Sends the attachments the import does not hold yet, a few at a time. A file whose issue is missing is reported and
 * passed over; any other failure stops the sending once the files under way are done, and is thrown.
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
  const result: UploadResult = { sent: 0, skipped: attachments.length - queue.length, orphaned: [] };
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
        else failures.push(err);
      }
      progress(`添付 ${++done}/${queue.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 2, queue.length) }, worker));
  if (failures.length > 0) throw failures[0];
  return result;
}
