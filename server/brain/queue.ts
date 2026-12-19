import { sql } from 'drizzle-orm';
import { outboundText, type MemoryEnv } from '../memory.ts';
import { orm } from '../orm.ts';
import type { SharedMemoryRow } from '../types.ts';
import { forgetOriginal, ingestOriginal } from './ingest.ts';
import { deleteVectors, embed, forgetAgentMemorySession, ProviderUnavailable, rememberInAgentMemory, upsertVector } from './providers.ts';
import { brainSettings, externalReady, type BrainSettings } from './settings.ts';

const MAX_ATTEMPTS = 3;
const MAX_DELETE_ATTEMPTS = 10;

interface Job {
  id: number;
  task: 'ingest' | 'forget' | 'sync';
  target_type: 'issue' | 'comment' | 'wiki' | 'document' | 'memory';
  target_id: number;
  generation: number;
  attempts: number;
}

/** The id an approved version has outside D1: a Vectorize vector id or an Agent Memory session id, 64 bytes at most. */
export const copyId = (m: Pick<SharedMemoryRow, 'id' | 'version' | 'scope_generation'>) =>
  `tl-m${m.id}-v${m.version}-g${m.scope_generation}`;

/**
 * Brings the Vectorize and Agent Memory copies of one memory in line with D1. A copy is written only for approved text
 * that passed the privacy check, with the service switched on; it is removed when any of that stops holding. A
 * service out of budget or quota keeps the copy it has and is tried again later.
 */
async function syncCopies(env: MemoryEnv, s: BrainSettings, id: number) {
  const db = env.DB;
  const [m] = await orm(db).all<SharedMemoryRow>(sql`SELECT * FROM shared_memories WHERE id = ${id}`);
  if (!(m as SharedMemoryRow | undefined)) return;
  const outbound = await outboundText(db, m, s);
  const text = outbound && `${outbound.title}\n${outbound.body}${outbound.applies_to ? `\n適用: ${outbound.applies_to}` : ''}`;
  const same = sql`id = ${m.id} AND version = ${m.version} AND scope_generation = ${m.scope_generation} AND status = 'approved'`;
  const wanted = copyId(m);
  let retry = false;

  if (text && externalReady(env, s, 'vector')) {
    if (m.vector_id !== wanted) {
      try {
        const [values] = await embed(env, s, [text], 'document');
        await upsertVector(env, s, wanted, m.scope_key, values, m.id);
        const saved = await orm(db).run(sql`UPDATE shared_memories SET vector_id = ${wanted} WHERE ${same}`);
        if (!saved.meta.changes) await queueDelete(db, 'vector', m.scope_key, wanted);
      } catch (err) {
        if (!(err instanceof ProviderUnavailable)) throw err;
        retry = err.reason !== 'blocked';
      }
    }
  } else if (m.vector_id && (!text || !s.vector || !s.consentAt)) {
    await db.prepare('UPDATE shared_memories SET vector_id = NULL WHERE id = ?').bind(m.id).run();
  }

  if (text && externalReady(env, s, 'agent_memory')) {
    if (m.external_memory_id !== wanted) {
      try {
        await rememberInAgentMemory(env, s, m.scope_key, wanted, text);
        const saved = await orm(db).run(sql`UPDATE shared_memories SET external_memory_id = ${wanted} WHERE ${same}`);
        if (!saved.meta.changes) await queueDelete(db, 'agent_memory', m.scope_key, wanted);
      } catch (err) {
        if (!(err instanceof ProviderUnavailable)) throw err;
        retry ||= err.reason !== 'blocked';
      }
    }
  } else if (m.external_memory_id && (!text || !s.agentMemory || !s.consentAt)) {
    await db.prepare('UPDATE shared_memories SET external_memory_id = NULL WHERE id = ?').bind(m.id).run();
  }
  if (retry) throw new Error('copy deferred');
}

const queueDelete = (db: D1Database, target: 'vector' | 'agent_memory', scope: string, ref: string) =>
  db.prepare('INSERT OR IGNORE INTO brain_external_deletes (target, scope_key, ref) VALUES (?, ?, ?)').bind(target, scope, ref).run();

async function runJob(env: MemoryEnv, s: BrainSettings, job: Job) {
  if (job.task === 'sync') return syncCopies(env, s, job.target_id);
  if (job.task === 'forget') return forgetOriginal(env, job.target_type as 'issue', job.target_id);
  if (job.target_type === 'memory' || job.target_type === 'comment') return;
  await ingestOriginal(env, s, job.target_type, job.target_id);
}

/** Deletes copies outside D1 that D1 no longer names. Failures wait and are tried again, and stay listed in the settings. */
async function runDeletes(env: MemoryEnv, limit: number) {
  const db = env.DB;
  const due = (
    await db
      .prepare(
        `SELECT id, target, scope_key, ref, attempts FROM brain_external_deletes WHERE run_after <= datetime('now') AND attempts < ?
         ORDER BY id LIMIT ?`
      )
      .bind(MAX_DELETE_ATTEMPTS, limit)
      .all<{ id: number; target: 'vector' | 'agent_memory'; scope_key: string; ref: string; attempts: number }>()
  ).results;
  let deleted = 0;
  const done = async (ids: number[]) => {
    if (ids.length)
      await db.prepare('DELETE FROM brain_external_deletes WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).run();
    deleted += ids.length;
  };
  const failed = async (row: (typeof due)[number], err: unknown) => {
    console.error(`Tasklog Brain ${row.target} deletion deferred:`, err instanceof Error ? err.name : 'error');
    await db
      .prepare(
        `UPDATE brain_external_deletes SET attempts = attempts + 1, last_error = ?, run_after = datetime('now', '+' || (5 << min(attempts, 8)) || ' minutes') WHERE id = ?`
      )
      .bind(err instanceof Error && err.message === 'timeout' ? 'timeout' : 'failed', row.id)
      .run();
  };
  const vectors = due.filter((d) => d.target === 'vector');
  if (vectors.length && env.VECTORIZE) {
    try {
      await deleteVectors(
        env,
        vectors.map((d) => d.ref)
      );
      await done(vectors.map((d) => d.id));
    } catch (err) {
      for (const row of vectors) await failed(row, err);
    }
  }
  for (const row of due.filter((d) => d.target === 'agent_memory')) {
    if (!env.AGENT_MEMORY) continue;
    try {
      await forgetAgentMemorySession(env, row.scope_key, row.ref);
      await done([row.id]);
    } catch (err) {
      await failed(row, err);
    }
  }
  return deleted;
}

export interface QueueRun {
  processed: number;
  failed: number;
  deleted: number;
}

/**
 * One pass of the scheduled worker, bounded in items and time so a tick stays short. When Tasklog Brain is off or
 * stopped, only deletions run: forgetting what was deleted never waits for a switch.
 */
export async function runBrainQueue(env: MemoryEnv, { maxItems = 15, deadlineMs = 20_000 } = {}): Promise<QueueRun> {
  const db = env.DB;
  const started = Date.now();
  const s = await brainSettings(db);
  const working = s.enabled && !s.paused;
  await db.prepare("UPDATE brain_queue SET state = 'pending' WHERE state = 'running' AND run_after < datetime('now', '-15 minutes')").run();
  const jobs = (
    await db
      .prepare(
        `UPDATE brain_queue SET state = 'running', attempts = attempts + 1, run_after = datetime('now')
         WHERE id IN (SELECT id FROM brain_queue WHERE state = 'pending' AND run_after <= datetime('now') AND (? OR task <> 'ingest')
           ORDER BY task = 'forget' DESC, run_after, id LIMIT ?)
         RETURNING id, task, target_type, target_id, generation, attempts`
      )
      .bind(working ? 1 : 0, maxItems)
      .all<Job>()
  ).results;
  const run: QueueRun = { processed: 0, failed: 0, deleted: 0 };
  for (const job of jobs) {
    if (Date.now() - started > deadlineMs) {
      await db.prepare("UPDATE brain_queue SET state = 'pending' WHERE id = ? AND state = 'running'").bind(job.id).run();
      continue;
    }
    try {
      await runJob(env, s, job);
      await db.prepare('DELETE FROM brain_queue WHERE id = ? AND generation = ?').bind(job.id, job.generation).run();
      run.processed++;
    } catch (err) {
      const last = job.attempts >= MAX_ATTEMPTS;
      console.error(`Tasklog Brain ${job.task} of ${job.target_type} failed:`, err instanceof Error ? err.name : 'error');
      await db
        .prepare(
          `UPDATE brain_queue SET state = ?, last_error = ?, run_after = datetime('now', '+' || (5 << attempts) || ' minutes')
           WHERE id = ? AND generation = ?`
        )
        .bind(
          last ? 'failed' : 'pending',
          err instanceof Error && err.message === 'copy deferred' ? 'deferred' : 'failed',
          job.id,
          job.generation
        )
        .run();
      if (last) run.failed++;
    }
  }
  run.deleted = await runDeletes(env, 20);
  return run;
}

/** Failed work goes back to the queue once a person asks, with its attempts reset. */
export async function retryFailed(db: D1Database) {
  const [queue, deletes] = await db.batch([
    db.prepare("UPDATE brain_queue SET state = 'pending', attempts = 0, run_after = datetime('now') WHERE state = 'failed'"),
    db.prepare("UPDATE brain_external_deletes SET attempts = 0, run_after = datetime('now') WHERE attempts > 0"),
  ]);
  return queue.meta.changes + deletes.meta.changes;
}

export async function queueStatus(db: D1Database) {
  const [queue, deletes] = await Promise.all([
    db.prepare('SELECT task, state, COUNT(*) AS n FROM brain_queue GROUP BY task, state').all<{ task: string; state: string; n: number }>(),
    db
      .prepare(
        'SELECT target, SUM(attempts = 0) AS pending, SUM(attempts > 0 AND attempts < ?) AS retrying, SUM(attempts >= ?) AS failed FROM brain_external_deletes GROUP BY target'
      )
      .bind(MAX_DELETE_ATTEMPTS, MAX_DELETE_ATTEMPTS)
      .all<{ target: string; pending: number; retrying: number; failed: number }>(),
  ]);
  return { queue: queue.results, external_deletes: deletes.results };
}
