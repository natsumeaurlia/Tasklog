import type { Env } from '../types.ts';
import { DiagramError, mismatchedRequest } from './errors.ts';
import { priorResult, type Receipt } from './requests.ts';
import { readBlob, storeBlob } from './storage.ts';

// Bound R2 operations and peak memory independently of the number of images.
// The source revision and its ordered membership are immutable once ready.
const PAGE = 128;
export async function stageCopy(env: Env, token: Receipt, source: string, rev: number, blobs: string[]) {
  const { actor, key, hash } = token;
  const db = env.DB;
  const job = await db
    .prepare(
      `INSERT INTO diagram_copy_jobs(actor_id,request_id,request_hash,target_id)
    SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM diagram_requests WHERE actor_id=? AND op='diagram.copy' AND request_id=?)
    ON CONFLICT(actor_id,request_id) DO UPDATE SET touched_at=datetime('now')
      WHERE request_hash=excluded.request_hash AND collecting=0
    RETURNING target_id,copied`
    )
    .bind(actor, key, hash, 'd_' + crypto.randomUUID(), actor, key)
    .first<{ target_id: string; copied: number }>();
  if (!job) {
    const winner = await priorResult<{ id: string }>(db, token);
    if (winner) return { state: 'committed' as const, id: winner.id };
    const prior = await db
      .prepare('SELECT request_hash FROM diagram_copy_jobs WHERE actor_id=? AND request_id=?')
      .bind(actor, key)
      .first<{ request_hash: string }>();
    if (prior && prior.request_hash !== hash) return mismatchedRequest();
    throw new DiagramError('複製の一時ファイルを整理中です。もう一度お試しください', 409, 'COPY_CLEANUP');
  }
  const id = job.target_id;
  const end = Math.min(job.copied + PAGE, blobs.length);
  for (const blob of blobs.slice(job.copied, end)) {
    const bytes = await readBlob(env.STORAGE, source, blob, rev);
    await storeBlob(env.STORAGE, id, blob, bytes);
  }
  if (end < blobs.length) {
    await db
      .prepare(
        `UPDATE diagram_copy_jobs SET copied=max(copied,?),touched_at=datetime('now')
        WHERE target_id=? AND collecting=0`
      )
      .bind(end, id)
      .run();
    return { state: 'pending' as const, copied: end, total: blobs.length };
  }
  return { state: 'ready' as const, id };
}

/** Only abandoned, unpublished namespaces may be removed. Claiming one
 * prevents both resumption and the final publication transaction. */
export async function collectAbandonedCopies({ DB: db, STORAGE: storage }: Env) {
  const claimed = await db
    .prepare(
      `UPDATE diagram_copy_jobs SET collecting=1
    WHERE target_id IN (SELECT j.target_id FROM diagram_copy_jobs j
      WHERE j.touched_at<datetime('now','-1 day') AND NOT EXISTS (SELECT 1 FROM diagrams d WHERE d.id=j.target_id)
      ORDER BY j.touched_at LIMIT 4)
    RETURNING target_id`
    )
    .all<{ target_id: string }>();
  for (const { target_id: id } of claimed.results) {
    if (!/^d_[a-f0-9-]{36}$/.test(id)) continue;
    const prefix = 'diagrams/v1/' + id + '/';
    const page = await storage.list({ prefix, limit: 512 });
    const keys = page.objects.map((object) => object.key);
    if (!keys.every((key) => key.startsWith(prefix))) throw new Error('Unexpected copy object');
    if (keys.length) await storage.delete(keys);
    if (!page.truncated) await db.prepare('DELETE FROM diagram_copy_jobs WHERE target_id=? AND collecting=1').bind(id).run();
  }
}
