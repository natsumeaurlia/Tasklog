import { it } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { withMaintenance } from '../../cli/src/update.ts';
import { deployWithLock as deploy } from '../../deploy/cloudflare/maintenance.mjs';
import { createMemoryDb } from '../helpers/memory-db.ts';

const noop = () => {};

function database(sqlite = createMemoryDb().sqlite) {
  return (sql) => sqlite.prepare(sql).all();
}

it('bootstraps an empty D1 before taking the lock and never publishes a failed migration', () => {
  const fresh = new DatabaseSync(':memory:');
  const query = database(fresh);
  const fail = () => {
    throw new Error('migration failed');
  };
  assert.throws(() => deploy(query, fail, assert.fail), /migration failed/);
  const migrate = () => fresh.exec(readFileSync(new URL('../../db/migrations/0017_app_updates.sql', import.meta.url), 'utf8'));
  const locks = [];
  deploy(query, migrate, () => locks.push(...query('SELECT owner FROM update_maintenance')));
  assert.equal(locks.length, 1);
  assert.deepEqual(query('SELECT * FROM update_maintenance'), []);
  fresh.close();
});

it('excludes the CLI during migrations and publication and releases the lock on failure', () => {
  const query = database();
  const blocked = () => assert.throws(() => withMaintenance(query, assert.fail), /配備が進行中/);
  withMaintenance(query, () => assert.throws(() => deploy(query, assert.fail, assert.fail), /更新作業中/));
  const fail = () => {
    blocked();
    throw new Error('interrupted');
  };
  assert.throws(() => deploy(query, fail, assert.fail), /interrupted/);
  assert.throws(() => deploy(query, blocked, fail), /interrupted/);
  const actions = [];
  deploy(
    query,
    () => actions.push('migrate'),
    () => actions.push('publish')
  );
  assert.deepEqual(actions, ['migrate', 'publish']);
  assert.deepEqual(query('SELECT * FROM update_maintenance'), []);
});

it('does not migrate during an unresolved update or while the updater is registered', () => {
  const query = database();
  query(`INSERT INTO update_jobs (id, candidate_id, actor, session_id, source_worker, source_build, target_version, target_build, integrity, status)
    VALUES ('job', 'candidate', 1, 1, 'worker', 'source', '1.0.1', 'target', 'hash', 'unknown')`);
  const blocked = () => assert.throws(() => deploy(query, assert.fail, assert.fail), /更新作業中/);
  for (const status of ['queued', 'checking', 'switching', 'verifying', 'unknown']) {
    query(`UPDATE update_jobs SET status = '${status}'`);
    blocked();
  }
  query("UPDATE update_jobs SET status = 'failed'");
  deploy(query, noop, noop);
  query("INSERT INTO update_install (id, runner_id, worker_version, build_id) VALUES (1, 'runner', 'worker', 'source')");
  blocked();
});

it('releases only its own lock if D1 commits the insert but loses the response', () => {
  const query = database();
  const lost = (sql) => {
    const rows = query(sql);
    if (sql.startsWith('INSERT')) throw new Error('response lost');
    return rows;
  };
  const attempt = () => assert.throws(() => deploy(lost, assert.fail, assert.fail), /response lost/);
  attempt();
  assert.deepEqual(query('SELECT * FROM update_maintenance'), []);
  withMaintenance(query, attempt);
});

it('identifies the retained lock when cleanup cannot reach D1', () => {
  const query = database();
  const disconnected = (sql) => {
    if (sql.startsWith('DELETE')) throw new Error('unreachable');
    return query(sql);
  };
  assert.throws(
    () => deploy(disconnected, noop, noop),
    (error) => {
      const [{ owner }] = query('SELECT owner FROM update_maintenance');
      return error.message.includes(owner) && error.cause.message === 'unreachable';
    }
  );
});
