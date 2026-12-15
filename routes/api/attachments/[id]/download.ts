import { Buffer } from 'node:buffer';
import { defineHandler } from 'void';
import { apiContext } from '#server/context.ts';
import { requireAttachment, serveAttachment } from '#server/files.ts';
import { error, json } from '#server/http.ts';
import { servesFile } from '#server/project-share.ts';

// Download attachment. A `Range` header is answered with 206 so video players can seek.
export const GET = defineHandler(async (c) => {
  const { env, request, url } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  if (att.is_folder || !(await servesFile(c, att))) return error('ファイルが見つかりません', 404);
  if (c.get('currentUser')?.connector) {
    if (!att.is_shared_file) return error('共有ファイルが見つかりません', 404);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && offset >= att.size_bytes))
      return error('読み取り位置が範囲外です', 400);
    const limit = 48 * 1024;
    const range =
      att.size_bytes > limit || offset ? new Request(request, { headers: { Range: `bytes=${offset}-${offset + limit - 1}` } }) : request;
    const response = await serveAttachment(env, att, range, true);
    if (!response.ok) return response;
    const bytes = Buffer.from(await response.arrayBuffer());
    // Continue at a UTF-8 character boundary, even if the storage range ends inside a character.
    const text = new TextDecoder('utf-8', { ignoreBOM: true, fatal: false }).decode(bytes, {
      stream: offset + bytes.length < att.size_bytes,
    });
    const binary = url.searchParams.get('format') === 'base64' || text.includes('\0') || text.includes('\uFFFD');
    const next = offset + (binary ? bytes.length : Buffer.byteLength(text));
    return json({
      filename: att.filename,
      size_bytes: att.size_bytes,
      content_type: att.content_type,
      url: url.origin + url.pathname,
      ...(binary ? { content_base64: bytes.toString('base64') } : { text }),
      next_offset: next < att.size_bytes ? next : undefined,
    });
  }
  return serveAttachment(env, att, request, url.searchParams.get('download') === '1');
});
