import { isDiagramBundle, MAX_BUNDLE_BYTES, MAX_BUNDLE_REQUEST_BYTES } from '../../spec/diagrams/bundle.ts';
import { MAX_PAGES } from '../../spec/diagrams/scene.ts';
import { inputBody, type DiagramContext } from './api.ts';
import { invalid, tooLarge } from './errors.ts';
import { limitedBytes, readBlob, sha256, storeBlob } from './storage.ts';

export type Bundle = Map<string, Uint8Array>;

/** Only source, manifest and PNGs may travel with a save. Assets always require their own grants. */
export async function revisionInput(ctx: DiagramContext): Promise<{ body: Record<string, unknown>; files?: Bundle }> {
  const type = ctx.request.headers.get('Content-Type') ?? '';
  if (!isDiagramBundle(type)) return { body: await inputBody(ctx) };
  // Bound the entire envelope before parsing, including chunked bodies and repeated fields.
  const bytes = await limitedBytes(ctx.request, MAX_BUNDLE_REQUEST_BYTES);
  const files: Bundle = new Map();
  let body: unknown;
  let size = 0;
  try {
    const form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData();
    for (const [id, value] of form) {
      if (id === 'metadata' && typeof value === 'string' && body === undefined) {
        body = JSON.parse(value);
        continue;
      }
      if (typeof value === 'string' || !value.size || !/^b_[spm]_[0-9a-f]{64}$/.test(id) || files.has(id)) return invalid();
      size += value.size;
      if (size > MAX_BUNDLE_BYTES || files.size >= MAX_PAGES * 2 + 2) return tooLarge();
      const data = new Uint8Array(await value.arrayBuffer());
      if ((await sha256(data)) !== id.slice(4)) return invalid('送信した内容と SHA-256 が一致しません');
      files.set(id, data);
    }
  } catch (err) {
    if (err instanceof TypeError || err instanceof SyntaxError) return invalid();
    throw err;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !files.size) return invalid();
  return { body: Object.fromEntries(Object.entries(body)), files };
}

export function revisionBytes(storage: R2Bucket, id: string, blob: string, files?: Bundle, rev?: number) {
  if (!files) return readBlob(storage, id, blob, rev);
  return files.get(blob) ?? invalid('図のデータが不足しています');
}

/** Only write the files described by the validated manifest. No staged grants or receipts are needed. */
export async function storeBundle(storage: R2Bucket, id: string, files: Bundle, expected: string[]) {
  const ids = [...new Set(expected)];
  if (files.size !== ids.length || ids.some((key) => !files.has(key))) return invalid();
  for (let i = 0; i < ids.length; i += 4) {
    await Promise.all(ids.slice(i, i + 4).map((key) => storeBlob(storage, id, key, files.get(key)!)));
  }
}
