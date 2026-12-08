import { ApiError } from '../../../spec/client.ts';
import type { ApiRequest, ApiResponse, Transport } from '../../../spec/client.ts';
import type {
  ImportAttachmentMeta,
  ImportAttachmentResponse,
  ImportCreateRequest,
  ImportCreateResponse,
  ImportExistsBody,
  ImportIssuesResponse,
  ImportMultipartStartResponse,
  ImportPlanRequest,
  ImportPlanResponse,
  ImportRefKind,
  ImportRefsResponse,
  BundleIssue,
} from '../../../importers/bundle.ts';
import { ConnectionError } from '../http.ts';
import type { Connection, Io } from '../io.ts';

/** The waits before each retry of a request the server failed or could not take. */
export const RETRY_DELAYS_MS: readonly number[] = [1000, 4000, 16000];

/** A request failed every time it was sent: the server answered 5xx or could not be reached. */
export class RetryExhaustedError extends Error {
  constructor(what: string, cause: string) {
    super(`${what}に失敗しました（${RETRY_DELAYS_MS.length + 1} 回送りました。${cause}）`);
    this.name = 'RetryExhaustedError';
  }
}

export type Sleep = (ms: number) => Promise<void>;

/** An answer's JSON, or its text when it is not JSON. */
function parseAnswer(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const failureOf = (response: ApiResponse): ApiError => {
  const failure = (response.data as { error?: { code?: string; message?: string } } | null)?.error;
  return new ApiError(response.status, failure?.code ?? 'ERROR', failure?.message ?? `HTTP ${response.status}`);
};

/** The calls of the chunked import API, `/api/migration/imports`. */
export class ImportClient {
  private readonly io: Io;
  private readonly connection: Connection;
  private readonly sleep: Sleep;
  private readonly transport: Transport;

  constructor(io: Io, connection: Connection, sleep: Sleep) {
    this.io = io;
    this.connection = connection;
    this.sleep = sleep;
    this.transport = io.connect(connection);
  }

  /** Sends a request, again after each wait while the server fails or cannot be reached. A 4xx answer is returned. */
  private async retrying(what: string, send: () => Promise<ApiResponse>): Promise<ApiResponse> {
    let cause = '';
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) await this.sleep(RETRY_DELAYS_MS[attempt - 1]);
      try {
        const response = await send();
        if (response.status < 500) return response;
        cause = `HTTP ${response.status}`;
      } catch (err) {
        if (!(err instanceof ConnectionError)) throw err;
        cause = err.message;
      }
    }
    throw new RetryExhaustedError(what, cause);
  }

  private async json<T>(what: string, request: ApiRequest): Promise<T> {
    const response = await this.retrying(what, () => this.transport(request));
    if (response.status >= 400) throw failureOf(response);
    return response.data as T;
  }

  plan(body: ImportPlanRequest): Promise<ImportPlanResponse> {
    return this.json('取り込みの計画の取得', { method: 'POST', path: '/api/migration/imports/plan', query: {}, body: { ...body } });
  }

  /** Starts or resumes the import of one project; `exists` names the project when it was imported already and cannot be added to. */
  async create(body: ImportCreateRequest): Promise<ImportCreateResponse | { exists: string }> {
    const request: ApiRequest = { method: 'POST', path: '/api/migration/imports', query: {}, body: { ...body } };
    const response = await this.retrying('取り込みの開始', () => this.transport(request));
    if (response.status === 409) {
      const data = response.data as Partial<ImportExistsBody> | null;
      if (data?.error?.code === 'IMPORT_EXISTS') return { exists: data.project_key ?? '' };
    }
    if (response.status >= 400) throw failureOf(response);
    return response.data as ImportCreateResponse;
  }

  /** Every source key of a kind the import holds. */
  async refs(importId: number, kind: ImportRefKind): Promise<Set<string>> {
    const keys = new Set<string>();
    let after: string | null = '';
    while (after !== null) {
      const query: Record<string, string> = { kind, limit: '5000', ...(after ? { after } : {}) };
      const page: ImportRefsResponse = await this.json('取り込み済みのキーの取得', {
        method: 'GET',
        path: `/api/migration/imports/${importId}/refs`,
        query,
      });
      for (const ref of page.refs) keys.add(ref.source_key);
      after = page.next;
    }
    return keys;
  }

  issues(importId: number, issues: BundleIssue[]): Promise<ImportIssuesResponse> {
    return this.json('課題の送信', { method: 'POST', path: `/api/migration/imports/${importId}/issues`, query: {}, body: { issues } });
  }

  finish(importId: number, notes: string[]): Promise<unknown> {
    return this.json('取り込みの完了', { method: 'POST', path: `/api/migration/imports/${importId}/finish`, query: {}, body: { notes } });
  }

  /** Sends bytes as they are, with their length, and reads the JSON answer. */
  private async sendBytes(what: string, method: 'PUT', path: string, body: Uint8Array): Promise<unknown> {
    const response = await this.retrying(what, async () => {
      const answer = await this.io.fetch(this.connection, path, {
        method,
        // fetch sets Content-Length from the bytes; the server needs it to store the body as it streams in.
        headers: { 'Content-Type': 'application/octet-stream', Accept: 'application/json' },
        body: body as Uint8Array<ArrayBuffer>,
      });
      return { status: answer.status, data: parseAnswer(await answer.text()) };
    });
    if (response.status >= 400) throw failureOf(response);
    return response.data;
  }

  async attachment(importId: number, meta: ImportAttachmentMeta, content: Uint8Array): Promise<ImportAttachmentResponse> {
    const query = new URLSearchParams(Object.entries(meta).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    return (await this.sendBytes(
      `添付「${meta.filename}」の送信`,
      'PUT',
      `/api/migration/imports/${importId}/attachments?${query.toString()}`,
      content
    )) as ImportAttachmentResponse;
  }

  startMultipart(importId: number, meta: ImportAttachmentMeta, size: number): Promise<ImportMultipartStartResponse> {
    return this.json(`添付「${meta.filename}」の分割送信の開始`, {
      method: 'POST',
      path: `/api/migration/imports/${importId}/attachments/multipart`,
      query: {},
      body: { ...meta, size },
    });
  }

  async part(importId: number, upload: number, partNumber: number, content: Uint8Array): Promise<void> {
    await this.sendBytes(
      `添付の第 ${partNumber} パートの送信`,
      'PUT',
      `/api/migration/imports/${importId}/attachments/multipart/${upload}/parts/${partNumber}`,
      content
    );
  }

  completeMultipart(importId: number, upload: number): Promise<ImportAttachmentResponse> {
    return this.json('添付の分割送信の完了', {
      method: 'POST',
      path: `/api/migration/imports/${importId}/attachments/multipart/${upload}/complete`,
      query: {},
    });
  }
}
