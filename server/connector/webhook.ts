import { hmacSha256, randomHex } from '../auth.ts';
import { isValidHttpUrl } from '../project-webhooks.ts';
import { constantTimeEqual } from '../totp.ts';
import type { Env } from '../types.ts';
import { RpcError } from '../../spec/mcp.ts';

export type EventEnv = Pick<Env, 'DB'> & Partial<Pick<Env, 'MCP_CONNECTOR_SECRET' | 'MCP_EVENT_ORIGINS'>>;
export interface Destination {
  url: string;
  secret: string;
  previous?: string;
  previousUntil?: number;
}
const utf8 = new TextEncoder();
const bytes = (encoded: string) => Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
const base64 = (data: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(data)));

export function validSecret(value: unknown): value is string {
  if (typeof value !== 'string' || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(value)) return false;
  try {
    const key = bytes(value.slice(6));
    return key.length >= 24 && key.length <= 64;
  } catch (err) {
    if (err instanceof Error && err.name === 'InvalidCharacterError') return false;
    throw err;
  }
}

// The operator, never the subscriber, chooses the exact trusted HTTPS origins the Worker may contact.
export function eventOrigins(env: EventEnv) {
  return (env.MCP_EVENT_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('https://') && isValidHttpUrl(s) && new URL(s).origin === s);
}

export function allowedCallback(env: EventEnv, raw: string) {
  if (raw.length > 4096 || !isValidHttpUrl(raw)) return false;
  const url = new URL(raw);
  return !url.hash && eventOrigins(env).includes(url.origin);
}

async function sealingKey(env: EventEnv) {
  const key = await crypto.subtle.digest('SHA-256', utf8.encode('tasklog:events:' + env.MCP_CONNECTOR_SECRET!));
  return crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function seal(env: EventEnv, id: string, target: Destination) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(id) },
    await sealingKey(env),
    utf8.encode(JSON.stringify(target))
  );
  return base64(iv) + '.' + base64(ciphertext);
}

export async function unseal(env: EventEnv, id: string, sealed: string): Promise<Destination> {
  const [iv, ciphertext] = sealed.split('.');
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes(iv), additionalData: utf8.encode(id) },
    await sealingKey(env),
    bytes(ciphertext)
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

async function signature(secret: string, content: string) {
  return 'v1,' + base64(await hmacSha256(bytes(secret.slice(6)), content));
}

export async function postSigned(env: EventEnv, target: Destination, subscriptionId: string, eventId: string, body: string) {
  if (!allowedCallback(env, target.url)) throw new Error('Callback origin is not enabled');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const content = eventId + '.' + timestamp + '.' + body;
  const signatures = [await signature(target.secret, content)];
  if (target.previous && (target.previousUntil ?? 0) > Date.now()) signatures.push(await signature(target.previous, content));
  return fetch(target.url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: {
      'Content-Type': 'application/json',
      'webhook-id': eventId,
      'webhook-timestamp': timestamp,
      'webhook-signature': signatures.join(' '),
      'X-MCP-Subscription-Id': subscriptionId,
    },
    body,
  });
}

export async function verifyCallback(env: EventEnv, target: Destination, id: string) {
  const challenge = randomHex(32);
  let reason = 'challenge_failed';
  try {
    const response = await postSigned(env, target, id, 'verify_' + randomHex(16), JSON.stringify({ type: 'verification', challenge }));
    if (response.ok) {
      const echo = await response.json<{ challenge?: unknown }>();
      if (typeof echo.challenge === 'string' && constantTimeEqual(echo.challenge, challenge)) return;
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') reason = 'timeout';
  }
  throw new RpcError(-32015, 'Callback verification failed', { reason });
}
