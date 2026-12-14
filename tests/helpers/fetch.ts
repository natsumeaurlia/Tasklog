/** Extracts the request URL from any `fetch` input without falling back to `[object Request]`. */
export function requestUrl(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

/** Reads the effective headers of a `fetch` call, falling back to `Request.headers` when `init.headers` is omitted. */
export function requestHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
  return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
}
