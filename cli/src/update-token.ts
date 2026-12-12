import { isDeepStrictEqual } from 'node:util';
import { UsageError } from '../../spec/client.ts';
import type { Io } from './io.ts';

const editor = 'Individual Workers Editor';
interface Group {
  id: string;
  name: string;
  scopes: string[];
  is_selectable?: boolean;
}
interface Issued {
  id: string;
  value: string;
  policies?: { effect: string; permission_groups?: { id: string }[]; resources: unknown }[];
}

/** Only the CLI can use the deploy credential. Never fall back to account-wide Workers permissions. */
export async function issueUpdateToken(io: Io, account: string, name: string) {
  const issuer = io.env.CLOUDFLARE_API_TOKEN;
  if (!issuer || !/^[a-f0-9]{32}$/i.test(account)) return null;
  const root = 'https://api.cloudflare.com/client/v4/accounts/' + account;
  async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetch(root + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + issuer, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Cloudflare API ' + response.status);
    const data = await response.json<{ success: boolean; result: T }>();
    if (!data.success) throw new Error('Cloudflare API request failed');
    return data.result;
  }
  const groups = await api<Group[]>('/tokens/permission_groups?name=' + encodeURIComponent(editor)).catch(() => []);
  const group = groups.find((g) => g.name === editor && g.is_selectable !== false);
  const scope = group?.scopes.find((s) => /^com\.cloudflare\.[a-z.]+\.worker(\.script)?$/.test(s));
  if (!group || !scope) return null;
  const worker = await api<{ id: string; name: string }>('/workers/workers/' + encodeURIComponent(name));
  if (worker.name !== name || !/^[a-f0-9]{32}$/i.test(worker.id)) throw new UsageError('対象 Worker の ID を確認できません');
  const resources = { ['com.cloudflare.api.account.' + account]: { [scope + '.' + worker.id]: '*' } };
  const label = name + '-updates-' + crypto.randomUUID().slice(0, 8);
  const token = await api<Issued>('/tokens', 'POST', {
    name: label,
    policies: [{ effect: 'allow', permission_groups: [{ id: group.id }], resources }],
  }).catch(() => {
    throw new UsageError(
      '更新専用トークンの発行を確認できません。Cloudflare で「' +
        label +
        '」の有無を確認し、必要なら失効させてから TASKLOG_UPDATE_TOKEN を指定してください'
    );
  });
  const revoke = async () => {
    try {
      if (!token.id) throw new Error('No token ID');
      await api('/tokens/' + encodeURIComponent(token.id), 'DELETE');
    } catch (err) {
      const reason = err instanceof Error ? err.name : '通信失敗';
      io.err('Cloudflare で使用していないトークン「' + label + '」を失効させてください（' + reason + '）');
    }
  };
  const policy = token.policies?.[0];
  if (
    !token.id ||
    !token.value ||
    token.value === issuer ||
    token.policies?.length !== 1 ||
    policy?.effect !== 'allow' ||
    policy.permission_groups?.length !== 1 ||
    policy.permission_groups[0].id !== group.id ||
    !isDeepStrictEqual(policy.resources, resources)
  ) {
    await revoke();
    throw new UsageError('発行されたトークンの対象と権限を確認できません。TASKLOG_UPDATE_TOKEN を指定してください');
  }
  return { value: token.value, label, revoke };
}
