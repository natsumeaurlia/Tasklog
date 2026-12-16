import { and, desc, eq, exists, getTableColumns, notExists, or, sql } from 'drizzle-orm';
import { BUILD, isUpgrade } from '../spec/build.ts';
import { recordAuditLog } from './audit.ts';
import { requestSession } from './auth.ts';
import type { ApiContext } from './context.ts';
import { error, json, parseBody, parseCookies } from './http.ts';
import { orm } from './orm.ts';
import { updateInstall as install, updateJobs as jobs, updateNotices as notices } from './schema.ts';
import { authorized, fresh, now, running, runningJob } from './update-queries.ts';

type Access = Pick<ApiContext, 'request' | 'user' | 'env' | 'mfaSetupRequired'>;

export async function updateOperator({ request, user, env, mfaSetupRequired }: Access) {
  if (
    user?.role !== 'admin' ||
    mfaSetupRequired ||
    BUILD.distribution !== 'official' ||
    !parseCookies(request).tasklog_session ||
    request.headers.has('Authorization') ||
    request.headers.has('X-API-Key') ||
    new URL(request.url).searchParams.has('apiKey')
  )
    return null;
  const session = await requestSession(request, env.DB, user.id);
  if (!session) return null;
  const allowed = await orm(env.DB)
    .select({ id: install.id })
    .from(install)
    .where(and(eq(install.id, 1), authorized(user.id, session.id)))
    .get();
  return allowed ? { actor: user.id, session: session.id } : null;
}

export async function updates(ctx: ApiContext, action: 'status' | 'notice' | 'apply'): Promise<Response> {
  const {
    request,
    env: { DB },
  } = ctx;
  const operator = await updateOperator(ctx);
  if (!operator) return error('更新権限が必要です', 403, 'FORBIDDEN');
  const { actor, session } = operator;
  const db = orm(DB);
  const seen = exists(
    db
      .select({ id: notices.user_id })
      .from(notices)
      .where(and(eq(notices.user_id, actor), eq(notices.target_version, install.target_version)))
  );
  const tried = exists(db.select({ id: jobs.id }).from(jobs).where(eq(jobs.candidate_id, install.candidate_id)));
  const [installation, history] = await db.batch([
    db
      .select({
        ...getTableColumns(install),
        fresh: sql<number>`${fresh}`.as('fresh'),
        seen: sql<number>`${seen}`.as('seen'),
        busy: sql<number>`${exists(runningJob)}`.as('busy'),
        tried: sql<number>`${tried}`.as('tried'),
      })
      .from(install)
      .where(eq(install.id, 1)),
    db
      .select({ id: jobs.id, status: jobs.status, target_version: jobs.target_version, created_at: jobs.created_at, reason: jobs.reason })
      .from(jobs)
      .orderBy(desc(sql`rowid`))
      .limit(10),
  ]);
  const row = installation.at(0);
  const blocked = row?.busy || row?.tried;
  const matches = row?.build_id === BUILD.buildId;
  const candidate =
    matches &&
    row.fresh &&
    row.candidate_id &&
    row.target_build &&
    row.integrity &&
    row.target_version &&
    isUpgrade(BUILD.version, row.target_version)
      ? { id: row.candidate_id, version: row.target_version, seen: !!row.seen }
      : null;
  if (action === 'status')
    return json({
      build: BUILD,
      candidate: blocked ? null : candidate,
      history,
      checkedAt: row?.checked_at,
      reason: !matches
        ? 'install'
        : (row.reason ??
          (!row.last_seen || row.last_seen < Date.now() / 1000 - 300
            ? 'offline'
            : !row.fresh
              ? 'expired'
              : row.tried && !row.busy
                ? 'blocked'
                : null)),
    });
  if (request.headers.get('Origin') !== ctx.url.origin) return error('同じサイトから操作してください', 403, 'FORBIDDEN');
  const body = await parseBody(request);
  if (typeof body.candidateId !== 'string' || Object.keys(body).length !== 1)
    return error('更新候補を指定してください', 400, 'INVALID_CANDIDATE');
  const conflict = () => error('更新候補が変わりました。設定から確認してください', 409, 'STALE_CANDIDATE');
  const { candidateId } = body;
  const receipt = async () => {
    const existing = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.candidate_id, candidateId)).get();
    return existing ? json({ jobId: existing.id }, 202) : conflict();
  };
  if (!candidate || candidate.id !== candidateId || !row?.target_build || !row.integrity || blocked)
    return action === 'apply' ? receipt() : new Response(null, { status: 204 });
  const where = and(
    eq(install.id, 1),
    eq(install.candidate_id, candidate.id),
    eq(install.build_id, BUILD.buildId),
    eq(install.worker_version, row.worker_version),
    eq(install.target_version, candidate.version),
    eq(install.target_build, row.target_build),
    eq(install.integrity, row.integrity),
    fresh,
    authorized(actor, session),
    notExists(
      db
        .select({ id: jobs.id })
        .from(jobs)
        .where(or(running, eq(jobs.candidate_id, candidate.id)))
    )
  );
  if (action === 'notice') {
    const claimed = await db
      .insert(notices)
      .select((qb) =>
        qb
          .select({ user_id: sql`${actor}`.as('user_id'), target_version: install.target_version })
          .from(install)
          .where(where)
      )
      .onConflictDoNothing()
      .returning({ version: notices.target_version });
    return claimed.length ? json({ candidate }) : new Response(null, { status: 204 });
  }
  const id = crypto.randomUUID();
  const inserted = await db
    .insert(jobs)
    .select((qb) =>
      qb
        .select({
          id: sql`${id}`.as('id'),
          candidate_id: install.candidate_id,
          actor: sql`${actor}`.as('actor'),
          session_id: sql`${session}`.as('session_id'),
          source_worker: install.worker_version,
          source_build: install.build_id,
          target_version: install.target_version,
          target_build: install.target_build,
          integrity: install.integrity,
          status: sql`'queued'`.as('status'),
          target_worker: sql`null`.as('target_worker'),
          run_id: sql`null`.as('run_id'),
          reason: sql`null`.as('reason'),
          created_at: now.as('created_at'),
          updated_at: now.as('updated_at'),
        })
        .from(install)
        .where(where)
    )
    .onConflictDoNothing()
    .returning({ id: jobs.id });
  if (!inserted.length) return receipt();
  await recordAuditLog(DB, {
    user: ctx.user,
    action: 'Tasklog の更新を申請',
    category: 'org',
    target: 'v' + candidate.version,
    details: { jobId: id },
    request,
  });
  return json({ jobId: id }, 202);
}
