import { BlockList, isIPv4 } from 'node:net';

export const DEFAULT_EVENTS = [
  'issue.created',
  'issue.updated',
  'issue.commented',
  'issue.deleted',
  'wiki.created',
  'wiki.updated',
  'file.uploaded',
];

// Loopback, private, CGNAT, link-local (cloud metadata), multicast and reserved ranges. An IPv4-mapped IPv6 address is
// checked against the IPv4 ranges.
const PRIVATE_RANGES = new BlockList();
for (const cidr of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '127.0.0.0/8',
  '100.64.0.0/10',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/3',
  '::/127',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
  // Reserved, unassigned space whose short form reads like the three ranges above (fc0::1, fe8::1, ff::1).
  '00fc::/15',
  '0fc0::/11',
  '0fe8::/14',
  '00ff::/16',
  '0ff0::/12',
]) {
  const [address, prefix] = cidr.split('/');
  PRIVATE_RANGES.addSubnet(address, Number(prefix), isIPv4(address) ? 'ipv4' : 'ipv6');
}

/** Rejects non-http(s) URLs, embedded credentials, localhost/local domains, and loopback/private/link-local IPs. */
export function isValidHttpUrl(str: string): boolean {
  try {
    const u = new URL(str);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      return false;
    }
    // The URL parser has already turned integer, hex and octal IPv4 forms (2130706433, 0x7f000001) into dotted decimal.
    if (host.startsWith('[')) return !PRIVATE_RANGES.check(host.slice(1, -1), 'ipv6');
    return !(isIPv4(host) && PRIVATE_RANGES.check(host, 'ipv4'));
  } catch {
    return false;
  }
}
