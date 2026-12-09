import { nowSql } from './http.ts';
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

// A User-Agent header has no length limit of its own; this keeps one row from carrying an arbitrary blob.
const USER_AGENT_MAX_LENGTH = 512;

/** "City, CC" from the edge data Cloudflare attaches to a request, or '' when the request carries none. */
export function requestLocation(request: Request | null): string {
  const cf = request?.cf;
  if (!cf) return '';
  return [cf.city, cf.country].filter((part) => typeof part === 'string' && part !== '').join(', ');
}

export async function recordAuditLog(
  db: D1Database,
  { user = null, action, category = 'general', target = '', details = {}, request = null }: AuditLogInput
): Promise<void> {
  try {
    const ip = request?.headers.get('CF-Connecting-IP') || request?.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() || '127.0.0.1';
    const userAgent = (request?.headers.get('User-Agent') ?? '').slice(0, USER_AGENT_MAX_LENGTH);
    await db
      .prepare(
        `INSERT INTO audit_logs (actor_id, actor_name, actor_email, action, category, target, details_json, ip_address, user_agent, location, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        user?.id || null,
        user?.name || 'System',
        user?.email || '',
        action,
        category,
        target,
        JSON.stringify(details),
        ip,
        userAgent,
        requestLocation(request),
        nowSql()
      )
      .run();
  } catch (err) {
    console.error('Failed to record audit log:', err);
  }
}
