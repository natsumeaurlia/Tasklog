/** API payloads are untyped JSON; each view reads the fields its endpoint returns. */
export type ApiData = any;

export interface ApiError extends Error {
  status: number;
  code: string;
  current?: ApiData;
  payload?: ApiData;
}

export interface ApiOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

export async function api(path: string, options: ApiOptions = {}): Promise<ApiData> {
  const opts: RequestInit & { headers: Record<string, string> } = {
    method: options.method || 'GET',
    headers: { ...options.headers },
    credentials: 'same-origin',
    signal: options.signal,
  };
  if (options.body !== undefined && !(options.body instanceof FormData)) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(options.body);
  } else if (options.body instanceof FormData) {
    opts.body = options.body;
  }

  const res = await fetch(path, opts);
  const ct = res.headers.get('Content-Type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    const message =
      typeof data?.error === 'string' ? data.error : typeof data?.error?.message === 'string' ? data.error.message : `HTTP ${res.status}`;
    const err = new Error(message) as ApiError;
    err.status = res.status;
    err.code = typeof data?.code === 'string' ? data.code : data?.error?.code || '';
    if (data && typeof data === 'object') {
      err.payload = data;
      if ('current' in data) err.current = data.current;
    }
    throw err;
  }
  return data;
}
