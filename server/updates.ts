import { BUILD, isPatch } from '../spec/build.ts';
import { FRESH_SQL, OPERATOR_SQL, RUNNING_SQL, type Installation } from '../spec/updates.ts';
import { recordAuditLog } from './audit.ts';
import { requestSession } from './auth.ts';
import type { ApiContext } from './context.ts';
import { error, json, parseBody, parseCookies } from './http.ts';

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
  const allowed = await env.DB.prepare(`SELECT 1 FROM update_install WHERE id=1 AND ${OPERATOR_SQL}`).bind(user.id, session.id).first();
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
  const [installation, history] = await DB.batch([
    DB.prepare(
      `SELECT *, (${FRESH_SQL}) AS fresh, EXISTS(SELECT 1 FROM update_notices WHERE user_id=? AND target_version=i.target_version) AS seen,
    EXISTS(SELECT 1 FROM update_jobs WHERE ${RUNNING_SQL}) AS busy,
    EXISTS(SELECT 1 FROM update_jobs WHERE candidate_id=i.candidate_id) AS tried FROM update_install i WHERE id=1`
    ).bind(actor),
    DB.prepare('SELECT id,status,target_version,created_at,reason FROM update_jobs ORDER BY rowid DESC LIMIT 10'),
  ]);
  const row = installation.results[0] as (Installation & { fresh: number; seen: number; busy: number; tried: number }) | undefined;
  const blocked = row?.busy || row?.tried;
  const matches = row?.build_id === BUILD.buildId;
  const candidate =
    matches &&
    row.fresh &&
    row.candidate_id &&
    row.target_build &&
    row.integrity &&
    row.target_version &&
    isPatch(BUILD.version, row.target_version)
      ? { id: row.candidate_id, version: row.target_version, seen: !!row.seen }
      : null;
  if (action === 'status')
    return json({
      build: BUILD,
      candidate: blocked ? null : candidate,
      history: history.results,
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
  const receipt = async () => {
    const existing = await DB.prepare('SELECT id FROM update_jobs WHERE candidate_id=?').bind(body.candidateId).first<{ id: string }>();
    return existing ? json({ jobId: existing.id }, 202) : conflict();
  };
  if (!candidate || candidate.id !== body.candidateId || !row || blocked)
    return action === 'apply' ? receipt() : new Response(null, { status: 204 });
  const where = `id=1 AND candidate_id=? AND build_id=? AND worker_version=? AND target_version=? AND target_build=? AND integrity=? AND ${FRESH_SQL}
    AND ${OPERATOR_SQL} AND NOT EXISTS(SELECT 1 FROM update_jobs WHERE ${RUNNING_SQL} OR candidate_id=?)`;
  const params = [
    candidate.id,
    BUILD.buildId,
    row.worker_version,
    candidate.version,
    row.target_build,
    row.integrity,
    actor,
    session,
    candidate.id,
  ];
  if (action === 'notice') {
    const claimed = await DB.prepare(
      `INSERT OR IGNORE INTO update_notices(user_id,target_version)
      SELECT ?,target_version FROM update_install WHERE ${where} RETURNING target_version`
    )
      .bind(actor, ...params)
      .first();
    return claimed ? json({ candidate }) : new Response(null, { status: 204 });
  }
  const id = crypto.randomUUID();
  const inserted = await DB.prepare(
    `INSERT OR IGNORE INTO update_jobs(id,candidate_id,actor,session_id,source_worker,source_build,target_version,target_build,integrity,status)
    SELECT ?,candidate_id,?,?,worker_version,build_id,target_version,target_build,integrity,'queued'
    FROM update_install WHERE ${where} RETURNING id`
  )
    .bind(id, actor, session, ...params)
    .first();
  if (!inserted) return receipt();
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
