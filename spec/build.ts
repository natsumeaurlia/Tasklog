import { VERSION } from './version.ts';

declare const __TASKLOG_BUILD__: { buildId: string; distribution: 'official' | 'custom' | 'dev' } | undefined;
export const BUILD = {
  version: VERSION,
  ...(typeof __TASKLOG_BUILD__ === 'undefined' ? ({ buildId: 'source', distribution: 'custom' } as const) : __TASKLOG_BUILD__),
};

export function isUpgrade(from: string, to: string): boolean {
  const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  const a = stable.exec(from);
  const b = stable.exec(to);
  if (!a || !b || a[1] !== b[1]) return false;
  return a[2] === b[2] ? BigInt(b[3]) > BigInt(a[3]) : BigInt(b[2]) > BigInt(a[2]);
}
