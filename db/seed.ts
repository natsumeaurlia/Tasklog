import { defineSeed } from 'void/seed';
import { sqliteAsD1 } from '../scripts/lib/sqlite-d1.ts';
import type { SqliteHandle } from '../scripts/lib/sqlite-d1.ts';
import { hashPassword, randomHex } from '../server/auth.ts';
import { initProjectDefaults, recordActivity } from '../server/db.ts';
import type { IssueTypeRow, StatusRow } from '../server/types.ts';

function addDays(offset: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toISOString().slice(0, 10);
}

export async function seedDemoDataIfEmpty(env: { DB: D1Database }): Promise<boolean> {
  const existing = await env.DB.prepare('SELECT COUNT(*) as c FROM users').first<{ c: number }>();
  if ((existing?.c || 0) > 0) return false;

  const pwHash = await hashPassword('tasklog123');
  const demoUsers = [
    { user_id: 'admin', email: 'admin@tasklog.example', name: '山田 太郎', role: 'admin', color: '#4263EB' },
    { user_id: 'sato', email: 'sato@tasklog.example', name: '佐藤 美咲', role: 'member', color: '#1C7ED6' },
    { user_id: 'suzuki', email: 'suzuki@tasklog.example', name: '鈴木 健太', role: 'member', color: '#E8590C' },
    { user_id: 'tanaka', email: 'tanaka@tasklog.example', name: '田中 彩花', role: 'member', color: '#D6336C' },
  ];

  const userIds: number[] = [];
  for (const u of demoUsers) {
    const res = await env.DB.prepare(
      'INSERT INTO users (user_id, email, name, password_hash, role, avatar_color) VALUES (?, ?, ?, ?, ?, ?)'
    )
      .bind(u.user_id, u.email, u.name, pwHash, u.role, u.color)
      .run();
    userIds.push(res.meta.last_row_id);
    await env.DB.prepare("INSERT INTO api_keys (user_id, api_key, memo) VALUES (?, ?, 'デモ用APIキー')")
      .bind(res.meta.last_row_id, `pk_${randomHex(20)}`)
      .run();
  }
  const [adminId, satoId, suzukiId, tanakaId] = userIds;

  await env.DB.prepare("UPDATE space_settings SET space_name = 'Tasklog Demo Space' WHERE id = 1").run();

  const p1 = await env.DB.prepare(
    "INSERT INTO projects (project_key, name, description, icon_color, theme, created_by) VALUES ('TASK', 'Tasklog コア開発', 'Cloudflare Workers + D1 + R2で動作するOSSプロジェクト管理ツール', '#4655C4', 'indigo', ?)"
  )
    .bind(adminId)
    .run();
  const packId = p1.meta.last_row_id;
  await initProjectDefaults(env.DB, packId, adminId, 'Tasklog コア開発');
  for (const uid of [satoId, suzukiId, tanakaId]) {
    await env.DB.prepare("INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned) VALUES (?, ?, 'member', 1)")
      .bind(packId, uid)
      .run();
  }
  await env.DB.prepare('UPDATE project_members SET pinned = 1 WHERE project_id = ? AND user_id = ?').bind(packId, adminId).run();

  const p2 = await env.DB.prepare(
    "INSERT INTO projects (project_key, name, description, icon_color, theme, created_by) VALUES ('WEB', 'コーポレートサイト刷新', 'ブランドリニューアルとLP制作', '#c97279', 'rose', ?)"
  )
    .bind(adminId)
    .run();
  const webId = p2.meta.last_row_id;
  await initProjectDefaults(env.DB, webId, adminId, 'コーポレートサイト刷新');
  for (const uid of [satoId, tanakaId]) {
    await env.DB.prepare("INSERT OR IGNORE INTO project_members (project_id, user_id, role, pinned) VALUES (?, ?, 'member', 0)")
      .bind(webId, uid)
      .run();
  }

  const p3 = await env.DB.prepare(
    "INSERT INTO projects (project_key, name, description, icon_color, theme, created_by) VALUES ('MKT', 'OSSリリース施策', 'ローンチ準備とドキュメント整備', '#393939', 'charcoal', ?)"
  )
    .bind(adminId)
    .run();
  const mktId = p3.meta.last_row_id;
  await initProjectDefaults(env.DB, mktId, adminId, 'OSSリリース施策');

  async function getMeta(projectId: number): Promise<{ typeByName: Record<string, number>; statusByName: Record<string, number> }> {
    const types = (
      await env.DB.prepare('SELECT * FROM issue_types WHERE project_id = ? ORDER BY display_order').bind(projectId).all<IssueTypeRow>()
    ).results;
    const statuses = (
      await env.DB.prepare('SELECT * FROM statuses WHERE project_id = ? ORDER BY display_order').bind(projectId).all<StatusRow>()
    ).results;
    return {
      typeByName: Object.fromEntries(types.map((t) => [t.name, t.id])),
      statusByName: Object.fromEntries(statuses.map((s) => [s.name, s.id])),
    };
  }

  const catFe = (await env.DB.prepare("INSERT INTO categories (project_id, name) VALUES (?, 'フロントエンド')").bind(packId).run()).meta
    .last_row_id;
  const catBe = (await env.DB.prepare("INSERT INTO categories (project_id, name) VALUES (?, 'Workers API')").bind(packId).run()).meta
    .last_row_id;
  const catInfra = (await env.DB.prepare("INSERT INTO categories (project_id, name) VALUES (?, 'Cloudflareインフラ')").bind(packId).run())
    .meta.last_row_id;

  const ms1 = (
    await env.DB.prepare("INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (?, 'v1.0 MVPリリース', ?, ?)")
      .bind(packId, addDays(-10), addDays(14))
      .run()
  ).meta.last_row_id;
  const ms2 = (
    await env.DB.prepare("INSERT INTO milestones (project_id, name, start_date, release_due_date) VALUES (?, 'v1.1 GitHub連携強化', ?, ?)")
      .bind(packId, addDays(15), addDays(35))
      .run()
  ).meta.last_row_id;

  const packMeta = await getMeta(packId);
  const packIssues = [
    {
      type: 'タスク',
      status: '完了',
      priority: 2,
      assignee: adminId,
      cat: catInfra,
      ms: ms1,
      start: addDays(-9),
      due: addDays(-4),
      est: 6,
      act: 5.5,
      summary: 'Cloudflare D1スキーマ設計とマイグレーション整備',
      desc: 'プロジェクト・課題・Wiki・ファイル・GitHub連携を含むD1スキーマを設計。',
    },
    {
      type: 'タスク',
      status: '処理済み',
      priority: 2,
      assignee: satoId,
      cat: catFe,
      ms: ms1,
      start: addDays(-6),
      due: addDays(-1),
      est: 12,
      act: 10,
      summary: 'サイドバーと課題一覧UI実装',
      desc: 'グローバルバー・サイドバー・課題一覧テーブル・右スライドパネルを実装。',
    },
    {
      type: 'タスク',
      status: '処理中',
      priority: 2,
      assignee: adminId,
      cat: catFe,
      ms: ms1,
      start: addDays(-3),
      due: addDays(4),
      est: 16,
      act: 8,
      summary: 'ガントチャート（プロジェクト単体 & 横断ビュー）の実装',
      desc: 'バーのドラッグによる日程変更、日/週/月スケール切替、担当者グルーピング、サイドパネル詳細表示を実装。',
    },
    {
      type: 'バグ',
      status: '未対応',
      priority: 2,
      assignee: adminId,
      cat: catBe,
      ms: ms1,
      start: addDays(-4),
      due: addDays(-1),
      est: 3,
      act: null,
      summary: '課題一括更新時にマイルストーンを未設定に戻せない不具合',
      desc: '一括編集モーダルで空値を選択した際の挙動を修正する。',
    },
    {
      type: '要望',
      status: '処理中',
      priority: 3,
      assignee: suzukiId,
      cat: catBe,
      ms: ms1,
      start: addDays(-2),
      due: addDays(5),
      est: 10,
      act: 4,
      summary: 'GitHubリポジトリ連携とWebhook自動課題クローズ機能',
      desc: 'GitタブからGitHubのファイル・コミット・ブランチ・PRを閲覧できるようにする。',
    },
    {
      type: 'タスク',
      status: '未対応',
      priority: 3,
      assignee: tanakaId,
      cat: catFe,
      ms: ms1,
      start: addDays(1),
      due: addDays(7),
      est: 8,
      act: null,
      summary: 'プロジェクトデータのインポート・エクスポート機能',
      desc: 'JSON ファイルでのデータ書き出し・読み込みと、CSV ファイルからの課題取り込みに対応する。',
    },
    {
      type: '要望',
      status: '未対応',
      priority: 4,
      assignee: satoId,
      cat: catFe,
      ms: ms2,
      start: addDays(10),
      due: addDays(20),
      est: 6,
      act: null,
      summary: 'プロジェクト別テーマカラー切替（10色パレット）',
      desc: 'プロジェクト設定のテーマ画面からサイドバーのテーマカラーを変更できるようにする。',
    },
  ];

  let seq = 0;
  const createdPackIssues: { id: number; key: string; summary: string }[] = [];
  for (const it of packIssues) {
    seq++;
    const key = `TASK-${seq}`;
    const r = await env.DB.prepare(
      `INSERT INTO issues (project_id, key_id, issue_key, issue_type_id, summary, description, status_id, priority_id, assignee_id, category_id, milestone_id, start_date, due_date, estimated_hours, actual_hours, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        packId,
        seq,
        key,
        packMeta.typeByName[it.type],
        it.summary,
        it.desc,
        packMeta.statusByName[it.status],
        it.priority,
        it.assignee,
        it.cat,
        it.ms,
        it.start,
        it.due,
        it.est,
        it.act,
        adminId,
        it.assignee
      )
      .run();
    const issueId = r.meta.last_row_id;
    createdPackIssues.push({ id: issueId, key, summary: it.summary });
    await recordActivity(env.DB, {
      projectId: packId,
      type: 1,
      issueId,
      content: { issue_key: key, summary: it.summary },
      userId: it.assignee,
    });
  }

  seq++;
  const subKey = `TASK-${seq}`;
  await env.DB.prepare(
    `INSERT INTO issues (project_id, key_id, issue_key, parent_issue_id, issue_type_id, summary, description, status_id, priority_id, assignee_id, category_id, milestone_id, start_date, due_date, created_by, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      packId,
      seq,
      subKey,
      createdPackIssues[2].id,
      packMeta.typeByName['タスク'],
      'ガントチャート左ペインの折りたたみ対応',
      '左テーブルの表示/非表示を切り替え可能にする。',
      packMeta.statusByName['処理中'],
      3,
      satoId,
      catFe,
      ms1,
      addDays(0),
      addDays(3),
      adminId,
      satoId
    )
    .run();

  await env.DB.prepare('UPDATE projects SET issue_seq = ? WHERE id = ?').bind(seq, packId).run();

  await env.DB.prepare('INSERT INTO issue_comments (issue_id, content, change_log_json, created_by) VALUES (?, ?, ?, ?)')
    .bind(
      createdPackIssues[2].id,
      '@sato サイドパネルのUI素晴らしいです！ドラッグでの日程変更も動作しました。',
      JSON.stringify([{ field: 'status_id', label: '状態', old: '未対応', new: '処理中' }]),
      adminId
    )
    .run();
  await env.DB.prepare("INSERT INTO stars (target_type, target_id, user_id) VALUES ('issue', ?, ?)")
    .bind(createdPackIssues[2].id, satoId)
    .run();

  const ghRepo = await env.DB.prepare(
    "INSERT INTO github_repos (project_id, owner, repo, display_name, default_branch, auto_close_issues, space_credentials) VALUES (?, 'tasklog-demo', 'tasklog', 'tasklog-demo/tasklog', 'main', 1, 1)"
  )
    .bind(packId)
    .run();
  await env.DB.prepare(
    `INSERT INTO github_events (project_id, repo_id, event_type, ref_number, title, body, author, url, sha, state, linked_issue_keys_json)
     VALUES (?, ?, 'pull_request', 12, 'feat: ガントチャートとボードのD&D対応 (TASK-3)', 'TASK-3 のガントチャート実装を追加しました。', 'sato', '', 'a8f3d21', 'open', '["TASK-3"]')`
  )
    .bind(packId, ghRepo.meta.last_row_id)
    .run();
  await env.DB.prepare(
    `INSERT INTO github_events (project_id, repo_id, event_type, title, body, author, url, sha, state, linked_issue_keys_json)
     VALUES (?, ?, 'push', 'feat(db): D1 initial migration schema (fixes TASK-1)', 'fixes TASK-1', 'admin', '', 'c91e04b', 'pushed', '["TASK-1"]')`
  )
    .bind(packId, ghRepo.meta.last_row_id)
    .run();

  const webMeta = await getMeta(webId);
  const webIssues = [
    {
      type: 'タスク',
      status: '処理中',
      priority: 2,
      assignee: satoId,
      start: addDays(-4),
      due: addDays(6),
      summary: 'トップページ新デザインのカンプ作成',
    },
    {
      type: 'タスク',
      status: '未対応',
      priority: 3,
      assignee: tanakaId,
      start: addDays(2),
      due: addDays(10),
      summary: '導入事例ページのヒアリングと原稿執筆',
    },
    {
      type: 'バグ',
      status: '完了',
      priority: 2,
      assignee: adminId,
      start: addDays(-7),
      due: addDays(-2),
      summary: 'モバイル表示時のグローバルナビ崩れ修正',
    },
  ];
  let wSeq = 0;
  for (const wi of webIssues) {
    wSeq++;
    const key = `WEB-${wSeq}`;
    const r = await env.DB.prepare(
      `INSERT INTO issues (project_id, key_id, issue_key, issue_type_id, summary, description, status_id, priority_id, assignee_id, start_date, due_date, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        webId,
        wSeq,
        key,
        webMeta.typeByName[wi.type],
        wi.summary,
        webMeta.statusByName[wi.status],
        wi.priority,
        wi.assignee,
        wi.start,
        wi.due,
        adminId,
        wi.assignee
      )
      .run();
    await recordActivity(env.DB, {
      projectId: webId,
      type: 1,
      issueId: r.meta.last_row_id,
      content: { issue_key: key, summary: wi.summary },
      userId: wi.assignee,
    });
  }
  await env.DB.prepare('UPDATE projects SET issue_seq = ? WHERE id = ?').bind(wSeq, webId).run();

  const wikiPages = [
    {
      name: 'Cloudflareデプロイ手順',
      tags: ['インフラ', 'Cloudflare'],
      content:
        '# Cloudflare Workers デプロイ手順\n\n月額$5のWorkers Paidプランで運用できます。\n\n```bash\nnpx wrangler d1 create tasklog-db\nnpx wrangler r2 bucket create tasklog-storage\nnpm run db:migrate:remote\nnpm run deploy\n```\n',
    },
    {
      name: 'データのインポート・エクスポート',
      tags: ['運用', 'ガイド'],
      content:
        '# データのインポート・エクスポート\n\nプロジェクト設定の「インポート・エクスポート」から次の入出力を利用できます。\n\n1. **プロジェクトJSON入出力（tasklog-export-v1）**\n2. **課題CSVインポート（UTF-8 / Shift_JIS 対応）**\n3. **REST API / tasklog CLI による一括操作**\n',
    },
  ];
  for (const wp of wikiPages) {
    const wr = await env.DB.prepare(
      'INSERT INTO wikis (project_id, name, content, tags_json, version, created_by, updated_by) VALUES (?, ?, ?, ?, 1, ?, ?)'
    )
      .bind(packId, wp.name, wp.content, JSON.stringify(wp.tags), adminId, adminId)
      .run();
    await env.DB.prepare('INSERT INTO wiki_revisions (wiki_id, version, name, content, updated_by) VALUES (?, 1, ?, ?, ?)')
      .bind(wr.meta.last_row_id, wp.name, wp.content, adminId)
      .run();
  }

  // The demo issues name their category in `issues.category_id`; the category list of an issue lives in `issue_categories`.
  await env.DB.prepare(
    'INSERT OR IGNORE INTO issue_categories (issue_id, category_id) SELECT id, category_id FROM issues WHERE category_id IS NOT NULL'
  ).run();

  return true;
}

// `void db seed` hands over the local D1 database as a Drizzle client over better-sqlite3.
export default defineSeed(async (ctx) => {
  if (ctx.dialect !== 'sqlite') throw new Error(`Tasklog seeds a D1 (sqlite) database, got ${ctx.dialect}`);
  // Drizzle keeps the driver handle on `$client`; its type is not part of the seed context.
  const { $client } = ctx.db as unknown as { $client: SqliteHandle };
  const seeded = await seedDemoDataIfEmpty({ DB: sqliteAsD1($client) });
  console.log(seeded ? 'Seeded Tasklog demo data.' : 'Database already contains data.');
});
