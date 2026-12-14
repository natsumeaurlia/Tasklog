import type { BUILD } from '../spec/build.ts';
import { AVAILABLE_SQL, FRESH_SQL, OPERATOR_SQL, RUNNING_SQL, type Installation, type UpdateJob } from '../spec/updates.ts';
import { cloudflare } from './cloudflare.ts';
import { DEPLOYMENT_HEADER, deploymentHash, digest } from '../spec/deployment.ts';
import { downloadBundle, findPatch, manifest } from './releases.ts';
import type { UpdaterEnv, Release } from './types.ts';

interface Job extends UpdateJob {
  candidate_id: string;
  actor: number;
  session_id: number;
  source_worker: string;
  source_build: string;
  target_build: string;
  integrity: string;
}

type Sleep = (ms: number) => Promise<void>;
interface Run {
  query: <T>(sql: string, ...params: (string | number)[]) => Promise<T[]>;
  runId: string;
  runnerId: string;
}
async function fetchLive(origin: string, route: string, versionId: string) {
  const response = await fetch(origin + route, {
    redirect: 'manual',
    headers: { 'Cache-Control': 'no-cache', [DEPLOYMENT_HEADER]: '1' },
    signal: AbortSignal.timeout(10000),
  });
  if (response.headers.get(DEPLOYMENT_HEADER) !== (await deploymentHash(versionId))) throw new Error('公開 URL の配信先が一致しません');
  return response;
}
async function liveBuild(origin: string, versionId: string) {
  const response = await fetchLive(origin, '/api/health', versionId);
  if (!response.ok) return null;
  const { build, status, service } = await response.json<{ build?: typeof BUILD; status: string; service: string }>();
  return status === 'ok' && service === 'tasklog' && build?.distribution === 'official' ? build : null;
}
async function healthy(origin: string, versionId: string, release: Pick<Release, 'buildId' | 'version'>) {
  const build = await liveBuild(origin, versionId);
  if (build?.buildId !== release.buildId || build.version !== release.version) return false;
  // The scheduled Worker reads D1 directly. /api/bootstrap is subject to the organization's IP restrictions.
  const page = await fetchLive(origin, '/', versionId);
  const html = await page.text();
  const js = html.match(/<script [^>]*src="(\/assets\/[\w.-]+\.js)"/)?.[1];
  if (!page.ok || !js || !html.includes(`name="tasklog-build" content="${release.buildId}"`)) return false;
  const asset = await fetchLive(origin, js, versionId);
  return asset.ok && !!asset.headers.get('content-type')?.includes('javascript') && (await asset.text()).includes(release.buildId);
}

async function verify(
  sleep: Sleep,
  worker: ReturnType<typeof cloudflare>,
  origin: string,
  version: string,
  release: Pick<Release, 'buildId' | 'version'>
) {
  let confirmedFailures = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(10000);
    try {
      if ((await worker.current()) !== version) continue;
      if (await healthy(origin, version, release)) return true;
      confirmedFailures++;
    } catch (err) {
      console.warn(`稼働確認を再試行します（${err instanceof Error ? err.name : '通信エラー'}）`);
      // Unreachable is inconclusive: a timeout alone never authorizes rollback.
      continue;
    }
  }
  if (confirmedFailures !== 3) throw new Error('稼働状況が不明です');
  return false;
}

const idle = `${AVAILABLE_SQL} AND NOT EXISTS (SELECT 1 FROM update_jobs WHERE ${RUNNING_SQL})`;
const eligible = `created_at BETWEEN unixepoch()-1800 AND unixepoch() AND EXISTS (
    SELECT 1 FROM update_install i WHERE i.id=1 AND i.runner_id=? AND ${FRESH_SQL}
    AND i.worker_version=source_worker AND i.build_id=source_build AND i.candidate_id=update_jobs.candidate_id
    AND i.target_version=update_jobs.target_version AND i.target_build=update_jobs.target_build AND i.integrity=update_jobs.integrity)`;
async function claim({ query, runId, runnerId }: Run, job: Job) {
  const pending = "status='queued' AND run_id IS NULL";
  const id = job.id;
  const claimed = (
    await query<Job>(
      `UPDATE update_jobs SET run_id=?,status='checking',reason=NULL,updated_at=unixepoch()
    WHERE id=? AND ${pending} AND ${eligible} AND ${OPERATOR_SQL} RETURNING *`,
      runId,
      id,
      runnerId,
      job.actor,
      job.session_id
    )
  ).at(0);
  if (!claimed)
    await query(
      `UPDATE update_jobs SET status='failed',reason='permission',updated_at=unixepoch() WHERE id=? AND ${pending} AND EXISTS (SELECT 1 FROM update_install WHERE runner_id=?)`,
      id,
      runnerId
    );
  return claimed;
}
async function checkMigrations({ query }: Run, names: string[]) {
  const applied = await query<{ name: string }>('SELECT name FROM d1_migrations ORDER BY name');
  if (applied.length !== names.length || applied.some((row, i) => row.name !== names[i])) throw new Error('移行履歴が一致しません');
}
async function record(target: Run, source: Installation, reason: string | null, release?: Release) {
  const candidate = release
    ? await digest(
        new TextEncoder().encode(
          JSON.stringify([source.worker_version, source.build_id, release.version, release.buildId, release.integrity])
        )
      )
    : null;
  const set =
    release && candidate
      ? 'candidate_id=?,target_version=?,target_build=?,integrity=?,reason=NULL'
      : "candidate_id=NULL,target_version=NULL,target_build=NULL,integrity=NULL,reason=NULLIF(?,'')";
  const values = release && candidate ? [candidate, release.version, release.buildId, release.integrity] : [reason ?? ''];
  await target.query(
    `UPDATE update_install SET ${set},checked_at=unixepoch()
    WHERE id=1 AND worker_version=? AND build_id=? AND runner_id=? AND ${idle}`,
    ...values,
    source.worker_version,
    source.build_id,
    target.runnerId
  );
}

export async function tick(
  { DB, TARGET, UPDATE_TOKEN }: UpdaterEnv,
  sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
) {
  const { origin, installer } = TARGET;
  const runId = crypto.randomUUID();
  async function query<T>(sql: string, ...params: (string | number)[]) {
    const statement = DB.prepare(sql);
    const rows = await (params.length ? statement.bind(...params) : statement).all<T>();
    return rows.results;
  }
  const source = (
    await query<Installation>(
      `UPDATE update_install SET last_seen=unixepoch() WHERE id=1 AND runner_id IN (?,?) AND ${AVAILABLE_SQL} RETURNING *`,
      TARGET.runnerId,
      TARGET.previousRunnerId ?? TARGET.runnerId
    )
  ).at(0);
  if (!source) return;
  // Pin this run to the registration it observed, even if setup finishes while a release is downloading.
  const runnerId = source.runner_id;
  const target: Run = { query, runId, runnerId };
  const pending = (await query<Job>(`SELECT * FROM update_jobs WHERE ${RUNNING_SQL} LIMIT 1`)).at(0);
  if (pending && pending.status !== 'queued') {
    if (pending.status !== 'unknown')
      await query(
        "UPDATE update_jobs SET status='unknown',reason='timeout',updated_at=unixepoch() WHERE id=? AND status=? AND updated_at<unixepoch()-1200",
        pending.id,
        pending.status
      );
    return;
  }
  if (!pending && source.checked_at && Date.now() / 1000 - source.checked_at < (source.reason === 'check' ? 3600 : 86400)) return;
  const job = pending ? await claim(target, pending) : null;
  if (pending && !job) return;
  const worker = cloudflare(TARGET, UPDATE_TOKEN);
  let switching = false;
  let reason = 'check';
  const finish = async (status: UpdateJob['status'], detail = '') => {
    const rows = await query(
      `UPDATE update_jobs SET status=?,reason=NULLIF(?,''),updated_at=unixepoch()
      WHERE id=? AND run_id=? AND status IN ('checking','switching','verifying') RETURNING id`,
      status,
      detail,
      job!.id,
      runId
    );
    if (!rows.length) throw new Error('実行記録を保存できません');
  };
  try {
    const live = await liveBuild(origin, source.worker_version);
    if (!live || source.build_id !== live.buildId) throw new Error('稼働版が一致しません');
    const before = live.version === installer.version ? installer : await manifest(installer, live.version);
    if (before.buildId !== live.buildId || before.migrations !== installer.migrations || before.model !== installer.model)
      throw new Error('公式ビルドと一致しません');
    const release = await findPatch(installer, live.version, job?.target_version);
    if (!release || release === 'manual') {
      if (job) throw new Error('手動更新が必要です');
      await record(target, source, release);
      return;
    }
    if (
      job &&
      (job.integrity !== release.integrity ||
        job.target_build !== release.buildId ||
        job.source_worker !== source.worker_version ||
        job.source_build !== source.build_id)
    )
      throw new Error('更新候補が一致しません');
    const { names } = installer;
    await worker.check(source.worker_version);
    await checkMigrations(target, names);
    if (!(await healthy(origin, source.worker_version, before))) throw new Error('配備先の動作を確認できません');
    const bundle = await downloadBundle(release);
    if (!job) {
      await record(target, source, null, release);
      return;
    }
    const uploaded = await worker.upload(bundle);
    await checkMigrations(target, names);
    await worker.check(source.worker_version);
    // Claim the switch after the last Cloudflare read, immediately before the deployment POST.
    reason = 'permission';
    const ready = await query(
      `UPDATE update_jobs SET status='switching',target_worker=?,updated_at=unixepoch()
      WHERE id=? AND run_id=? AND status='checking' AND ${eligible} AND ${OPERATOR_SQL} RETURNING id`,
      uploaded,
      job.id,
      runId,
      runnerId,
      job.actor,
      job.session_id
    );
    if (!ready.length) throw new Error('切り替えできません');
    switching = true;
    reason = 'verify';
    await worker.switchTo(uploaded);
    await finish('verifying');
    if (await verify(sleep, worker, origin, uploaded, release)) {
      await checkMigrations(target, names);
      await finish('done');
      return;
    }
    await checkMigrations(target, names);
    await worker.check(uploaded);
    await worker.switchTo(source.worker_version);
    if (!(await verify(sleep, worker, origin, source.worker_version, before))) throw new Error('復旧を確認できません');
    await finish('restored', reason);
    return;
  } catch (err) {
    if (job) await finish(switching ? 'unknown' : 'failed', reason);
    else await record(target, source, 'check');
    throw err;
  }
}

export default {
  async scheduled(_event: ScheduledController, env: UpdaterEnv) {
    await tick(env);
  },
};
