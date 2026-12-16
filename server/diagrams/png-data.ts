import { Buffer } from 'node:buffer';
import { crc32 } from 'node:zlib';
import { invalid, tooLarge } from './errors.ts';

/** Called after pngSize has checked boundaries, dimensions, IHDR and IEND. */
export function pngData(bytes: Uint8Array, publishing = false) {
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Buffer[] = [];
  let ended = false;
  let palette = false;
  const color = png[25];
  let count = 0;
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
      if (type === 'PLTE') {
        const count = png.readUInt32BE(offset) / 3;
        if (
          palette ||
          parts.length ||
          color === 0 ||
          color === 4 ||
          !Number.isInteger(count) ||
          count < 1 ||
          count > 256 ||
          (color === 3 && count > 2 ** png[24])
        )
          return invalid();
        palette = true;
      }
      if (!/^[A-Za-z]{4}$/.test(type) || (/^[A-Z]/.test(type) && !/^(?:IHDR|IEND|PLTE)$/.test(type))) return invalid();
      // A published crop must reproduce transparency and orientation without guessing.
      if (publishing && /^(?:tRNS|eXIf|acTL|fcTL|fdAT)$/.test(type)) return invalid('静止画のRGBまたはRGBAのPNGを使用してください');
    }
    offset = end + 4;
  }
  if (color === 3 && !palette) return invalid();
  return parts;
}

const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function* scanlines(bytes: Uint8Array, width: number, height: number) {
  const depth = bytes[24];
  const color = bytes[25];
  const channels = [1, 0, 3, 1, 2, 0, 4][color];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || (color === 3 && depth > 8) || (channels > 1 && depth < 8)) return invalid();
  const passes = bytes[28] ? adam7 : [[0, 0, 1, 1]];
  for (const [left, top, dx, dy] of passes) {
    if (left >= width) continue;
    const stride = 1 + Math.ceil((Math.ceil((width - left) / dx) * depth * channels) / 8);
    for (let y = top; y < height; y += dy) yield stride;
  }
}

/** Only the row lengths and filter bytes are needed. Never allocate the full expanded bitmap. */
export async function validatePngData(bytes: Uint8Array, { width, height }: { width: number; height: number }) {
  const rows = scanlines(bytes, width, height);
  const parts = pngData(bytes);
  let part = 0;
  let offset = 0;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      while (part < parts.length && offset >= parts[part].length) {
        part++;
        offset = 0;
      }
      if (part >= parts.length) return controller.close();
      controller.enqueue(new Uint8Array(parts[part].subarray(offset, offset + 8192)));
      offset += 8192;
    },
  });
  const reader = stream.pipeThrough(new DecompressionStream('deflate')).getReader();
  let remaining = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let start = 0; start < value.byteLength;) {
        if (!remaining) {
          const row = rows.next();
          if (row.done || value[start] > 4) return invalid();
          remaining = row.value;
        }
        const n = Math.min(value.length - start, remaining);
        start += n;
        remaining -= n;
      }
    }
    if (remaining || !rows.next().done) return invalid();
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    // The stream can already be errored after a zlib checksum failure.
    await reader.cancel().catch(() => undefined);
    return invalid('PNGの画素データが正しくありません');
  }
}
