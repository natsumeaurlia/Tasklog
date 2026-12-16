import { and, between, desc, eq, exists, inArray, isNull, lt, notExists, sql } from 'drizzle-orm';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { orm } from '../server/orm.ts';
import { updateInstall as install, updateJobs as jobs } from '../server/schema.ts';
import { authorized, available, fresh, now, running, runningJob } from '../server/update-queries.ts';
import type { BUILD } from '../spec/build.ts';
import { cloudflare } from './cloudflare.ts';
import { DEPLOYMENT_HEADER, deploymentHash, digest } from '../spec/deployment.ts';
import { downloadBundle, findUpdate, manifest } from './releases.ts';
import type { UpdaterEnv, Release } from './types.ts';

type Job = typeof jobs.$inferSelect;
type Installation = typeof install.$inferSelect;
const migrations = sqliteTable('d1_migrations', { name: text().notNull() });

type Sleep = (ms: number) => Promise<void>;
interface Run {
  db: ReturnType<typeof orm>;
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

function eligible({ db, runnerId }: Run, job: Job) {
  return and(
    between(jobs.created_at, sql`${now} - 1800`, now),
    authorized(job.actor, job.session_id),
    exists(
      db
        .select({ id: install.id })
        .from(install)
        .where(
          and(
            eq(install.id, 1),
            eq(install.runner_id, runnerId),
            fresh,
            eq(install.worker_version, jobs.source_worker),
            eq(install.build_id, jobs.source_build),
            eq(install.candidate_id, jobs.candidate_id),
            eq(install.target_version, jobs.target_version),
            eq(install.target_build, jobs.target_build),
            eq(install.integrity, jobs.integrity)
          )
        )
    )
  );
}
async function claim(run: Run, job: Job) {
  const { db, runId, runnerId } = run;
  const pending = and(eq(jobs.id, job.id), eq(jobs.status, 'queued'), isNull(jobs.run_id));
  const claimed = (
    await db
      .update(jobs)
      .set({ run_id: runId, status: 'checking', reason: null, updated_at: now })
      .where(and(pending, eligible(run, job)))
      .returning()
  ).at(0);
  if (!claimed)
    await db
      .update(jobs)
      .set({ status: 'failed', reason: 'permission', updated_at: now })
      .where(and(pending, exists(db.select({ id: install.id }).from(install).where(eq(install.runner_id, runnerId)))));
  return claimed;
}
// An attempt that stopped or was restored leaves some of the release's migrations applied. The next one continues from there.
async function pendingMigrations({ db }: Run, required: string[], names: string[]) {
  const applied = (await db.select().from(migrations)).map((row) => row.name);
  if (!required.every((name) => applied.includes(name)) || !applied.every((name) => names.includes(name)))
    throw new Error('移行履歴が一致しません');
  return names.filter((name) => !applied.includes(name));
}

async function candidateId(db: Run['db'], source: Installation, release: Release) {
  // Reuse the replacement ID from renew_update_approval across subsequent checks of the same patch.
  const retry = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.source_worker, source.worker_version),
        eq(jobs.source_build, source.build_id),
        eq(jobs.target_version, release.version),
        eq(jobs.target_build, release.buildId),
        eq(jobs.integrity, release.integrity),
        eq(jobs.status, 'failed'),
        eq(jobs.reason, 'permission'),
        isNull(jobs.target_worker)
      )
    )
    .orderBy(desc(sql`rowid`))
    .limit(1)
    .get();
  return (
    retry?.id ??
    digest(
      new TextEncoder().encode(
        JSON.stringify([source.worker_version, source.build_id, release.version, release.buildId, release.integrity])
      )
    )
  );
}

async function record({ db, runnerId }: Run, source: Installation, reason: string | null, release?: Release) {
  const candidate = release ? await candidateId(db, source, release) : null;
  // A slower Cron invocation must not erase a newer observation or a renewed approval.
  await db
    .update(install)
    .set({
      candidate_id: candidate,
      target_version: release?.version ?? null,
      target_build: release?.buildId ?? null,
      integrity: release?.integrity ?? null,
      reason,
      checked_at: now,
    })
    .where(
      and(
        eq(install.id, 1),
        eq(install.worker_version, source.worker_version),
        eq(install.build_id, source.build_id),
        eq(install.runner_id, runnerId),
        available,
        notExists(runningJob),
        source.checked_at === null ? isNull(install.checked_at) : eq(install.checked_at, source.checked_at),
        source.candidate_id === null ? isNull(install.candidate_id) : eq(install.candidate_id, source.candidate_id)
      )
    );
}

export async function tick(
  { DB, TARGET, UPDATE_TOKEN }: UpdaterEnv,
  sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
) {
  const { origin, installer } = TARGET;
  const runId = crypto.randomUUID();
  const db = orm(DB);
  const source = (
    await db
      .update(install)
      .set({ last_seen: now })
      .where(and(eq(install.id, 1), inArray(install.runner_id, [TARGET.runnerId, TARGET.previousRunnerId ?? TARGET.runnerId]), available))
      .returning()
  ).at(0);
  if (!source) return;
  // Pin this run to the registration it observed, even if setup finishes while a release is downloading.
  const runnerId = source.runner_id;
  const target: Run = { db, runId, runnerId };
  const pending = await db.select().from(jobs).where(running).limit(1).get();
  if (pending && pending.status !== 'queued') {
    if (pending.status !== 'unknown')
      await db
        .update(jobs)
        .set({ status: 'unknown', reason: 'timeout', updated_at: now })
        .where(and(eq(jobs.id, pending.id), eq(jobs.status, pending.status), lt(jobs.updated_at, sql`${now} - 1200`)));
    return;
  }
  if (!pending && source.checked_at && Date.now() / 1000 - source.checked_at < (source.reason === 'check' ? 3600 : 86400)) return;
  const job = pending ? await claim(target, pending) : null;
  if (pending && !job) return;
  const worker = cloudflare(TARGET, UPDATE_TOKEN);
  let switching = false;
  let reason = 'check';
  const finish = async (status: Job['status'], detail: string | null = null) => {
    const saved = await db
      .update(jobs)
      .set({ status, reason: detail, updated_at: now })
      .where(and(eq(jobs.id, job!.id), eq(jobs.run_id, runId), inArray(jobs.status, ['checking', 'switching', 'verifying'])))
      .returning({ id: jobs.id });
    if (!saved.length) throw new Error('実行記録を保存できません');
  };
  try {
    const live = await liveBuild(origin, source.worker_version);
    if (!live || source.build_id !== live.buildId) throw new Error('稼働版が一致しません');
    const before = live.version === installer.version ? installer : await manifest(installer, live.version);
    if (before.buildId !== live.buildId || before.model !== installer.model) throw new Error('公式ビルドと一致しません');
    const { names } = before;
    const release = await findUpdate(installer, live.version, names, job?.target_version);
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
    await worker.check(source.worker_version);
    await pendingMigrations(target, names, release.names);
    if (!(await healthy(origin, source.worker_version, before))) throw new Error('配備先の動作を確認できません');
    const bundle = await downloadBundle(release);
    if (!job) {
      await record(target, source, null, release);
      return;
    }
    const uploaded = await worker.upload(bundle);
    const pending = await pendingMigrations(target, names, release.names);
    await worker.check(source.worker_version);
    // Claim the switch after the last Cloudflare read, immediately before the deployment POST.
    reason = 'permission';
    const ready = await db
      .update(jobs)
      .set({ status: 'switching', target_worker: uploaded, updated_at: now })
      .where(and(eq(jobs.id, job.id), eq(jobs.run_id, runId), eq(jobs.status, 'checking'), eligible(target, job)))
      .returning({ id: jobs.id });
    if (!ready.length) throw new Error('切り替えできません');
    switching = true;
    reason = 'migrate';
    for (const name of pending)
      await DB.batch([
        ...bundle.migrations[name].map((statement) => DB.prepare(statement)),
        DB.prepare('INSERT INTO d1_migrations (name) VALUES (?)').bind(name),
      ]);
    reason = 'verify';
    await worker.switchTo(uploaded);
    await finish('verifying');
    if (await verify(sleep, worker, origin, uploaded, release)) {
      await pendingMigrations(target, release.names, release.names);
      await finish('done');
      return;
    }
    await pendingMigrations(target, release.names, release.names);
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
