import * as v from 'valibot';
import { UsageError } from '../../../spec/client.ts';
import { dig } from '../../../spec/values.ts';
import type { Io } from '../io.ts';

export type JootoFetch = (url: URL, init: RequestInit) => Promise<Response>;

const count = v.pipe(v.number(), v.integer(), v.minValue(0));
const pageInfo = v.object({
  page: v.optional(count),
  per_page: v.optional(count),
  total: v.optional(count),
  total_pages: v.optional(count),
});

const invalid = (path: string) => new UsageError(`Jooto API の応答の形式または件数を確認できません: ${path}`);
const PAGE_SIZE = 100;

/** Read-only Jooto v1 client. Only the documented host receives the Jooto key, including for file downloads. */
export function jootoApi(io: Pick<Io, 'env' | 'sleep'>, request: JootoFetch = fetch, now = Date.now) {
  const apiKey = io.env.JOOTO_API_KEY?.trim();
  if (!apiKey) throw new UsageError('--api には環境変数 JOOTO_API_KEY を設定してください');
  const auth = { 'X-Jooto-Api-Key': apiKey };
  let nextRequest = 0;
  async function get(path: string, binary = false): Promise<Response> {
    const url = new URL(`https://api.jooto.com/v1/${path}`);
    for (let attempt = 0; ; attempt++) {
      const wait = nextRequest - now();
      if (wait > 120_000) throw new UsageError('Jooto API の利用上限に達しました。時間をおいて再実行してください');
      if (wait > 0) await io.sleep(wait);
      let response: Response;
      try {
        response = await request(url, {
          method: 'GET',
          headers: { ...auth, Accept: binary ? 'application/octet-stream' : 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(60_000),
        });
      } catch {
        throw new UsageError(`Jooto API に接続できません: ${url.pathname}`);
      }
      const reset = Number(response.headers.get('X-RateLimit-Reset')) * 1000;
      if (response.headers.get('X-RateLimit-Remaining') === '0' && Number.isFinite(reset)) nextRequest = Math.max(nextRequest, reset);
      if (response.status === 200) return response;
      await response.body?.cancel();
      if (response.status !== 429 || attempt >= 3)
        throw new UsageError(`Jooto API の取得に失敗しました（HTTP ${response.status}）: ${url.pathname}`);
      const seconds = Number(response.headers.get('Retry-After'));
      nextRequest = Math.max(nextRequest, Number.isFinite(reset) ? reset : 0, now() + (seconds > 0 ? seconds : 2 ** attempt) * 1000);
    }
  }

  async function json(path: string): Promise<unknown> {
    const response = await get(path);
    try {
      return await response.json();
    } catch {
      throw invalid(path);
    }
  }

  /** CommonListResponse uses page/per_page and total/total_pages. Reject incomplete or repeated pages. */
  async function list<T extends v.GenericSchema<unknown, { id: number }>>(
    path: string,
    schema: T,
    archived?: boolean
  ): Promise<v.InferOutput<T>[]> {
    const name = path.split('/').at(-1)!;
    const result: v.InferOutput<T>[] = [];
    const ids = new Set<number>();
    let expected: number | undefined;
    let lastPage: number | undefined;
    for (let page = 1; ; page++) {
      const params = new URLSearchParams({ page: String(page), per_page: String(PAGE_SIZE), order: 'asc' });
      if (archived !== undefined) params.set('archived', String(archived));
      const data = await json(`${path}?${params.toString()}`);
      const info = v.safeParse(pageInfo, data);
      const rows = v.safeParse(v.array(schema), dig(data, name));
      if (!info.success || !rows.success) throw invalid(path);
      const { page: current, per_page: size, total, total_pages: pages } = info.output;
      if (current !== undefined && current !== page) throw invalid(path);
      expected ??= total;
      lastPage ??= pages;
      if ((total !== undefined && total !== expected) || (pages !== undefined && pages !== lastPage)) throw invalid(path);
      for (const row of rows.output) {
        if (ids.has(row.id)) throw invalid(path);
        ids.add(row.id);
        result.push(row);
      }
      const done =
        lastPage !== undefined
          ? page >= lastPage
          : expected !== undefined
            ? result.length >= expected
            : rows.output.length < (size || PAGE_SIZE);
      if (done) {
        if (expected !== undefined && result.length !== expected) throw invalid(path);
        if (lastPage === 0 && result.length > 0) throw invalid(path);
        return result;
      }
      if (rows.output.length === 0 || (expected !== undefined && result.length >= expected)) throw invalid(path);
    }
  }

  /** A file is fetched only for a direct upload. A size mismatch leaves the project resumable. */
  async function download(id: string, size: number, limit: number): Promise<Uint8Array> {
    const path = `attachments/${id}`;
    const response = await get(path, true);
    const reader = response.body?.getReader();
    if (!reader || size > limit) {
      await reader?.cancel();
      throw invalid(path);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const value: unknown = chunk.value;
        if (!(value instanceof Uint8Array) || offset + value.length > size) throw invalid(path);
        bytes.set(value, offset);
        offset += value.length;
      }
      if (offset !== size) throw invalid(path);
      return bytes;
    } finally {
      await reader.cancel();
    }
  }

  // The public schema makes the organization ID optional.
  async function organizationId(): Promise<number | undefined> {
    const result = v.safeParse(
      v.object({ id: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))) }),
      await json('organization')
    );
    if (!result.success) throw invalid('organization');
    return result.output.id;
  }

  return { list, download, organizationId };
}

export type JootoApi = ReturnType<typeof jootoApi>;
