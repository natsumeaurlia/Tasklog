import { eq } from 'drizzle-orm';
import { safeJsonParse } from './http.ts';
import { orm } from './orm.ts';
import { orgSettings } from './schema.ts';
import type { Env, OrgSettingsRow } from './types.ts';

/** A parsed address or rule. IPv4 lives in the IPv4-mapped range `::ffff:0:0/96`, so one comparison covers both families. */
interface IpRange {
  value: bigint;
  prefix: number;
}

const ALL_BITS = (1n << 128n) - 1n;
const IPV4_MAPPED = 0xffffn << 32n;

function parseIpv4(text: string): bigint | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    value = (value << 8n) | BigInt(part);
  }
  return value;
}

/** The 16-bit groups of one side of `::`. Only the address's last group may be written as dotted IPv4. */
function hextets(part: string, allowIpv4Tail: boolean): number[] | null {
  if (part === '') return [];
  const pieces = part.split(':');
  const out: number[] = [];
  for (const [index, piece] of pieces.entries()) {
    if (allowIpv4Tail && index === pieces.length - 1 && piece.includes('.')) {
      const v4 = parseIpv4(piece);
      if (v4 === null) return null;
      out.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
    } else if (/^[0-9a-f]{1,4}$/i.test(piece)) {
      out.push(parseInt(piece, 16));
    } else {
      return null;
    }
  }
  return out;
}

function parseIpv6(text: string): bigint | null {
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const compressed = halves.length === 2;
  const head = hextets(halves[0], !compressed);
  const tail = compressed ? hextets(halves[1], true) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (compressed ? missing < 1 : missing !== 0) return null;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail].reduce((acc, group) => (acc << 16n) | BigInt(group), 0n);
}

/** An address (`203.0.113.7`, `2001:db8::1`) or a CIDR block (`203.0.113.0/24`, `2001:db8::/32`). */
function parseRange(text: string): IpRange | null {
  const parts = text.trim().split('/');
  const [address, prefixText] = parts;
  const hasPrefix = parts.length === 2;
  if (parts.length > 2 || (hasPrefix && !/^\d{1,3}$/.test(prefixText))) return null;
  const isV6 = address.includes(':');
  const parsed = isV6 ? parseIpv6(address) : parseIpv4(address);
  if (parsed === null) return null;
  const maxPrefix = isV6 ? 128 : 32;
  const prefix = hasPrefix ? Number(prefixText) : maxPrefix;
  if (prefix > maxPrefix) return null;
  return isV6 ? { value: parsed, prefix } : { value: IPV4_MAPPED | parsed, prefix: 96 + prefix };
}

function maskOf(prefix: number): bigint {
  return ALL_BITS ^ ((1n << BigInt(128 - prefix)) - 1n);
}

/** The entries of `rules` that are neither an IP address nor a CIDR block. */
export function invalidIpRules(rules: readonly string[]): string[] {
  return rules.filter((rule) => parseRange(rule) === null);
}

/** Whether `clientIp` falls inside one of `rules`. An IPv4-mapped IPv6 client (`::ffff:203.0.113.7`) matches IPv4 rules. */
export function ipAllowed(rules: readonly string[], clientIp: string): boolean {
  const client = parseRange(clientIp);
  if (!client || client.prefix !== 128) return false;
  return rules.some((rule) => {
    const range = parseRange(rule);
    if (!range) return false;
    const mask = maskOf(range.prefix);
    return (client.value & mask) === (range.value & mask);
  });
}

/**
 * What one rate-limit bucket covers: an IPv4 address, or the /64 of an IPv6 address. An IPv6 client usually
 * holds a whole /64 and can send from any address in it.
 */
export function rateLimitSubject(clientIp: string): string {
  const range = parseRange(clientIp);
  if (!range || range.prefix !== 128) return clientIp.trim().toLowerCase();
  if (range.value >> 32n === 0xffffn) return [24n, 16n, 8n, 0n].map((shift) => (range.value >> shift) & 0xffn).join('.');
  const groups = [112n, 96n, 80n, 64n].map((shift) => ((range.value >> shift) & 0xffffn).toString(16));
  return `${groups.join(':')}::/64`;
}

/**
 * Cloudflare sets `CF-Connecting-IP` on every request it forwards and overwrites a client-sent one.
 * Without it the request did not come through Cloudflare, which only happens on a local dev server.
 */
export function getClientIp(request: Request): string {
  return request.headers.get('CF-Connecting-IP')?.trim() || '127.0.0.1';
}

/** Evaluates `ip_restriction_enabled` / `allowed_ips_json` already loaded from `org_settings`. */
export function evaluateIpRestriction(
  request: Request,
  org: Pick<OrgSettingsRow, 'ip_restriction_enabled' | 'allowed_ips_json'> | null | undefined
): { allowed: boolean; clientIp?: string } {
  if (!org?.ip_restriction_enabled) return { allowed: true };
  const rules: string[] = safeJsonParse(org.allowed_ips_json, []);
  const clientIp = getClientIp(request);
  return { allowed: ipAllowed(rules, clientIp), clientIp };
}

/** Enforces the organization's IP allowlist when `ip_restriction_enabled = 1`. */
export async function checkIpRestriction(request: Request, env: Pick<Env, 'DB'>): Promise<{ allowed: boolean; clientIp?: string }> {
  try {
    const { ip_restriction_enabled, allowed_ips_json } = orgSettings;
    const org = await orm(env.DB).select({ ip_restriction_enabled, allowed_ips_json }).from(orgSettings).where(eq(orgSettings.id, 1)).get();
    return evaluateIpRestriction(request, org);
  } catch (err) {
    console.error('IP restriction could not be checked, so the request is allowed:', err);
    return { allowed: true };
  }
}
