import { MIMEType } from 'node:util';
import { defineHandler } from 'void';
import { parseByteRange } from '#server/byte-range.ts';
import { apiContext } from '#server/context.ts';
import { attachmentContentType, requireAttachment } from '#server/files.ts';
import { error } from '#server/http.ts';

/** Types a browser shows from the app's own origin without running anything the uploader wrote. */
const SHOWN_INLINE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|application\/pdf|text\/plain|(audio|video)\/[\w.-]+)$/;

const TOKEN = /^[\w!#$%&'*+.^`|~-]+$/;

// Rebuild from parsed parts, keeping only parameters whose value is a token, so a parameter cannot carry a second type.
// SVG keeps its image type for `<img>`, while other non-inline types use octet-stream so `nosniff` blocks `<script>` and `<link>`.
function servedType(contentType: string): string {
  let mime;
  try {
    mime = new MIMEType(contentType);
  } catch {
    return 'application/octet-stream';
  }
  if (!SHOWN_INLINE.test(mime.essence) && !/^image\/[\w.+-]+$/.test(mime.essence)) return 'application/octet-stream';
  return [mime.essence, ...[...mime.params].filter(([, value]) => TOKEN.test(value)).map((p) => p.join('='))].join('; ');
}

const MISSING_IN_STORAGE = 'ストレージ上にファイルが見つかりません';

// Download attachment. A `Range` header is answered with 206 so video players can seek.
export const GET = defineHandler(async (c) => {
  const { env, url } = apiContext(c);
  const { denied, att } = await requireAttachment(c);
  if (denied) return denied;
  if (att.is_folder) return error('ファイルが見つかりません', 404);

  const contentType = servedType(attachmentContentType(att.content_type, att.filename));
  const inline = url.searchParams.get('download') !== '1' && SHOWN_INLINE.test(contentType.split(';')[0]);
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.filename)}`);
  // The uploader chooses the type. HTML or SVG opened as a page of this origin would run its scripts with the reader's session.
  if (!inline) headers.set('Content-Security-Policy', "sandbox; default-src 'none'");

  const key = att.r2_key!;
  const rangeHeader = c.req.header('Range');
  if (rangeHeader === undefined) {
    const obj = await env.STORAGE.get(key);
    if (!obj) return error(MISSING_IN_STORAGE, 404);
    headers.set('Content-Length', String(obj.size));
    return new Response(obj.body, { headers });
  }

  const head = await env.STORAGE.head(key);
  if (!head) return error(MISSING_IN_STORAGE, 404);
  const range = parseByteRange(rangeHeader, head.size);
  if (!range) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${head.size}`, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  const length = range.end - range.start + 1;
  const obj = await env.STORAGE.get(key, { range: { offset: range.start, length } });
  if (!obj) return error(MISSING_IN_STORAGE, 404);
  headers.set('Content-Range', `bytes ${range.start}-${range.end}/${head.size}`);
  headers.set('Content-Length', String(length));
  return new Response(obj.body, { status: 206, headers });
});
