// The button copies only this directory. Coordinate with the CLI and the updater through their D1 lock.
export function deployWithLock(query, migrate, publish) {
  const installed =
    query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('update_maintenance', 'update_jobs')").length > 0;
  // On a new D1, the migrations themselves create the lock table.
  if (!installed) migrate();

  const owner = `build:${crypto.randomUUID()}`;
  console.log(`D1 update_maintenance.owner = ${owner}`);
  let acquired;
  try {
    const rows = query(`INSERT OR IGNORE INTO update_maintenance (id, owner)
      SELECT 1, '${owner}'
      WHERE NOT EXISTS (SELECT 1 FROM update_jobs WHERE status IN ('queued','checking','switching','verifying','unknown'))
        AND NOT EXISTS (SELECT 1 FROM update_install)
      RETURNING id`);
    acquired = rows.length === 1;
    if (!acquired) throw new Error('更新作業中か、ワンクリック更新が有効です。README の「更新前の準備」を確認してください。');
    if (installed) migrate();
    publish();
  } finally {
    // D1 may have committed the INSERT even if its response was lost.
    if (acquired !== false) release(query, owner, acquired);
  }
}

function release(query, owner, acquired) {
  try {
    const rows = query(`DELETE FROM update_maintenance WHERE id = 1 AND owner = '${owner}' RETURNING id`);
    if (acquired && rows.length !== 1) throw new Error('保守ロックの所有者が変わりました');
  } catch (cause) {
    throw new Error(`ロックの解放を確認できません。D1 の update_maintenance で owner が ${owner} の行を確認してください。`, { cause });
  }
}
