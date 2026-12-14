import { Buffer } from 'node:buffer';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { insidePixels, MAX_PUBLIC_SOURCE_PIXELS, MAX_PUBLIC_CROP_PIXELS, type CropRegion } from '../../spec/diagrams/public-region.ts';
import { invalid, tooLarge } from './errors.ts';
import { pngSize, type ManifestPage } from './storage.ts';

type Raster = Pick<ManifestPage, 'worldBounds' | 'pixelWidth' | 'pixelHeight'>;

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const MAX_CROP_BYTES = 5 * 1024 * 1024;

/** Only pixels entirely inside the selected world rectangle can be published. */
export function cropPixels(page: Raster, region: CropRegion) {
  const { pixelWidth, pixelHeight, worldBounds } = page;
  if (pixelWidth * pixelHeight > MAX_PUBLIC_SOURCE_PIXELS || Math.max(pixelWidth, pixelHeight) > 4096) return tooLarge();
  const rect = insidePixels(worldBounds, pixelWidth, pixelHeight, region);
  if (!rect) return invalid('ページ内の一部を1画素以上選んでください');
  if (rect.width * rect.height > MAX_PUBLIC_CROP_PIXELS) return tooLarge();
  return rect;
}

function decodeData(bytes: Uint8Array, expected: number): Buffer {
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Buffer[] = [];
  let ended = false;
  let count = 0;
  // pngSize has already checked boundaries, the leading IHDR and the terminal IEND.
  for (let offset = 8; offset < png.length;) {
    if (++count > 4096) return tooLarge();
    const end = offset + 8 + png.readUInt32BE(offset);
    const type = png.toString('latin1', offset + 4, offset + 8);
    if (crc32(png.subarray(offset + 4, end)) !== png.readUInt32BE(end)) return invalid();
    if (type === 'IDAT') {
      if (ended) return invalid();
      parts.push(png.subarray(offset + 8, end));
    } else {
      if (parts.length) ended = true;
      // Unsupported transparency, animation and critical extensions must never be silently reinterpreted.
      if (/^(?:tRNS|eXIf|acTL|fcTL|fdAT)$/.test(type) || (/^[A-Z]/.test(type) && !/^(?:IHDR|IEND|PLTE)$/.test(type)))
        return invalid('静止画のRGBまたはRGBAのPNGを使用してください');
    }
    offset = end + 4;
  }
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(parts), { maxOutputLength: expected });
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return invalid('PNGを展開できません');
  }
  if (raw.length !== expected) return invalid('PNGの画素数が一致しません');
  return raw;
}

function paeth(a: number, b: number, c: number) {
  const da = Math.abs(b - c);
  const db = Math.abs(a - c);
  const dc = Math.abs(a + b - 2 * c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

function chunk(type: 'IHDR' | 'IDAT' | 'IEND', content: Buffer) {
  const out = Buffer.alloc(12 + content.length);
  out.writeUInt32BE(content.length);
  out.write(type, 4, 'ascii');
  content.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

/**
 * Decode the bounded, non-interlaced 8-bit RGB(A) subset produced by the editor.
 * Scanline filters can refer to pixels outside the target; undo them before copying.
 * Only fresh IHDR, IDAT and IEND chunks are emitted. Never splice source IDAT data.
 */
export function cropPng(bytes: Uint8Array, page: Raster, region: CropRegion) {
  const rect = cropPixels(page, region);
  if (bytes.length > 10 * 1024 * 1024) return tooLarge();
  const dims = pngSize(bytes);
  if (page.pixelWidth !== dims.width || page.pixelHeight !== dims.height) return invalid('プレビューの寸法が一致しません');
  const color = bytes[25];
  if (bytes[24] !== 8 || (color !== 2 && color !== 6) || bytes[28] !== 0)
    return invalid('8ビットのRGBまたはRGBAの非インターレースPNGを使用してください');
  const channels = color === 6 ? 4 : 3;
  const stride = 1 + dims.width * channels;
  const rowBytes = rect.width * channels;
  const raw = decodeData(bytes, stride * dims.height);
  const rows = Buffer.alloc((1 + rowBytes) * rect.height);
  for (let y = 0; y < dims.height; ++y) {
    const start = stride * y;
    const filter = raw[start];
    if (filter > 4) return invalid();
    if (y >= rect.top + rect.height) continue;
    if (filter !== 0) {
      const end = start + 1 + (rect.left + rect.width) * channels;
      for (let i = start + 1; i < end; ++i) {
        const left = i > start + channels ? raw[i - channels] : 0;
        const up = y ? raw[i - stride] : 0;
        const corner = y && i > start + channels ? raw[i - stride - channels] : 0;
        raw[i] += filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, corner);
      }
    }
    if (y < rect.top) continue;
    const from = start + 1 + rect.left * channels;
    const to = (y - rect.top) * (1 + rowBytes) + 1;
    raw.copy(rows, to, from, from + rowBytes);
    if (channels === 4) {
      // Discard invisible RGB channels without changing subsequent filter predictors.
      for (let i = to; i < to + rowBytes; i += 4) if (rows[i + 3] === 0) rows.fill(0, i, i + 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(rect.width, 0);
  header.writeUInt32BE(rect.height, 4);
  header[8] = 8;
  header[9] = color;
  const png = Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 3 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  if (png.byteLength > MAX_CROP_BYTES) return tooLarge();
  return { png, width: rect.width, height: rect.height };
}
