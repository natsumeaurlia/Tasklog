import { asText, isRecord } from '../spec/values.ts';
import type { RequestBody } from './types.ts';

export { asText };

export function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

export const CONFLICT_MESSAGE = '他のメンバーによって更新されています。最新の内容を確認してください。';

export function error(message: string, status = 400, code = 'ERROR', extraHeaders: Record<string, string> = {}): Response {
  return json({ error: { code, message } }, status, extraHeaders);
}

export function conflict(current: unknown, message = CONFLICT_MESSAGE): Response {
  return json({ error: message, code: 'CONFLICT', current }, 409);
}

export async function parseBody(request: Request): Promise<RequestBody> {
  const ct = request.headers.get('Content-Type') || '';
  if (ct.includes('application/json')) {
    try {
      const body = await request.json<RequestBody | null>();
      return typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {};
    } catch {
      return {};
    }
  }
  if (ct.includes('application/x-www-form-urlencoded')) {
    const fd = await request.formData();
    return Object.fromEntries(fd.entries());
  }
  return {};
}

/**
 * Parses a JSON or form request body while distinguishing malformed JSON from an empty body.
 * Returns `null` when a JSON request cannot be parsed or is not a plain object.
 */
export async function parseBodyStrict(request: Request): Promise<RequestBody | null> {
  const ct = request.headers.get('Content-Type') || '';
  if (ct.includes('application/json')) {
    const raw = (await request.text()).trim();
    if (!raw) return {};
    try {
      const body: unknown = JSON.parse(raw);
      return isRecord(body) ? body : null;
    } catch {
      return null;
    }
  }
  return parseBody(request);
}

export function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get('Cookie') || '';
  const map: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map[k] = decodeURIComponent(v);
  }
  return map;
}

export function nowSql(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Produces a UTC timestamp strictly greater than `previous` so back-to-back updates within the same wall-clock second
 * still get distinct `updated_at` values for optimistic locking while preserving lexicographical sort order.
 */
export function nextUpdatedAt(previous: string | null | undefined): string {
  const now = nowSql();
  if (!previous || now > previous) return now;
  const iso = previous.includes('T') ? previous : previous.replace(' ', 'T') + 'Z';
  const baseMs = Date.parse(iso);
  const nextDate = Number.isNaN(baseMs) ? new Date(Date.now() + 1) : new Date(baseMs + 1);
  return nextDate.toISOString().replace('T', ' ').slice(0, 23);
}

export function extractIssueKeys(text: string | null | undefined): string[] {
  if (!text) return [];
  const matches = text.match(/\b([A-Z][A-Z0-9_]{1,19}-\d+)\b/g) || [];
  return [...new Set(matches)];
}

export function extractMentions(text: string | null | undefined): string[] {
  if (!text) return [];
  const matches: string[] = [];
  const re = /(?:^|[\s(])@([a-zA-Z0-9_.-]{2,32})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    matches.push(m[1]);
  }
  return [...new Set(matches)];
}

// A spreadsheet runs a text cell that starts with one of these as a formula, but reads a plain number as a number.
// Text already behind quotes gets one more, so the import taking one off gives back what was written.
const FORMULA_START = /^'*[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?$/;

export function csvEscape(val: unknown): string {
  let s = asText(val);
  if (typeof val !== 'number' && FORMULA_START.test(s) && !PLAIN_NUMBER.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function csvUnguard(cell: string): string {
  return cell.startsWith("'") && FORMULA_START.test(cell.slice(1)) ? cell.slice(1) : cell;
}

export function sanitizeProjectKey(raw: unknown): string {
  return asText(raw)
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '')
    .slice(0, 20);
}

export function isValidHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(value);
}

/** Parsed JSON columns are untyped; callers check the shape they need. */
export function safeJsonParse(str: unknown, fallback: any): any {
  if (str == null || str === '') return fallback;
  if (typeof str === 'object') return str;
  try {
    return JSON.parse(str as string);
  } catch {
    return fallback;
  }
}
