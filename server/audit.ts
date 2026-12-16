import { sql, type SQL } from 'drizzle-orm';
import { nowSql } from './http.ts';
import { orm } from './orm.ts';
import { auditLogs } from './schema.ts';
import type { AuthUser } from './types.ts';

/** Every category an audit log row can carry, with the label the audit log screen and its CSV show. */
export const AUDIT_CATEGORIES = [
  { id: 'auth', label: '認証' },
  { id: 'security', label: 'セキュリティ' },
  { id: 'user', label: 'ユーザー' },
  { id: 'org', label: '組織設定' },
  { id: 'space', label: 'スペース' },
  { id: 'project', label: 'プロジェクト' },
  { id: 'issue', label: '課題' },
  { id: 'wiki', label: 'Wiki・ドキュメント' },
  { id: 'file', label: 'ファイル' },
  { id: 'git', label: 'Git' },
  { id: 'team', label: 'チーム' },
  { id: 'webhook', label: 'Webhook' },
  { id: 'import', label: 'インポート' },
  { id: 'ai', label: 'AI' },
  { id: 'general', label: 'その他' },
] as const;

export type AuditCategory = (typeof AUDIT_CATEGORIES)[number]['id'];

export interface AuditLogInput {
  user?: Pick<AuthUser, 'id' | 'name' | 'email'> | null;
  action: string;
  category?: string;
  target?: string;
  details?: Record<string, unknown>;
  request?: Request | null;
}

// Rows are kept for good and anyone can add one (a failed sign-in records the login typed), so free text is cut to this.
export const AUDIT_TEXT_MAX_LENGTH = 512;

// The audit log list reads these columns through SQLite's substr, which stops at a NUL. A cut between the two
// halves of an emoji would leave a lone surrogate, which D1 stores as invalid UTF-8.
function cut(text: string): string {
  return text
    .replaceAll('\0', '\u{FFFD}')
    .slice(0, AUDIT_TEXT_MAX_LENGTH)
    .replace(/[\uD800-\uDBFF]$/, '');
}

/** "City, CC" from the edge data Cloudflare attaches to a request, or '' when the request carries none. */
export function requestLocation(request: Request | null): string {
  const cf = request?.cf;
  if (!cf) return '';
  return [cf.city, cf.country].filter((part) => typeof part === 'string' && part !== '').join(', ');
}

function auditValues({ user = null, action, category = 'general', target = '', details = {}, request = null }: AuditLogInput) {
  const ip = request?.headers.get('CF-Connecting-IP') || request?.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() || '127.0.0.1';
  return {
    actor_id: user?.id || null,
    actor_name: cut(user?.name || 'System'),
    actor_email: cut(user?.email || ''),
    action: cut(action),
    category: cut(category),
    // Some callers pass a request field as is, so the target can be a number (AI chat's projectKey).
    target: cut(String(target)),
    // Bound as is: details that serialize to undefined fail as before instead of storing the default '{}'.
    details_json: sql`${sql.param(JSON.stringify(details))}`,
    ip_address: ip,
    user_agent: cut(request?.headers.get('User-Agent') ?? ''),
    location: requestLocation(request),
    created_at: nowSql(),
  };
}

/** The guard is evaluated in the same batch as the write being audited. */
export function guardedAuditLog(db: D1Database, input: AuditLogInput, guard: SQL) {
  const row = auditValues(input);
  return orm(db).insert(auditLogs).select(sql`SELECT NULL, ${row.actor_id}, ${row.actor_name}, ${row.actor_email},
    ${row.action}, ${row.category}, ${row.target}, ${row.details_json}, ${row.ip_address}, ${row.created_at},
    ${row.user_agent}, ${row.location} WHERE ${guard}`);
}

export async function recordAuditLog(db: D1Database, input: AuditLogInput): Promise<void> {
  try {
    await orm(db).insert(auditLogs).values(auditValues(input));
  } catch (err) {
    console.error('Failed to record audit log:', err);
  }
}
