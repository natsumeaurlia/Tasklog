import { eq } from 'drizzle-orm';
import { defineHandler } from 'void';
import { defaultWorkersAiModel, workersAiModels } from '../../../spec/workers-ai.ts';
import { aiAvailable } from '#server/ai.ts';
import { recordAuditLog } from '#server/audit.ts';
import { requireAdmin } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { json, error, parseBody, nowSql, safeJsonParse } from '#server/http.ts';
import { getClientIp, invalidIpRules, ipAllowed } from '#server/ip-guard.ts';
import { orm } from '#server/orm.ts';
import { orgSettings } from '#server/schema.ts';
import type { OrgSettingsRow } from '#server/types.ts';

/** A request field turned into the value to store, left as stored (`keep`), or refused with a message. */
type Parsed = { value: string | number } | { keep: true } | { error: string };
type Parser = (value: unknown, key: string) => Parsed;

const stringOrNull = (v: unknown): string | null => (v === null ? '' : typeof v === 'string' ? v.trim() : null);

const flag: Parser = (v, key) =>
  typeof v === 'boolean' || v === 0 || v === 1 ? { value: v ? 1 : 0 } : { error: `${key} は true か false で指定してください` };

const text: Parser = (v, key) => {
  const s = stringOrNull(v);
  return s === null ? { error: `${key} は文字列で指定してください` } : { value: s };
};

const httpUrl: Parser = (v, key) => {
  const s = stringOrNull(v);
  if (s === null) return { error: `${key} は http(s) の URL で指定してください` };
  if (!s) return { value: '' };
  return URL.canParse(s) && /^https?:$/.test(new URL(s).protocol) ? { value: s } : { error: `${key} は http(s) の URL で指定してください` };
};

/**
 * An identity provider URL. It must be https, except on this machine's loopback address: the ID token is trusted
 * because it arrives over TLS from the token endpoint (OpenID Connect Core 3.1.3.7), and a local test IdP has no TLS.
 */
const tlsUrl: Parser = (v, key) => {
  const s = stringOrNull(v);
  if (s === null) return { error: `${key} は https の URL で指定してください` };
  if (!s) return { value: '' };
  const url = URL.canParse(s) ? new URL(s) : null;
  const loopback = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return url?.protocol === 'https:' || loopback ? { value: s } : { error: `${key} は https の URL で指定してください` };
};

const intRange =
  (min: number, max: number): Parser =>
  (v, key) => {
    const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
    return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max
      ? { value: n }
      : { error: `${key} は ${min} から ${max} の整数で指定してください` };
  };

const decimalRange =
  (min: number, max: number): Parser =>
  (v, key) => {
    const n = typeof v === 'string' && v.trim() ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max
      ? { value: n }
      : { error: `${key} は ${min} から ${max} の数値で指定してください` };
  };

const oneOf =
  (...allowed: string[]): Parser =>
  (v, key) =>
    typeof v === 'string' && allowed.includes(v)
      ? { value: v }
      : { error: `${key} は ${allowed.join(' / ')} のいずれかで指定してください` };

/** A stored credential: an empty value keeps the one already saved, since the API never sends it back. */
const secret: Parser = (v, key) => {
  const s = stringOrNull(v);
  if (s === null) return { error: `${key} は文字列で指定してください` };
  return s ? { value: s } : { keep: true };
};

function listOf(v: unknown, key: string): { items: string[] } | { error: string } {
  if (v === null) return { items: [] };
  let raw: string[];
  if (typeof v === 'string') raw = v.split(/[\n,]/);
  else if (Array.isArray(v) && v.every((item): item is string => typeof item === 'string')) raw = v;
  else return { error: `${key} は文字列または文字列の配列で指定してください` };
  return { items: [...new Set(raw.map((s) => s.trim()).filter(Boolean))] };
}

const ipList: Parser = (v, key) => {
  const parsed = listOf(v, key);
  if ('error' in parsed) return parsed;
  const invalid = invalidIpRules(parsed.items);
  return invalid.length
    ? { error: `IPアドレスまたはCIDRとして読めない行があります: ${invalid.join(', ')}` }
    : { value: JSON.stringify(parsed.items) };
};

const domainList: Parser = (v, key) => {
  const parsed = listOf(v, key);
  return 'error' in parsed ? parsed : { value: JSON.stringify(parsed.items) };
};

/** Every field PATCH accepts, keyed by its request name, with the column it is stored in when that differs. */
const FIELDS: Record<string, { parse: Parser; column?: keyof OrgSettingsRow }> = {
  ip_restriction_enabled: { parse: flag },
  allowed_ips: { parse: ipList, column: 'allowed_ips_json' },
  require_mfa: { parse: flag },
  session_timeout_days: { parse: intRange(1, 365) },
  password_min_length: { parse: intRange(6, 32) },
  sso_enabled: { parse: flag },
  sso_enforce: { parse: flag },
  sso_provider_name: { parse: text },
  sso_issuer: { parse: tlsUrl },
  sso_login_url: { parse: tlsUrl },
  sso_token_url: { parse: tlsUrl },
  sso_userinfo_url: { parse: tlsUrl },
  sso_client_id: { parse: text },
  sso_client_secret: { parse: secret },
  scim_enabled: { parse: flag },
  email_provider: { parse: text },
  resend_api_key: { parse: secret },
  resend_from: { parse: text },
  email_restrict_content: { parse: flag },
  email_hide_issue_body: { parse: flag },
  email_hide_comment_body: { parse: flag },
  email_allowed_domains: { parse: domainList, column: 'email_allowed_domains_json' },
  ai_enabled: { parse: flag },
  ai_provider: { parse: oneOf('cloudflare', 'openai') },
  ai_api_url: { parse: httpUrl },
  ai_model: { parse: text },
  workers_ai_model: { parse: oneOf('', ...workersAiModels.map((m) => m.id)) },
  ai_api_key: { parse: secret },
  memory_ai_search_enabled: { parse: flag },
  memory_r2_sync_enabled: { parse: flag },
  memory_match_threshold: { parse: decimalRange(0.1, 0.95) },
};

/** What OpenID Connect sign-in needs before SSO can be switched on. */
const SSO_REQUIRED_FIELDS = {
  sso_issuer: 'Issuer',
  sso_login_url: '認可エンドポイント',
  sso_token_url: 'トークンエンドポイント',
  sso_client_id: 'Client ID',
} as const;

/** The settings as the organization screen reads them. Credentials are reported only as set or not. */
function orgView({
  id: _id,
  allowed_ips_json,
  email_allowed_domains_json,
  sso_client_secret,
  scim_token_hash,
  resend_api_key,
  ai_api_key,
  ...rest
}: OrgSettingsRow) {
  return {
    ...rest,
    sso_provider_name: rest.sso_provider_name || '',
    sso_issuer: rest.sso_issuer || '',
    sso_login_url: rest.sso_login_url || '',
    sso_token_url: rest.sso_token_url || '',
    sso_userinfo_url: rest.sso_userinfo_url || '',
    sso_client_id: rest.sso_client_id || '',
    scim_token_prefix: rest.scim_token_prefix || '',
    ai_api_url: rest.ai_api_url || '',
    ai_model: rest.ai_model || '',
    allowed_ips: safeJsonParse(allowed_ips_json, []),
    email_allowed_domains: safeJsonParse(email_allowed_domains_json, []),
    has_sso_client_secret: !!sso_client_secret,
    has_scim_token: !!scim_token_hash,
    has_resend_api_key: !!resend_api_key,
    has_ai_api_key: !!ai_api_key,
  };
}

async function loadOrg(db: D1Database): Promise<OrgSettingsRow | null> {
  return (await orm(db).select().from(orgSettings).where(eq(orgSettings.id, 1)).get()) ?? null;
}

/** The settings, the address this request comes from (what the IP allowlist must keep), and whether AI answers. */
export const GET = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const row = await loadOrg(env.DB);
  if (!row) return error('組織設定が見つかりません', 404);
  return json({
    org: orgView(row),
    client_ip: getClientIp(request),
    ai_available: aiAvailable(env, row),
    memory_ai_search_bound: !!env.AI_SEARCH,
    memory_agent_memory_bound: !!env.AGENT_MEMORY,
    memory_r2_bound: !!(env as { STORAGE?: unknown }).STORAGE,
    default_workers_ai_model: env.WORKERS_AI_MODEL || defaultWorkersAiModel,
  });
});

export const PATCH = defineHandler(async (c) => {
  const { request, env } = apiContext(c);
  const { denied, user } = requireAdmin(c.get('currentUser'));
  if (denied) return denied;
  const row = await loadOrg(env.DB);
  if (!row) return error('組織設定が見つかりません', 404);
  const body = await parseBody(request);

  const updates = new Map<string, string | number>();
  for (const [key, { parse, column }] of Object.entries(FIELDS)) {
    if (body[key] === undefined) continue;
    const parsed = parse(body[key], key);
    if ('error' in parsed) return error(parsed.error, 400, 'INVALID_SETTING');
    if ('value' in parsed) updates.set(column ?? key, parsed.value);
  }
  const merged: OrgSettingsRow = { ...row, ...Object.fromEntries(updates) };

  if (merged.ip_restriction_enabled) {
    const clientIp = getClientIp(request);
    if (!ipAllowed(safeJsonParse(merged.allowed_ips_json, []), clientIp)) {
      return error(
        `この設定を保存すると、いま接続している IP アドレス (${clientIp}) からもアクセスできなくなります。許可リストに含めてから有効にしてください。`,
        409,
        'IP_LOCKOUT'
      );
    }
  }
  // Enforcement without SSO would leave members no way in, so switching SSO off switches it off too.
  if (!merged.sso_enabled && merged.sso_enforce) updates.set('sso_enforce', 0);
  const missingForSso = Object.entries(SSO_REQUIRED_FIELDS)
    .filter(([column]) => !merged[column as keyof typeof SSO_REQUIRED_FIELDS])
    .map(([, label]) => label);
  const touchesSso = Object.keys(body).some((key) => key.startsWith('sso_'));
  if (merged.sso_enabled && touchesSso && missingForSso.length) {
    return error(`SSO を有効にするには ${missingForSso.join('、')} を入力してください。`, 400, 'SSO_INCOMPLETE');
  }

  // The forms send every field; the audit log names only the settings whose value changed.
  const current = new Map<string, unknown>(Object.entries(row));
  for (const [column, value] of updates) {
    if (current.get(column) === value) updates.delete(column);
  }
  if (updates.size > 0) {
    const columns = [...updates.keys()];
    const db = orm(env.DB);
    const [, saved] = await db.batch([
      db
        .update(orgSettings)
        .set({ ...Object.fromEntries(updates), updated_at: nowSql() })
        .where(eq(orgSettings.id, 1)),
      db.select().from(orgSettings).where(eq(orgSettings.id, 1)),
    ]);
    await recordAuditLog(env.DB, { user, action: '組織設定を更新', category: 'org', target: columns.join(', '), request });
    return json({ org: orgView(saved[0] ?? row) });
  }
  return json({ org: orgView(row) });
});
