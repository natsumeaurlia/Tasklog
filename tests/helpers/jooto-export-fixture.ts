import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { buildZip } from './zip-builder.ts';
import type { ZipFile } from './zip-builder.ts';

/**
 * A made-up Jooto organisation export in the shape of the `assumed-v0` profile (`cli/src/jooto/profiles.ts`):
 * 4 users, 3 projects, and in the first project every case the reader and the mapping have to handle.
 */

const DDL = `
CREATE TABLE organizations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, display_name TEXT, email TEXT NOT NULL, role TEXT NOT NULL, avatar_url TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE boards (id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT, archived INTEGER NOT NULL DEFAULT 0, folder_id INTEGER, created_at TEXT, updated_at TEXT);
CREATE TABLE board_users (board_id INTEGER NOT NULL, user_id INTEGER NOT NULL, role TEXT NOT NULL);
CREATE TABLE lists (id INTEGER PRIMARY KEY, board_id INTEGER NOT NULL, name TEXT NOT NULL, "order" INTEGER, color TEXT, archived INTEGER NOT NULL DEFAULT 0, auto_task_status TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE categories (id INTEGER PRIMARY KEY, board_id INTEGER NOT NULL, name TEXT NOT NULL, color TEXT);
CREATE TABLE tasks (id INTEGER PRIMARY KEY, board_id INTEGER NOT NULL, list_id INTEGER NOT NULL, task_number INTEGER NOT NULL, name TEXT NOT NULL, description TEXT, status TEXT, start_date_time TEXT, deadline_date_time TEXT, effort TEXT, actual TEXT, archived INTEGER NOT NULL DEFAULT 0, creator_id INTEGER, created_at TEXT, updated_at TEXT, work_start_at TEXT, work_end_at TEXT);
CREATE TABLE task_assignees (task_id INTEGER NOT NULL, user_id INTEGER NOT NULL);
CREATE TABLE task_categories (task_id INTEGER NOT NULL, category_id INTEGER NOT NULL);
CREATE TABLE checklists (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, title TEXT NOT NULL);
CREATE TABLE items (id INTEGER PRIMARY KEY, checklist_id INTEGER NOT NULL, content TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0, start_date_time TEXT, deadline_date_time TEXT);
CREATE TABLE item_assignees (item_id INTEGER NOT NULL, user_id INTEGER NOT NULL);
CREATE TABLE comments (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, sender_id INTEGER, content TEXT, created_at TEXT NOT NULL);
CREATE TABLE attachments (id INTEGER PRIMARY KEY, board_id INTEGER NOT NULL, task_id INTEGER, comment_id INTEGER, owner_id INTEGER, name TEXT NOT NULL, content_type TEXT, size INTEGER, uploaded_at TEXT);
CREATE TABLE activities (id INTEGER PRIMARY KEY, board_id INTEGER NOT NULL, task_id INTEGER, sender_id INTEGER, action TEXT, created_at TEXT NOT NULL);
CREATE TABLE folders (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
`;

type Rows = Record<string, SQLInputValue[][]>;

/** The files attached in the export, by attachment id. */
export const FIXTURE_FILES: Readonly<Record<number, { name: string; data: Uint8Array }>> = {
  301: { name: 'screen.png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]) },
  302: { name: '手順.txt', data: new TextEncoder().encode('1. 開く\n2. 閉じる\n') },
  303: { name: 'デザイン仕様.pdf', data: new TextEncoder().encode('%PDF-1.4 made-up\n') },
};

const ROWS: Rows = {
  organizations: [[100, 'サンプル組織', '2025-01-01 00:00:00']],
  users: [
    [1, 'kanri', '管理 一郎', 'admin@example.com', 'administrator', null, null, null],
    [2, 'yamada', '山田 太郎', 'yamada@example.com', 'staff', null, null, null],
    [3, 'sato', '', 'sato@example.com', 'staff', null, null, null],
    [4, 'etsuran', '閲覧 次郎', 'viewer@example.com', 'viewer', null, null, null],
  ],
  boards: [
    [1, '開発 Alpha', '開発チームの **作業** 一覧', 0, null, null, null],
    [2, '営業チーム', '', 0, null, null, null],
    [3, 'Old Archive', null, 1, null, null, null],
  ],
  board_users: [
    [1, 1, 'owner'],
    [1, 2, 'member'],
    [1, 3, 'sub_member'],
    [1, 4, 'viewer'],
    [2, 1, 'owner'],
    [2, 2, 'member'],
    [3, 1, 'owner'],
  ],
  lists: [
    [11, 1, 'ToDo', 1, '#2196F3', 0, 'to_do', null, null],
    [12, 1, '作業中', 2, '#FF9800', 0, 'in_progress', null, null],
    [13, 1, '完了', 3, '#4CAF50', 0, 'done', null, null],
    [14, 1, 'メモ', 4, null, 0, null, null, null],
    [15, 1, '旧リスト', 5, null, 1, null, null, null],
    [21, 2, 'やること', 1, null, 0, null, null, null],
    [22, 2, '済', 2, null, 0, null, null, null],
    [31, 3, 'Backlog', 1, null, 0, null, null, null],
  ],
  categories: [
    [41, 1, '優先度:高', '#F44336'],
    [42, 1, '優先度:中', '#FFC107'],
    [43, 1, 'バグ', null],
    [44, 1, '設計', '#9C27B0'],
  ],
  // id, board, list, number, name, description, status, start, deadline, effort, actual, archived, creator, created, updated
  tasks: [
    [
      101,
      1,
      11,
      1,
      '朝の打ち合わせ',
      '',
      'to_do',
      '2026-03-14 23:00:00',
      '2026-03-16 09:00:00',
      null,
      null,
      0,
      1,
      '2026-03-01 00:00:00',
      '2026-03-02 00:00:00',
    ],
    [102, 1, 12, 2, '仕様の確認', '仕様書を読む', 'in_progress', '2026-03-01', '2026-03-05', null, null, 0, 2, '2026-03-01 01:00:00', null],
    [
      103,
      1,
      12,
      3,
      '不具合の修正',
      '再現手順:\n1. 開く',
      'in_progress',
      '2026-03-10 01:30:00',
      '2026-03-12 08:00:00',
      '3',
      '2.5',
      0,
      2,
      '2026-03-09 00:00:00',
      '2026-03-11 00:00:00',
    ],
    [104, 1, 13, 4, '画面の作成', '', 'done', '2026-02-01', '2026-02-10', null, null, 0, 3, '2026-01-20 00:00:00', '2026-02-10 00:00:00'],
    [105, 1, 14, 5, '終わったメモ', '', 'done', '2026-04-01', '2026-04-02', null, null, 0, 1, '2026-03-20 00:00:00', null],
    [106, 1, 11, 6, '資料の準備', '', 'to_do', '2026-03-03', '2026-03-04', null, null, 0, 2, '2026-03-01 02:00:00', null],
    [107, 1, 12, 7, '会議', '', 'pending', '2026-03-20 05:00:00', '2026-03-20 06:00:00', null, null, 0, 1, '2026-03-18 00:00:00', null],
    [108, 1, 11, 8, '日付なし A', '', 'to_do', null, null, null, null, 0, null, null, null],
    [109, 1, 14, 9, '日付なし B', '', 'to_do', '', '', null, null, 0, 1, '2026-01-10 00:00:00', null],
    [110, 1, 15, 10, '開始日だけ', '', 'to_do', '2026-05-01', null, null, null, 0, 1, '2026-01-11 00:00:00', null],
    [111, 1, 11, 11, 'アーカイブしたタスク', '', 'done', null, null, null, null, 1, 1, '2026-01-12 00:00:00', null],
    [112, 1, 15, 12, '古いリストのタスク', '', 'in_progress', null, null, null, null, 0, 1, '2026-01-13 00:00:00', null],
    [201, 2, 21, 1, '見積もり作成', '', 'to_do', '2026-06-01', null, null, null, 0, 1, '2026-05-01 00:00:00', null],
    [202, 2, 22, 2, '契約', '', 'done', null, '2026-06-30', null, null, 0, 2, '2026-05-02 00:00:00', null],
    [301, 3, 31, 1, '昔の作業', '', 'done', null, null, null, null, 0, 1, '2024-01-01 00:00:00', null],
  ],
  task_assignees: [
    [102, 2],
    [103, 2],
    [103, 3],
    [202, 2],
  ],
  task_categories: [
    [102, 43],
    [103, 41],
    [103, 42],
    [103, 43],
  ],
  checklists: [
    [501, 104, 'デザイン'],
    [502, 104, 'リリース'],
  ],
  items: [
    [601, 501, '画面案', 1, null, '2026-02-05 06:00:00'],
    [602, 501, 'レビュー', 0, null, null],
    [603, 502, '告知', 0, '2026-02-08', null],
  ],
  item_assignees: [
    [601, 2],
    [601, 3],
  ],
  comments: [
    [701, 106, 2, '確認しました \u{1F44D}', '2026-03-02 01:00:00'],
    [702, 106, 3, '1 行目\n2 行目', '2026-03-02 02:00:00'],
    [703, 106, 2, '', '2026-03-02 03:00:00'],
    [704, 106, 9, '前任者のメモ', '2026-03-01 00:00:00'],
    [705, 103, 1, '手順書を添付します', '2026-03-11 00:00:00'],
  ],
  attachments: [
    [301, 1, 106, 703, 2, FIXTURE_FILES[301].name, 'image/png', FIXTURE_FILES[301].data.length, '2026-03-02 03:00:00'],
    [302, 1, 103, 705, 1, FIXTURE_FILES[302].name, 'text/plain', FIXTURE_FILES[302].data.length, '2026-03-11 00:00:00'],
    [303, 1, 102, null, 3, FIXTURE_FILES[303].name, 'application/pdf', FIXTURE_FILES[303].data.length, '2026-03-01 01:00:00'],
  ],
  activities: [
    [801, 1, 108, 3, 'create', '2026-01-05 00:00:00'],
    [802, 1, 108, 2, 'update', '2026-01-06 00:00:00'],
  ],
  folders: [[1, '部署 A']],
};

export interface ExportFixtureOptions {
  /** The folder the attachments are in: `attachment/` (the default) or `attachments/`. */
  attachmentFolder?: 'attachment' | 'attachments';
  /** Removes a column after the data is in, for an export whose shape differs from the profile. */
  dropColumn?: { table: string; column: string };
  /** Removes a table. */
  dropTable?: string;
  /** Attachments whose file the ZIP leaves out, by id. */
  omitFiles?: number[];
  /** More attachments, each a copy of attachment `of` on the same task under the new id, with `data` as its bytes if given. */
  copies?: { id: number; of: number; data?: Uint8Array }[];
  /** The name an attachment's file has in the ZIP, by id, where it differs from the name in the database. */
  fileNames?: Record<number, string>;
  /** More files in the ZIP, by their path in it. */
  extraFiles?: ZipFile[];
  /** Statements run on the database once its rows are in. */
  sql?: string[];
}

/** The bytes of a made-up `export.sqlite`. */
export function buildExportSqlite(options: ExportFixtureOptions = {}): Uint8Array {
  const dir = mkdtempSync(path.join(tmpdir(), 'jooto-fixture-'));
  try {
    const file = path.join(dir, 'export.sqlite');
    const db = new DatabaseSync(file);
    db.exec(DDL);
    for (const [table, rows] of Object.entries(ROWS)) {
      // A row fills the first columns of its table; the rest stay null.
      const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[])
        .slice(0, rows[0].length)
        .map((column) => `"${column.name}"`);
      const insert = db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
      for (const row of rows) insert.run(...row);
    }
    const copy = db.prepare(
      'INSERT INTO attachments SELECT ?, board_id, task_id, comment_id, owner_id, name, content_type, size, uploaded_at FROM attachments WHERE id = ?'
    );
    for (const { id, of } of options.copies ?? []) copy.run(id, of);
    for (const statement of options.sql ?? []) db.exec(statement);
    if (options.dropColumn) db.exec(`ALTER TABLE ${options.dropColumn.table} DROP COLUMN ${options.dropColumn.column}`);
    if (options.dropTable) db.exec(`DROP TABLE ${options.dropTable}`);
    db.close();
    return new Uint8Array(readFileSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The files of the export as they are laid out in the ZIP. */
export function exportFiles(options: ExportFixtureOptions = {}): ZipFile[] {
  const folder = options.attachmentFolder ?? 'attachment';
  return [
    { name: 'README.txt', data: 'このファイルは組織情報のエクスポートです。\n添付ファイルは attachment フォルダにあります。\n' },
    { name: 'export.sqlite', data: buildExportSqlite(options) },
    { name: `${folder}/` },
    ...Object.entries(FIXTURE_FILES)
      .filter(([id]) => !options.omitFiles?.includes(Number(id)))
      .map(([id, file]) => ({ name: `${folder}/${id}/${options.fileNames?.[Number(id)] ?? file.name}`, data: file.data })),
    ...(options.copies ?? []).map(({ id, of, data }) => ({
      name: `${folder}/${id}/${FIXTURE_FILES[of].name}`,
      data: data ?? FIXTURE_FILES[of].data,
    })),
    ...(options.extraFiles ?? []),
  ];
}

/** A made-up organisation export ZIP. */
export function buildJootoExportZip(options: ExportFixtureOptions = {}): Uint8Array {
  return buildZip(exportFiles(options));
}
