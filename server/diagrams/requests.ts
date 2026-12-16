import { isRequestId } from '../../spec/idempotency.ts';
import { DiagramError, invalid, mismatchedRequest } from './errors.ts';
import { sha256 } from './storage.ts';

export function requestId(request: Request) {
  const key = request.headers.get('Idempotency-Key');
  if (!isRequestId(key)) return invalid('Idempotency-Key に UUID を指定してください');
  return key.toLowerCase();
}

export type Receipt = { actor: number; op: string; key: string; hash: string };
export async function receipt(actor: number, op: string, key: string, input: unknown): Promise<Receipt> {
  return { actor, op, key, hash: await sha256(JSON.stringify(input)) };
}

/** Access is checked by the caller before looking up a prior response. */
export async function priorResult<T>(db: D1Database, { actor, op, key, hash }: Receipt): Promise<T | null> {
  const row = await db
    .prepare('SELECT request_hash,result_json FROM diagram_requests WHERE actor_id=? AND op=? AND request_id=?')
    .bind(actor, op, key)
    .first<{ request_hash: string; result_json: string }>();
  if (!row) return null;
  if (row.request_hash !== hash) return mismatchedRequest();
  return JSON.parse(row.result_json) as T;
}

type ReceiptOptions = {
  // An idempotent no-op is successful only if the actor can still perform it.
  allowNoop?: { sql: string; params: (string | number)[] };
  after?: D1PreparedStatement[];
  current?: unknown;
};

function receiptStatement(db: D1Database, token: Receipt, result: unknown, allowNoop?: ReceiptOptions['allowNoop']) {
  return db
    .prepare(
      `INSERT INTO diagram_requests (actor_id,op,request_id,request_hash,result_json)
    SELECT ?,?,?,?,? WHERE changes()=1 ${allowNoop ? 'OR (' + allowNoop.sql + ')' : ''}`
    )
    .bind(token.actor, token.op, token.key, token.hash, JSON.stringify(result), ...(allowNoop?.params ?? []));
}

/** Put the receipt immediately after the conditional write, in the same transaction.
 * A concurrent duplicate rolls the entire batch back, then reads the winner. */
export async function applyOnce<T extends object>(
  db: D1Database,
  token: Receipt,
  statements: D1PreparedStatement[],
  result: T,
  options: ReceiptOptions = {}
): Promise<T> {
  const prior = await priorResult<T>(db, token);
  if (prior) return prior;
  return commitOnce(db, token, statements, result, options);
}

/** For operations which already checked priorResult before preparing data in R2. */
export async function commitOnce<T extends object>(
  db: D1Database,
  token: Receipt,
  statements: D1PreparedStatement[],
  result: T,
  options: ReceiptOptions = {}
): Promise<T> {
  const record = receiptStatement(db, token, result, options.allowNoop);
  try {
    const batch = await db.batch([...statements, record, ...(options.after ?? [])]);
    if (batch[statements.length].meta.changes === 1) return result;
  } catch (err) {
    const concurrent = await priorResult<T>(db, token);
    if (concurrent) return concurrent;
    throw err;
  }
  const concurrent = await priorResult<T>(db, token);
  if (concurrent) return concurrent;
  throw new DiagramError('図の状態が更新されています。再読み込みしてください', 409, 'CONFLICT', options.current);
}
