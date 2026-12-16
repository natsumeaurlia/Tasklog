import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { importJooto } from '../../cli/src/import-jooto.ts';
import { shapeOf } from '../../cli/src/jooto/inspect.ts';
import { ExportError, openExportSource, sqliteLoader } from '../../cli/src/jooto/sqlite-source.ts';
import type { JBoard, JTask } from '../../importers/jooto/model.ts';
import { boardToImport } from '../../importers/jooto/to-bundle.ts';
import { FIXTURE_FILES, buildExportSqlite, buildJootoExportZip, exportFiles } from '../helpers/jooto-export-fixture.ts';
import type { ExportFixtureOptions } from '../helpers/jooto-export-fixture.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-jooto-sqlite-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

let count = 0;
function zipFile(options: ExportFixtureOptions = {}): string {
  const file = path.join(scratch, `${++count}.zip`);
  fs.writeFileSync(file, buildJootoExportZip(options));
  return file;
}

const open = (input: string, timeZone = 'Asia/Tokyo') => openExportSource(input, { timeZone, loadSqlite: sqliteLoader() });

async function firstBoard(input: string, timeZone?: string): Promise<{ board: JBoard; task: (key: string) => JTask }> {
  const source = await open(input, timeZone);
  const board = await source.readBoard('b1');
  await source.close();
  return { board, task: (key) => board.tasks.find((task) => task.key === key)! };
}

describe('openExportSource', () => {
  it('reads one snapshot while a separate WAL connection updates a project after preflight', async () => {
    const file = path.join(scratch, 'concurrent.sqlite');
    fs.writeFileSync(file, buildExportSqlite());
    const writer = new DatabaseSync(file);
    try {
      writer.exec("PRAGMA journal_mode=WAL; UPDATE tasks SET description='initial' WHERE board_id=2");
      const source = await open(file);
      try {
        const before = await source.readBoard('b2');
        assert.equal(before.tasks[0].description, 'initial');
        writer.exec("UPDATE tasks SET description='updated after preflight' WHERE board_id=2");
        assert.equal(
          writer.prepare('SELECT description FROM tasks WHERE board_id=2 LIMIT 1').get()?.description,
          'updated after preflight'
        );
        assert.deepEqual(await source.readBoard('b2'), before);
      } finally {
        await source.close();
      }
    } finally {
      writer.close();
    }
  });

  it('reads the organisation, its people and its projects', async () => {
    const source = await open(zipFile());
    assert.equal(source.label, '組織情報のエクスポート ZIP');
    assert.deepEqual(source.meta.source, {
      kind: 'org_zip',
      id: 'jooto:org:100',
      has_ids: true,
      fingerprint: createHash('sha256').update(buildExportSqlite()).digest('hex'),
    });
    assert.deepEqual(source.meta.users, [
      { key: 'u1', name: 'kanri', display_name: '管理 一郎', email: 'admin@example.com', org_role: 'administrator' },
      { key: 'u2', name: 'yamada', display_name: '山田 太郎', email: 'yamada@example.com', org_role: 'staff' },
      { key: 'u3', name: 'sato', display_name: '', email: 'sato@example.com', org_role: 'staff' },
      { key: 'u4', name: 'etsuran', display_name: '閲覧 次郎', email: 'viewer@example.com', org_role: 'viewer' },
    ]);
    assert.deepEqual(source.boards, [
      { key: 'b1', title: '開発 Alpha', archived: false },
      { key: 'b2', title: '営業チーム', archived: false },
      { key: 'b3', title: 'Old Archive', archived: true },
    ]);
    assert.ok(source.files);
    await source.close();
  });

  it('reads one project: members, lists, labels and every task', async () => {
    const { board, task } = await firstBoard(zipFile());
    assert.deepEqual(board.members, [
      { user_key: 'u1', role: 'owner' },
      { user_key: 'u2', role: 'member' },
      { user_key: 'u3', role: 'sub_member' },
      { user_key: 'u4', role: 'viewer' },
    ]);
    assert.deepEqual(
      board.lists.map((list) => [list.key, list.name, list.auto_status, list.archived]),
      [
        ['l11', 'ToDo', 'to_do', false],
        ['l12', '作業中', 'in_progress', false],
        ['l13', '完了', 'done', false],
        ['l14', 'メモ', null, false],
        ['l15', '旧リスト', null, true],
      ]
    );
    assert.deepEqual(board.labels.at(0), { key: 'c41', name: '優先度:高', color: '#F44336', position: 41 });
    assert.equal(board.tasks.length, 12);
    assert.deepEqual(
      board.tasks.map((item) => item.number),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    );

    const fix = task('t103');
    assert.deepEqual(fix.label_keys, ['c41', 'c42', 'c43']);
    assert.deepEqual(fix.assignee_keys, ['u2', 'u3']);
    assert.equal(fix.effort, 3);
    assert.equal(fix.actual, 2.5);
    assert.equal(fix.description, '再現手順:\n1. 開く');
    assert.equal(task('t111').archived, true);
    assert.equal(task('t112').list_key, 'l15');
  });

  it('turns UTC times into the dates and times of --timezone and keeps dates alone as they are', async () => {
    const { task } = await firstBoard(zipFile());
    // 23:00 UTC is 08:00 the next morning in Tokyo; read as UTC the bar would start a day early.
    assert.deepEqual(task('t101').start, { date: '2026-03-15', time: '08:00' });
    assert.deepEqual(task('t101').deadline, { date: '2026-03-16', time: '18:00' });
    assert.deepEqual(task('t102').start, { date: '2026-03-01', time: null });
    assert.deepEqual(task('t110').start, { date: '2026-05-01', time: null });
    assert.equal(task('t110').deadline, null);
    assert.equal(task('t108').start, null);
    assert.equal(task('t109').start, null);

    const utc = await firstBoard(zipFile(), 'UTC');
    assert.deepEqual(utc.task('t101').start, { date: '2026-03-14', time: '23:00' });
    assert.deepEqual(utc.task('t102').start, { date: '2026-03-01', time: null });
  });

  it('reads checklists, comments, attachments and the creation of tasks from the activities', async () => {
    const { task } = await firstBoard(zipFile());
    assert.deepEqual(task('t104').checklists, [
      {
        title: 'デザイン',
        items: [
          { content: '画面案', checked: true, assignee_keys: ['u2', 'u3'], start: null, deadline: { date: '2026-02-05', time: '15:00' } },
          { content: 'レビュー', checked: false, assignee_keys: [], start: null, deadline: null },
        ],
      },
      {
        title: 'リリース',
        items: [{ content: '告知', checked: false, assignee_keys: [], start: { date: '2026-02-08', time: null }, deadline: null }],
      },
    ]);

    const comments = task('t106').comments;
    assert.deepEqual(
      comments.map((comment) => [comment.key, comment.author_key, comment.author_name, comment.body, comment.created_at]),
      [
        ['cm704', 'u9', '退会したユーザー', '前任者のメモ', '2026-03-01 00:00:00'],
        ['cm701', 'u2', '山田 太郎', '確認しました \u{1F44D}', '2026-03-02 01:00:00'],
        ['cm702', 'u3', 'sato', '1 行目\n2 行目', '2026-03-02 02:00:00'],
        ['cm703', 'u2', '山田 太郎', '', '2026-03-02 03:00:00'],
      ]
    );
    assert.deepEqual(comments.at(-1)!.attachment_keys, ['a301']);
    assert.deepEqual(task('t106').attachments, [
      {
        key: 'a301',
        file_name: 'screen.png',
        content_type: 'image/png',
        size: FIXTURE_FILES[301].data.length,
        uploaded_at: '2026-03-02 03:00:00',
        owner_key: 'u2',
        comment_key: 'cm703',
        locator: 'attachment/301/screen.png',
      },
    ]);
    assert.deepEqual(
      task('t102').attachments.map((attachment) => [attachment.key, attachment.comment_key, attachment.locator]),
      [['a303', null, 'attachment/303/デザイン仕様.pdf']]
    );

    assert.equal(task('t108').creator_key, 'u3');
    assert.equal(task('t108').created_at, '2026-01-05 00:00:00');
    assert.equal(task('t108').updated_at, '2026-01-06 00:00:00');
    assert.equal(task('t101').created_at, '2026-03-01 00:00:00');
  });

  it('finds attachments under attachments/ and reads an unpacked folder the same way', async () => {
    const plural = await firstBoard(zipFile({ attachmentFolder: 'attachments' }));
    assert.equal(plural.task('t106').attachments[0].locator, 'attachments/301/screen.png');

    const root = path.join(scratch, 'unpacked');
    for (const file of exportFiles()) {
      const target = path.join(root, file.name as string);
      if ((file.name as string).endsWith('/')) fs.mkdirSync(target, { recursive: true });
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.data ?? '');
      }
    }
    const source = await open(root);
    assert.equal(source.label, '組織情報のエクスポート（展開したフォルダ）');
    const board = await source.readBoard('b1');
    const attachment = board.tasks.find((task) => task.key === 't103')!.attachments[0];
    assert.deepEqual(await source.files!.read(attachment.locator!), Buffer.from(FIXTURE_FILES[302].data));
    await source.close();
  });

  it('maps to a bundle with the times, the archive and the mismatch', async () => {
    const source = await open(zipFile());
    const project = boardToImport(source.meta, await source.readBoard('b1'), { now: new Date('2026-12-09T00:00:00Z') });
    await source.close();
    assert.equal(project.project_key, 'ALPHA');
    assert.deepEqual(project.mismatches, { closed_status_in_open_list: 1, open_status_in_closed_list: 0 });
    assert.deepEqual(project.excluded_viewers, ['閲覧 次郎']);
    const morning = project.bundle.issues.find((issue) => issue.key_id === 1)!;
    assert.equal(morning.start_date, '2026-03-15');
    assert.equal(morning.start_time, '08:00');
    assert.deepEqual(Object.keys(morning.custom_fields), ['Jooto ステータス']);
    const archived = project.bundle.issues.filter((issue) => issue.status_name === 'アーカイブ').map((issue) => issue.key_id);
    assert.deepEqual(archived, [10, 11, 12]);
    assert.equal(project.attachments.length, 3);
    assert.deepEqual(source.meta.warnings, []);
  });

  it('takes the creator of a task from all its activities, on any project, and the times from the project only', async () => {
    const { task } = await firstBoard(zipFile({ sql: ["INSERT INTO activities VALUES (800, 2, 108, 1, 'move', '2026-01-01 00:00:00')"] }));
    assert.equal(task('t108').creator_key, 'u1');
    assert.equal(task('t108').created_at, '2026-01-05 00:00:00');
    assert.equal(task('t108').updated_at, '2026-01-06 00:00:00');
  });

  it('finds a file whose name the ZIP keeps decomposed, and reports two that compose to the same name', async () => {
    const decomposed = FIXTURE_FILES[303].name.normalize('NFD');
    assert.notEqual(decomposed, FIXTURE_FILES[303].name);
    const { task } = await firstBoard(
      zipFile({ fileNames: { 303: decomposed }, extraFiles: [{ name: `attachment/${FIXTURE_FILES[303].name}`, data: 'wrong file' }] })
    );
    const found = task('t102').attachments[0];
    assert.equal(found.locator, `attachment/303/${decomposed}`);
    assert.equal(found.size, FIXTURE_FILES[303].data.length);

    // U+0327 and U+0301 in either order compose to one name, which neither path is as it stands.
    const composed = 'ȩ́.txt'.normalize('NFC');
    const source = await open(
      zipFile({
        sql: [`UPDATE attachments SET name = '${composed}' WHERE id = 302`],
        fileNames: { 302: 'ȩ́.txt' },
        extraFiles: [{ name: 'attachment/302/ȩ́.txt', data: 'other' }],
      })
    );
    const board = await source.readBoard('b1');
    const twice = board.tasks.find((t) => t.key === 't103')!.attachments.find((a) => a.key === 'a302')!;
    assert.equal(twice.locator, null);
    assert.ok(
      source.meta.warnings.some((w) => /文字の表し方（NFC と NFD）違いで複数あり/.test(w)),
      source.meta.warnings.join('\n')
    );
    await source.close();
  });

  it('uses the public assigned_user_ids, categories and sender fields when present in SQLite', async () => {
    const db = path.join(scratch, 'api-fields.sqlite');
    fs.writeFileSync(
      db,
      buildExportSqlite({
        sql: [
          'ALTER TABLE tasks ADD COLUMN assigned_user_ids TEXT',
          'ALTER TABLE items ADD COLUMN assigned_user_ids TEXT',
          'ALTER TABLE tasks ADD COLUMN categories TEXT',
          'ALTER TABLE comments ADD COLUMN sender TEXT',
          'UPDATE tasks SET assigned_user_ids=(SELECT json_group_array(user_id) FROM task_assignees WHERE task_id=tasks.id)',
          'UPDATE items SET assigned_user_ids=(SELECT json_group_array(user_id) FROM item_assignees WHERE item_id=items.id)',
          "UPDATE tasks SET categories=(SELECT json_group_array(json_object('id', category_id)) FROM task_categories WHERE task_id=tasks.id)",
          "UPDATE comments SET sender=json_object('id',sender_id)",
          'ALTER TABLE comments DROP COLUMN sender_id',
          'DROP TABLE task_assignees',
          'DROP TABLE item_assignees',
          'DROP TABLE task_categories',
          'DROP TABLE activities',
        ],
      })
    );
    const actual = await firstBoard(db);
    const ref = await firstBoard(zipFile());
    for (const issue of ref.board.tasks) {
      const read = actual.task(issue.key);
      assert.deepEqual(read.assignee_keys, issue.assignee_keys);
      assert.deepEqual(read.label_keys, issue.label_keys);
      assert.deepEqual(read.checklists, issue.checklists);
      assert.deepEqual(read.comments, issue.comments);
    }
  });

  it('uses activity timestamps when task timestamps are missing from the database', async () => {
    const { task } = await firstBoard(
      zipFile({
        sql: [
          'ALTER TABLE tasks DROP COLUMN creator_id',
          'ALTER TABLE tasks DROP COLUMN created_at',
          'ALTER TABLE tasks DROP COLUMN updated_at',
        ],
      })
    );
    assert.deepEqual(
      [task('t108').creator_key, task('t108').created_at, task('t108').updated_at],
      ['u3', '2026-01-05 00:00:00', '2026-01-06 00:00:00']
    );
  });

  it('reads relationship tables without rowids and discards out-of-range timestamps', async () => {
    const sql = ['task_assignees:task_id:user_id', 'task_categories:task_id:category_id', 'item_assignees:item_id:user_id'].flatMap(
      (spec) => {
        const [table, left, right] = spec.split(':');
        return [
          `ALTER TABLE ${table} RENAME TO old_${table}`,
          `CREATE TABLE ${table} (${left} INTEGER, ${right} INTEGER, PRIMARY KEY(${left},${right})) WITHOUT ROWID`,
          `INSERT INTO ${table} SELECT * FROM old_${table}`,
        ];
      }
    );
    sql.push(
      'ALTER TABLE comments RENAME COLUMN created_at TO original_date',
      'ALTER TABLE comments ADD COLUMN created_at INTEGER',
      'UPDATE comments SET created_at=8640000000000001'
    );
    const s = await open(zipFile({ sql }));
    try {
      const result = await s.readBoard('b1');
      assert.ok(result.tasks.some((t) => t.assignee_keys.length && t.label_keys.length));
      assert.ok(result.tasks.flatMap((t) => t.comments).every((c) => c.created_at === null));
      assert.match(s.meta.warnings.join(''), /読めない日時/);
    } finally {
      await s.close();
    }
  });

  it('reads nothing from a database of another shape and names what is missing', async () => {
    await assert.rejects(open(zipFile({ dropColumn: { table: 'items', column: 'checked' } })), (err: Error) => {
      assert.ok(err instanceof ExportError);
      assert.match(err.message, /何も取り込んでいません/);
      assert.match(err.message, /items の列: checked/);
      assert.match(err.message, /items: id, checklist_id, content, start_date_time, deadline_date_time/);
      return true;
    });
    await assert.rejects(open(zipFile({ dropTable: 'comments' })), /テーブル: comments/);
  });

  it('points at an inspect command that runs as it is written', async () => {
    const input = path.join(scratch, "team's $export.zip");
    fs.renameSync(zipFile({ dropTable: 'comments' }), input);
    const message = await open(input).then(
      () => '',
      (err: Error) => err.message
    );
    const guided = /^tasklog import jooto --inspect -- '(.*)' の出力を添えて/m.exec(message);
    assert.ok(guided, message);
    assert.ok(guided[1].includes("'\"'\"'"));
    const file = guided[1].replaceAll("'\"'\"'", "'");
    assert.equal(file, input);
    assert.match(message, /README の本文はそのまま出る/);
    const out: string[] = [];
    const code = await importJooto(['--inspect', '--', file], {
      env: {},
      out: (text) => void out.push(text),
      err: () => {},
      interactive: false,
      readInput: () => Promise.resolve(''),
      inputLines: async function* () {},
      ask: () => Promise.resolve(''),
      connect: () => {
        throw new Error('no server');
      },
      fetch: () => Promise.reject(new Error('no server')),
      run: () => {
        throw new Error('This test runs no program');
      },
      openBrowser: () => Promise.resolve(false),
      sleep: () => Promise.resolve(),
      now: () => 0,
    });
    assert.equal(code, 0);
    assert.match(out.join('\n'), /合うプロファイル: なし/);
  });

  it('asks for Node.js 22.13 when node:sqlite cannot be loaded', async () => {
    const load = sqliteLoader(() => Promise.reject(new Error('No such built-in module: node:sqlite')));
    await assert.rejects(
      load(),
      (err: Error) => err instanceof ExportError && /Node\.js 22\.13 以降が必要です（今の Node\.js: v/.test(err.message)
    );
  });
});

describe('shapeOf', () => {
  it('keeps the separators of dates and hides every digit and letter', () => {
    assert.equal(shapeOf('2026-03-14 23:00:00'), '9999-99-99 99:99:99');
    assert.equal(shapeOf('2026-03-14T23:00:00.000Z'), '9999-99-99a99:99:99.999a');
    assert.equal(shapeOf('山田 太郎 x@example.com'), 'aa aa aaaaaaaaa.aaa');
  });
});
