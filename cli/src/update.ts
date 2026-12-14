import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { UsageError } from '../../spec/client.ts';
import { DEPLOYMENT_HEADER, deploymentHash } from '../../spec/deployment.ts';
import { VERSION } from '../../spec/version.ts';
import { cloudflare } from '../../updater/cloudflare.ts';
import type { Target } from '../../updater/types.ts';
import { administrator, lock, pendingJob, register, registration, unlock } from './update-queries.ts';
import { issueUpdateToken } from './update-token.ts';
import type { Io } from './io.ts';

const Installer = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    version: v.literal(VERSION),
    buildId: v.pipe(v.string(), v.nonEmpty()),
    publicKey: v.pipe(v.string(), v.nonEmpty()),
    migrations: v.string(),
    names: v.array(v.string()),
    model: v.string(),
  })
);

export const UPDATER_TAG = 'tasklog-updater';
export const UPDATE_HELP = [
  '登録済みの Tasklog に更新専用 Worker を接続します。Tasklog 本体は配備しません。',
  '使い方: tasklog update [--name <Worker 名>] [--yes]',
  '稼働中の版と同じ公式 CLI を使ってください。配備先、許可する管理者、専用トークンを順に確認します。',
  '非対話実行では CLOUDFLARE_ACCOUNT_ID、TASKLOG_ORIGIN、TASKLOG_UPDATE_OPERATOR（管理者のユーザー ID またはメールアドレス）を設定してください。',
  'TASKLOG_UPDATE_TOKEN がないときは、配備用 API トークンに発行権限があれば本体専用トークンを作成します。',
].join('\n');

export function updaterAvailable(server: string) {
  return existsSync(path.join(server, '../updater.json')) && existsSync(path.join(server, '../updater.mjs'));
}

interface Installation {
  io: Io;
  server: string;
  name: string;
  dir: string;
  versionId: string;
  databaseId: string;
  bucketName: string;
  jurisdiction?: string;
  url?: string;
  interactive: boolean;
  sql: (statement: string) => Record<string, unknown>[];
  prepare: (name: string, config: string) => (token: string) => void;
}
export function updateCommand(name: string) {
  return `npx tasklog-cli@${VERSION} update --name ${name}`;
}

export function withMaintenance<T>(sql: Installation['sql'], work: () => T): T {
  const owner = crypto.randomUUID();
  let acquired: boolean | undefined;
  try {
    acquired = sql(lock(owner)).length === 1;
    if (!acquired) throw new UsageError('更新、無効化または手動配備が進行中です。update_jobs と update_maintenance を確認してください');
    return work();
  } finally {
    // A lost response can leave a committed INSERT. Only the owner generated here may be released.
    if (acquired !== false) releaseMaintenance(sql, owner, acquired);
  }
}

function releaseMaintenance(sql: Installation['sql'], owner: string, acquired = false) {
  const recovery = new UsageError(
    `ロックの解放を確認できません。配備と更新が停止していることを確認し、D1 の update_maintenance で owner が ${owner} の行だけを削除してください。`
  );
  let released;
  try {
    released = sql(unlock(owner));
  } catch {
    throw recovery;
  }
  if (acquired && released.length !== 1) throw recovery;
}

export function requireAdmin(sql: Installation['sql'], operator: string | undefined) {
  if (!operator || !(/^[\w.-]+$/.test(operator) || /^[^\s@\0]+@[^\s@\0]+$/.test(operator)))
    throw new UsageError('TASKLOG_UPDATE_OPERATOR に管理者のユーザー ID またはメールアドレスを指定してください');
  const actor = sql(administrator(operator)).at(0)?.id;
  if (typeof actor !== 'number' || !Number.isSafeInteger(actor)) throw new UsageError('有効なスペース管理者を指定してください');
  return actor;
}

export async function setupUpdates(install: Installation) {
  const { server, name, dir, io, versionId, databaseId, bucketName, jurisdiction, sql } = install;
  if (!updaterAvailable(server)) throw new UsageError('署名付き更新に対応した公式 npm 配布版が必要です');
  if (name.length > 55) throw new UsageError('更新専用 Worker を作るには本体の名前を55文字以内にしてください');
  const parsed = v.safeParse(Installer, readFileSync(path.join(server, '../updater.json'), 'utf8'));
  if (!parsed.success) throw new UsageError('更新用の配布情報を確認できません');
  const installer = parsed.output;
  async function input(key: string, label: string, hidden = false) {
    const value = io.env[key] || (install.interactive ? (await io.ask(label + ' ', hidden)).trim() : '');
    if (!value) throw new UsageError(key + ' を設定してください');
    return value;
  }
  const origin = io.env.TASKLOG_ORIGIN || install.url || (await input('TASKLOG_ORIGIN', 'Tasklog の公開 URL（https://...）'));
  if (!origin.startsWith('https://') || new URL(origin).origin !== origin)
    throw new UsageError('末尾に / のない HTTPS オリジンを指定してください');
  const account = await input('CLOUDFLARE_ACCOUNT_ID', 'Cloudflare のアカウント ID');
  const operator = await input(
    'TASKLOG_UPDATE_OPERATOR',
    '管理者を登録してから、更新を許可する管理者のユーザー ID またはメールアドレスを入力してください。'
  );
  const actor = requireAdmin(sql, operator);
  if (sql(pendingJob).length) throw new UsageError('前の更新の結果を確認してください');
  const health = await fetch(origin + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!health.ok) throw new UsageError('稼働状態を確認できません');
  if (health.headers.get(DEPLOYMENT_HEADER) !== (await deploymentHash(versionId)))
    throw new UsageError('公開 URL と Worker の配信先が一致しません');
  const expected = v.object({
    build: v.object({ distribution: v.literal('official'), version: v.literal(VERSION), buildId: v.literal(installer.buildId) }),
  });
  if (!v.is(expected, await health.json())) throw new UsageError('本体と同じビルドの公式 CLI を使ってください');
  const issued = io.env.TASKLOG_UPDATE_TOKEN ? null : await issueUpdateToken(io, account, name);
  if (!issued && install.interactive && !io.env.TASKLOG_UPDATE_TOKEN)
    io.out('Cloudflare で更新専用トークンを作成してください。手順 https://developers.cloudflare.com/workers/authorization/workers/');
  const token =
    issued?.value ??
    (await input('TASKLOG_UPDATE_TOKEN', `Cloudflare で「${name}」だけに Editor を付与した更新専用 API トークン（非表示）`, true));
  if (token === io.env.CLOUDFLARE_API_TOKEN) throw new UsageError('配備用と異なる専用トークンを作成してください');
  const target: Target = {
    name,
    origin,
    account,
    database: databaseId,
    bucket: bucketName,
    jurisdiction,
    runnerId: crypto.randomUUID(),
    installer,
  };
  const state = { started: false };
  try {
    await cloudflare(target, token).check(versionId);
    withMaintenance(sql, () => {
      // Keep the currently enrolled identity valid even if D1 fails after Wrangler has replaced the Worker.
      const previous = sql(registration).at(0)?.runner_id;
      if (typeof previous === 'string') target.previousRunnerId = previous;
      const updater = name + '-updates';
      const config = path.join(dir, 'updater.json');
      writeFileSync(
        config,
        JSON.stringify({
          name: updater,
          account_id: account,
          main: path.join(server, '../updater.mjs'),
          no_bundle: true,
          compatibility_date: '2026-03-27',
          workers_dev: false,
          preview_urls: false,
          triggers: { crons: ['* * * * *'] },
          vars: { TARGET: target },
          d1_databases: [{ binding: 'DB', database_id: databaseId }],
        })
      );
      const deploy = install.prepare(updater, config);
      // Wrangler can publish the Worker before failing to register its Cron trigger.
      state.started = true;
      deploy(token);
      if (issued) io.out('更新専用トークン「' + issued.label + '」を作成し、更新専用 Worker に設定しました。');
      if (sql(register(target.runnerId, versionId, installer.buildId, actor)).length !== 1)
        throw new UsageError('更新担当者の登録を確認できませんでした。管理者の権限と実行中の更新を確認してください');
      io.out(`更新専用 Worker「${updater}」を設定しました。次の定期実行で更新を確認します。`);
    });
  } catch (err) {
    if (!state.started) await issued?.revoke();
    else if (issued)
      io.err(
        `配備状況と Cron を確認し、${updateCommand(name)} で再設定してください。専用トークン「${issued.label}」は未使用と確認できた場合だけ失効させてください。`
      );
    throw err;
  }
}
