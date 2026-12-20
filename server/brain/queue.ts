import { sql } from 'drizzle-orm';
import { flushStorageDeletes } from '../files.ts';
import { outboundText, type MemoryEnv } from '../memory.ts';
import { orm } from '../orm.ts';
import type { SharedMemoryRow } from '../types.ts';
import { dropStaleDigests, proposeRelations } from './consolidation.ts';
import { settleAccepting } from './dreaming.ts';
import { forgetOriginal, ingestOriginal } from './ingest.ts';
import { deleteVectors, embed, forgetAgentMemorySession, ProviderUnavailable, rememberInAgentMemory, upsertVector } from './providers.ts';
import { brainSettings, externalBlock, type BrainSettings } from './settings.ts';

const MAX_ATTEMPTS = 3;
export const MAX_DELETE_ATTEMPTS = 10;

interface Job {
  id: number;
  task: 'ingest' | 'forget' | 'sync';
  target_type: 'issue' | 'comment' | 'wiki' | 'document' | 'memory';
  target_id: number;
  generation: number;
  attempts: number;
}

/** Signals a temporary pause (manual stop, quota or daily budget): re-queue without burning retry attempts. */
class SyncDeferred extends Error {
  readonly runAfter: string | null;
  constructor(runAfter: string | null = null) {
    super('copy deferred');
    this.runAfter = runAfter;
  }
}

/** The Agent Memory session id of an approved version, 64 bytes at most. */
export const copyId = (m: Pick<SharedMemoryRow, 'id' | 'version' | 'scope_generation'>) =>
  `tl-m${m.id}-v${m.version}-g${m.scope_generation}`;

/** The Vectorize id of an approved version also names the embedding generation, so a new model re-embeds every copy. */
export const vectorCopyId = (m: Pick<SharedMemoryRow, 'id' | 'version' | 'scope_generation'>) => `${copyId(m)}-e1`;

const stageDeleteIntent = (db: D1Database, target: 'vector' | 'agent_memory', scope: string, ref: string) =>
  db
    .prepare(
      `INSERT INTO brain_external_deletes (target, scope_key, ref, run_after) VALUES (?, ?, ?, datetime('now', '+5 minutes'))
       ON CONFLICT (target, ref) DO UPDATE SET scope_key = excluded.scope_key, run_after = excluded.run_after, attempts = 0`
    )
    .bind(target, scope, ref)
    .run();

const promoteDeleteNow = (db: D1Database, target: 'vector' | 'agent_memory', scope: string, ref: string) =>
  db
    .prepare(
      `INSERT INTO brain_external_deletes (target, scope_key, ref, run_after) VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT (target, ref) DO UPDATE SET scope_key = excluded.scope_key, run_after = datetime('now'), attempts = 0`
    )
    .bind(target, scope, ref)
    .run();

/**
 * Brings the Vectorize and Agent Memory copies of one memory in line with D1.
 * Before writing outside D1, a write-ahead delete intent is recorded with a 5-minute grace window so that a crash,
 * timeout, or concurrent consent withdrawal never leaves an orphaned external copy. Committing the copy ID in D1
 * re-checks consent generation and service enablement atomically, and only then removes the write-ahead delete intent.
 */
async function syncCopies(env: MemoryEnv, id: number, remainingMs: () => number) {
  const db = env.DB;
  const s = await brainSettings(db);
  const [m] = await orm(db).all<SharedMemoryRow>(sql`SELECT * FROM shared_memories WHERE id = ${id}`);
  if (!(m as SharedMemoryRow | undefined)) return;
  const outbound = await outboundText(db, m, s);
  const body = outbound && `${outbound.body}${outbound.applies_to ? `\n適用: ${outbound.applies_to}` : ''}`;
  const text = outbound && `${outbound.title}\n${body}`;
  const wanted = copyId(m);
  const wantedVector = vectorCopyId(m);
  let deferred = false;
  let deferUntil: string | null = null;
  let transientError = false;

  const vectorBlock = externalBlock(env, s, 'vector');
  if (outbound && body && vectorBlock === null) {
    if (m.vector_id !== wantedVector) {
      try {
        // Record write-ahead delete intent BEFORE calling Vectorize so timeouts/crashes are cleaned up.
        await stageDeleteIntent(db, 'vector', m.scope_key, wantedVector);
        const [values] = await embed(env, s, [body], 'document', remainingMs(), { titles: [outbound.title] });
        await upsertVector(env, s, wantedVector, m.scope_key, values, m.id, remainingMs());
        const saved = await db
          .prepare(
            `UPDATE shared_memories SET vector_id = ?
             WHERE id = ? AND version = ? AND scope_generation = ? AND status = 'approved'
               AND EXISTS (SELECT 1 FROM org_settings WHERE id = 1 AND brain_consent_at IS NOT NULL
                 AND brain_consent_generation = ? AND brain_vector_enabled = 1)`
          )
          .bind(wantedVector, m.id, m.version, m.scope_generation, s.consentGeneration)
          .run();
        if (saved.meta.changes) {
          await db.prepare("DELETE FROM brain_external_deletes WHERE target = 'vector' AND ref = ?").bind(wantedVector).run();
        } else {
          await promoteDeleteNow(db, 'vector', m.scope_key, wantedVector);
        }
      } catch (err) {
        if (!(err instanceof ProviderUnavailable)) throw err;
        if (err.reason === 'quota' || err.reason === 'budget' || err.reason === 'blocked') {
          deferred = true;
          const fresh = await brainSettings(db);
          deferUntil = fresh.pausedUntil;
        } else {
          transientError = true;
        }
      }
    }
  } else if (text && (vectorBlock === 'stopped' || vectorBlock === 'quota')) {
    if (m.vector_id !== wantedVector) {
      deferred = true;
      deferUntil = s.pausedUntil;
    }
  } else if (m.vector_id && (!text || !s.vector || !s.consentAt)) {
    await db.prepare('UPDATE shared_memories SET vector_id = NULL WHERE id = ?').bind(m.id).run();
  }

  const amBlock = externalBlock(env, s, 'agent_memory');
  if (text && amBlock === null) {
    if (m.external_memory_id !== wanted) {
      try {
        await stageDeleteIntent(db, 'agent_memory', m.scope_key, wanted);
        await rememberInAgentMemory(env, s, m.scope_key, wanted, text, remainingMs());
        const saved = await db
          .prepare(
            `UPDATE shared_memories SET external_memory_id = ?
             WHERE id = ? AND version = ? AND scope_generation = ? AND status = 'approved'
               AND EXISTS (SELECT 1 FROM org_settings WHERE id = 1 AND brain_consent_at IS NOT NULL
                 AND brain_consent_generation = ? AND brain_agent_memory_enabled = 1)`
          )
          .bind(wanted, m.id, m.version, m.scope_generation, s.consentGeneration)
          .run();
        if (saved.meta.changes) {
          await db.prepare("DELETE FROM brain_external_deletes WHERE target = 'agent_memory' AND ref = ?").bind(wanted).run();
        } else {
          await promoteDeleteNow(db, 'agent_memory', m.scope_key, wanted);
        }
      } catch (err) {
        if (!(err instanceof ProviderUnavailable)) throw err;
        if (err.reason === 'quota' || err.reason === 'budget' || err.reason === 'blocked') {
          deferred = true;
          const fresh = await brainSettings(db);
          deferUntil ??= fresh.pausedUntil;
        } else {
          transientError = true;
        }
      }
    }
  } else if (text && (amBlock === 'stopped' || amBlock === 'quota')) {
    if (m.external_memory_id !== wanted) {
      deferred = true;
      deferUntil ??= s.pausedUntil;
    }
  } else if (m.external_memory_id && (!text || !s.agentMemory || !s.consentAt)) {
    await db.prepare('UPDATE shared_memories SET external_memory_id = NULL WHERE id = ?').bind(m.id).run();
  }

  if (transientError) throw new Error('copy deferred');
  if (deferred) throw new SyncDeferred(deferUntil);
}

async function runJob(env: MemoryEnv, s: BrainSettings, job: Job, remainingMs: () => number) {
  if (job.task === 'sync') return syncCopies(env, job.target_id, remainingMs);
  if (job.task === 'forget') return forgetOriginal(env, job.target_type as 'issue', job.target_id);
  if (job.target_type === 'memory' || job.target_type === 'comment') return;
  const { flagged } = await ingestOriginal(env, s, job.target_type, job.target_id, remainingMs);
  if (flagged) console.warn(`Brain held ${flagged} section(s) that read like instructions to an AI`);
}

/** The services outside D1 this deployment can delete copies from. */
export function deleteTargets(env: MemoryEnv) {
  const targets: ('vector' | 'agent_memory')[] = [];
  if (env.VECTORIZE) targets.push('vector');
  if (env.AGENT_MEMORY) targets.push('agent_memory');
  return targets;
}

/** Deletes copies outside D1 that D1 no longer names. Only bound targets are fetched before LIMIT so unbound rows never starve bound ones. */
async function runDeletes(env: MemoryEnv, limit: number, remainingMs: () => number) {
  if (remainingMs() <= 500) return 0;
  const db = env.DB;
  let deleted = 0;

  // Reclaim any expired write-ahead R2 intents whose objects were never committed as active index_key.
  if (env.STORAGE) {
    const intents = (
      await db
        .prepare("SELECT r2_key FROM brain_r2_intents WHERE run_after <= datetime('now') ORDER BY run_after LIMIT ?")
        .bind(limit)
        .all<{ r2_key: string }>()
    ).results.map((r) => r.r2_key);
    if (intents.length) {
      const [queued] = await db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO pending_storage_deletes (r2_key)
             SELECT value FROM json_each(?)
             WHERE NOT EXISTS (SELECT 1 FROM shared_memories WHERE index_key = value)
             RETURNING r2_key`
          )
          .bind(JSON.stringify(intents)),
        db.prepare('DELETE FROM brain_r2_intents WHERE r2_key IN (SELECT value FROM json_each(?))').bind(JSON.stringify(intents)),
      ]);
      const orphanKeys = (queued.results as { r2_key: string }[]).map((r) => r.r2_key);
      if (orphanKeys.length) {
        await flushStorageDeletes({ DB: env.DB, STORAGE: env.STORAGE }, orphanKeys)
          .then(() => {
            deleted += orphanKeys.length;
          })
          .catch(() => {});
      }
    }
  }

  const targets = deleteTargets(env);
  if (!targets.length || remainingMs() <= 500) return deleted;

  const due = (
    await db
      .prepare(
        `SELECT id, target, scope_key, ref, attempts FROM brain_external_deletes
         WHERE target IN (SELECT value FROM json_each(?)) AND attempts < ? AND run_after <= datetime('now')
         ORDER BY id LIMIT ?`
      )
      .bind(JSON.stringify(targets), MAX_DELETE_ATTEMPTS, limit)
      .all<{ id: number; target: 'vector' | 'agent_memory'; scope_key: string; ref: string; attempts: number }>()
  ).results;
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
  if (vectors.length && env.VECTORIZE && remainingMs() > 500) {
    try {
      await deleteVectors(
        env,
        vectors.map((d) => d.ref),
        remainingMs()
      );
      await done(vectors.map((d) => d.id));
    } catch (err) {
      for (const row of vectors) await failed(row, err);
    }
  }
  for (const row of due.filter((d) => d.target === 'agent_memory')) {
    if (!env.AGENT_MEMORY || remainingMs() <= 500) break;
    try {
      await forgetAgentMemorySession(env, row.scope_key, row.ref, remainingMs());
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
  related: number;
}

/**
 * One pass of the scheduled worker, bounded in items and time.
 * Uses `brain_queue_locks` per `(task, target_type, target_id)` so concurrent passes never run old and new generations
 * of the same target simultaneously, and only increments `attempts` when a job actually starts executing.
 */
export async function runBrainQueue(env: MemoryEnv, { maxItems = 15, deadlineMs = 20_000 } = {}): Promise<QueueRun> {
  const db = env.DB;
  const started = Date.now();
  const remainingMs = () => deadlineMs - (Date.now() - started);
  const s = await brainSettings(db);
  const working = s.enabled && !s.paused;

  await db.batch([
    db.prepare("DELETE FROM brain_queue_locks WHERE lease_until <= datetime('now')"),
    db.prepare(
      `UPDATE brain_queue SET state = 'pending' WHERE state = 'running' AND run_after < datetime('now', '-15 minutes')
       AND NOT EXISTS (SELECT 1 FROM brain_queue_locks l WHERE l.task = brain_queue.task AND l.target_type = brain_queue.target_type AND l.target_id = brain_queue.target_id)`
    ),
  ]);

  const candidates = (
    await db
      .prepare(
        `SELECT id, task, target_type, target_id, generation, attempts FROM brain_queue q
         WHERE q.state = 'pending' AND q.run_after <= datetime('now') AND (? OR q.task <> 'ingest')
           AND NOT EXISTS (SELECT 1 FROM brain_queue_locks l WHERE l.task = q.task AND l.target_type = q.target_type AND l.target_id = q.target_id AND l.lease_until > datetime('now'))
         ORDER BY q.task = 'forget' DESC, q.run_after, q.id LIMIT ?`
      )
      .bind(working ? 1 : 0, maxItems)
      .all<Job>()
  ).results;

  // Neither waits for a switch: a stale digest's text leaves D1, and a proposal left half accepted is settled. A failure
  // of either leaves the jobs below, among them the deletions outside D1, to run.
  const logged = (name: string) => (err: unknown) =>
    console.error(`Tasklog Brain ${name} failed:`, err instanceof Error ? err.name : 'error');
  await dropStaleDigests(db).catch(logged('stale digest cleanup'));
  await settleAccepting(db).catch(logged('accepting proposal settlement'));
  const run: QueueRun = { processed: 0, failed: 0, deleted: 0, related: 0 };
  for (const job of candidates) {
    if (remainingMs() <= 500) break;
    const leaseId = crypto.randomUUID();
    const lock = await db
      .prepare(
        `INSERT OR IGNORE INTO brain_queue_locks (task, target_type, target_id, lease_id, lease_until)
         VALUES (?, ?, ?, ?, datetime('now', '+5 minutes')) RETURNING lease_id`
      )
      .bind(job.task, job.target_type, job.target_id, leaseId)
      .first<{ lease_id: string }>();
    if (!lock) continue;

    // Claim the exact generation we saw; only mark running and record start once the lease is ours.
    const claimed = await db
      .prepare(
        `UPDATE brain_queue SET state = 'running', run_after = datetime('now')
         WHERE id = ? AND state = 'pending' AND generation = ? RETURNING id, task, target_type, target_id, generation, attempts`
      )
      .bind(job.id, job.generation)
      .first<Job>();
    if (!claimed) {
      await db
        .prepare('DELETE FROM brain_queue_locks WHERE task = ? AND target_type = ? AND target_id = ? AND lease_id = ?')
        .bind(job.task, job.target_type, job.target_id, leaseId)
        .run();
      continue;
    }

    try {
      await runJob(env, s, claimed, remainingMs);
      await db.prepare('DELETE FROM brain_queue WHERE id = ? AND generation = ?').bind(claimed.id, claimed.generation).run();
      run.processed++;
    } catch (err) {
      if (err instanceof SyncDeferred) {
        // Temporary pause/quota/budget: re-queue without burning an attempt.
        const nextRun = err.runAfter ? sql`${err.runAfter}` : sql`datetime('now', '+15 minutes')`;
        await orm(db).run(
          sql`UPDATE brain_queue SET state = 'pending', last_error = 'deferred', run_after = ${nextRun}
              WHERE id = ${claimed.id} AND generation = ${claimed.generation}`
        );
      } else {
        const nextAttempts = claimed.attempts + 1;
        const last = nextAttempts >= MAX_ATTEMPTS;
        console.error(`Tasklog Brain ${claimed.task} of ${claimed.target_type} failed:`, err instanceof Error ? err.name : 'error');
        await db
          .prepare(
            `UPDATE brain_queue SET state = ?, attempts = ?, last_error = ?, run_after = datetime('now', '+' || (5 << ?) || ' minutes')
             WHERE id = ? AND generation = ?`
          )
          .bind(
            last ? 'failed' : 'pending',
            nextAttempts,
            err instanceof Error && err.message === 'copy deferred' ? 'deferred' : 'failed',
            nextAttempts,
            claimed.id,
            claimed.generation
          )
          .run();
        if (last) run.failed++;
      }
    } finally {
      // If a newer generation arrived while we held the lock, ensure it is pending for the next tick.
      await db.batch([
        db
          .prepare("UPDATE brain_queue SET state = 'pending' WHERE id = ? AND state = 'running' AND generation <> ?")
          .bind(claimed.id, claimed.generation),
        db
          .prepare('DELETE FROM brain_queue_locks WHERE task = ? AND target_type = ? AND target_id = ? AND lease_id = ?')
          .bind(job.task, job.target_type, job.target_id, leaseId),
      ]);
    }
  }
  run.deleted = await runDeletes(env, 20, remainingMs);
  run.related = await proposeRelations(env, s, remainingMs);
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
