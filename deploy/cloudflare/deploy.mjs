import { execFileSync } from 'node:child_process';
import worker from 'tasklog-cli/dist/server/ssr/wrangler.json' with { type: 'json' };
import { deployWithLock } from './maintenance.mjs';

function query(sql) {
  const output = execFileSync('wrangler', ['d1', 'execute', 'DB', '--remote', '--json', '--command', sql], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [result] = JSON.parse(output);
  if (result?.success !== true || !Array.isArray(result.results)) throw new Error('D1 の実行結果を確認できません');
  return result.results;
}

deployWithLock(
  query,
  () => execFileSync('wrangler', ['d1', 'migrations', 'apply', 'DB', '--remote'], { stdio: 'inherit' }),
  () => execFileSync('wrangler', ['deploy', '--triggers', ...worker.triggers.crons], { stdio: 'inherit' })
);
