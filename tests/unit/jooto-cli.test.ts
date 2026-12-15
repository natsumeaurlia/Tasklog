import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importCommand } from '../../cli/src/import.ts';
import { importJooto } from '../../cli/src/import-jooto.ts';
import type { Io } from '../../cli/src/io.ts';
import { withImportId } from '../../cli/src/jooto/push.ts';
import { sqliteLoader } from '../../cli/src/jooto/sqlite-source.ts';
import type { LoadSqlite } from '../../cli/src/jooto/sqlite-source.ts';
import { UsageError } from '../../spec/client.ts';
import { buildJootoExportZip, exportFiles, FIXTURE_FILES } from '../helpers/jooto-export-fixture.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-jooto-cli-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const HEADER = 'リスト,タスク番号,タスク名,説明,ラベル,担当者,開始日,締切日,チェックリスト,チェックリスト項目,コメント';
const CSV = `﻿${[
  HEADER,
  '未着手,1,T-001 準備,,"優先度:高, 設計",山田 太郎,2026-03-01T09:30:00+09:00,2026-03-02,手順,一,山田 太郎: 了解',
  ',,,,,,,,"",二,佐藤 花子:  ',
  '未着手,2,T-002 実装,,指定なし,,,,,,',
  '完了,3,T-003 確認,,設計,佐藤 花子,2026-03-05,2026-03-05,,,',
].join('\r\n')}\r\n`;
const csvFile = path.join(scratch, '2026-12-08_120000_サンプル.csv');
fs.writeFileSync(csvFile, CSV);
const zipFile = path.join(scratch, 'jooto-export.zip');
fs.writeFileSync(zipFile, buildJootoExportZip());

/** Runs `tasklog import jooto` with no Tasklog connection configured. */
async function run(argv: string[], env: Io['env'] = {}, options: { loadSqlite?: LoadSqlite; writeLine?: Io['writeLine'] } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: { TASKLOG_CONFIG: path.join(scratch, 'none.json'), ...env },
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    writeLine: options.writeLine,
    interactive: false,
    readInput: () => Promise.resolve(''),
    inputLines: async function* () {},
    ask: () => Promise.resolve(''),
    connect: () => {
      throw new Error('This test has no server');
    },
    fetch: () => Promise.reject(new Error('This test has no server')),
    run: () => {
      throw new Error('This test runs no program');
    },
    openBrowser: () => Promise.resolve(false),
    sleep: () => Promise.resolve(),
    now: () => 0,
  };
  const code = await importJooto(argv, io, {
    loadSqlite: options.loadSqlite ?? sqliteLoader(),
    now: () => Date.parse('2026-12-09T00:00:00Z'),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** Writes the files of the fixture export into `folder`, as unpacking its ZIP does. */
function unpack(folder: string): void {
  fs.mkdirSync(folder);
  for (const file of exportFiles()) {
    if (typeof file.name !== 'string') continue;
    const target = path.join(folder, file.name);
    if (file.data === undefined) fs.mkdirSync(target, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.data);
    }
  }
}

const usage = async (argv: string[], message: RegExp) =>
  assert.rejects(run(argv), (e: Error) => e instanceof UsageError && message.test(e.message));
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('tasklog import jooto: options', () => {
  it('turns down the same combinations as tasklog import backlog', async () => {
    await usage([csvFile, '--dry-run', '-o', 'x.json'], /--dry-run は --out \/ --push/);
    await usage([csvFile, '-o', '-', '--json'], /--out -（標準出力）と --push \/ --json/);
    await usage([csvFile, '-o', '-', '--push'], /--out -（標準出力）と --push \/ --json/);
    await usage([csvFile, '--no-push'], /--no-push/);
    await usage([zipFile, '--include-archived'], /--include-archived は --all-projects/);
    await usage([zipFile, '-p', '開発 Alpha', '--all-projects'], /-p と --all-projects/);
    await usage([zipFile, '--all-projects', '--target-key', 'SITE'], /単一プロジェクト時のみ/);
    await usage([zipFile, '-p', '開発 Alpha', '-p', '営業チーム', '--target-name', 'x'], /単一プロジェクト時のみ/);
    await usage([csvFile, '--target-key', 'a'], /--target-key は 2〜20 文字/);
    await usage([csvFile, '--target-key', '9999'], /--target-key を数字だけにはできません/);
    await usage([zipFile, '--all-projects', '--project-key', '開発 Alpha=2026'], /プロジェクトキーを数字だけにはできません.*: 2026/);
    await usage([zipFile, '--list-projects', '-p', '開発 Alpha'], /--list-projects には/);
    await usage([zipFile, '--inspect', '--dry-run'], /--inspect には --json 以外/);
    await usage([csvFile, '--bogus'], /不明なオプション/);
  });

  it('removes the extracted SQLite database before a stdout reader can stop the command', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    let extracted = '';
    const tracked = new Proxy(DatabaseSync, {
      construct(target, args) {
        extracted = String(args[0]);
        assert.ok(fs.existsSync(extracted));
        return Reflect.construct(target, args);
      },
    });
    const unavailable = new Error('reader closed');
    await assert.rejects(
      run(
        [zipFile, '-p', '開発 Alpha', '-o', '-'],
        {},
        {
          loadSqlite: async () => ({ DatabaseSync: tracked }),
          writeLine: async () => {
            assert.equal(path.basename(extracted), 'export.sqlite');
            assert.equal(fs.existsSync(extracted), false);
            throw unavailable;
          },
        }
      ),
      unavailable
    );
  });

  it('reports missing SQLite input before resolving the output path', async () => {
    const out = path.join(scratch, 'missing-dir', 'out.json');
    await usage([path.join(scratch, 'missing.sqlite'), '-o', out], /ファイルが見つかりません.*missing\.sqlite/);
    assert.ok(!fs.existsSync(path.dirname(out)));
  });

  it('asks which projects to take from an export with several, and names a project it lacks', async () => {
    await usage([zipFile, '--dry-run'], /プロジェクトが 3 個あります/);
    await usage([zipFile, '-p', 'ありません', '--dry-run'], /-p のプロジェクトがありません: ありません/);
    await usage([csvFile, '-p', 'サンプル', '--dry-run'], /CSV は 1 プロジェクト/);
  });

  it('stops before writing when one name given with -p belongs to several projects', async () => {
    const twins = path.join(scratch, 'twins.zip');
    fs.writeFileSync(twins, buildJootoExportZip({ sql: ["UPDATE boards SET title = '開発 Alpha' WHERE id = 2"] }));
    const out = path.join(scratch, 'twins.json');
    await usage([twins, '-p', '開発 Alpha', '-o', out], /同じ名前のプロジェクトが複数あるため、-p では 1 つに決められません: 開発 Alpha/);
    assert.equal(fs.existsSync(out), false);
  });

  it('stops before writing when the output is an input, by a relative path, a link or inside an unpacked folder', async () => {
    const original = fs.readFileSync(csvFile);
    const relative = path.relative(process.cwd(), csvFile);
    await usage([csvFile, '-o', relative], /出力先が入力のファイルと同じです/);
    const link = path.join(scratch, 'link-to-input.csv');
    fs.symlinkSync(csvFile, link);
    await usage([csvFile, '-o', link], /出力先が入力のファイルと同じです/);
    assert.deepEqual(fs.readFileSync(csvFile), original);

    const folder = path.join(scratch, 'unpacked');
    unpack(folder);
    const database = fs.readFileSync(path.join(folder, 'export.sqlite'));
    await usage([folder, '-p', '開発 Alpha', '-o', path.join(folder, 'export.sqlite')], /出力先が入力のファイルと同じです/);
    assert.deepEqual(fs.readFileSync(path.join(folder, 'export.sqlite')), database);
    const beside = path.join(folder, 'out.json');
    for (let n = 0; n < 2; n++) assert.equal((await run([folder, '-p', '開発 Alpha', '-o', beside])).code, 0);
    assert.equal(readJson(beside).format, 'tasklog-export-v1');
    const readme = fs.readFileSync(path.join(folder, 'README.txt'));
    await usage([folder, '-p', '開発 Alpha', '-o', path.join(folder, 'README.txt')], /出力先が入力のファイルと同じです/);
    const attachment = fs
      .readdirSync(path.join(folder, 'attachment'), { recursive: true, withFileTypes: true })
      .find((entry) => entry.isFile())!;
    const attachmentPath = path.join(attachment.parentPath, attachment.name);
    await usage([folder, '-p', '開発 Alpha', '-o', attachmentPath], /出力先が入力のファイルと同じです/);
    assert.deepEqual(fs.readFileSync(path.join(folder, 'README.txt')), readme);
  });

  it('stops before writing over the WAL, shared memory or journal beside the export.sqlite it reads', async () => {
    const source = path.join(scratch, 'wal-source');
    const folder = path.join(scratch, 'wal-unpacked');
    unpack(source);
    unpack(folder);
    const { DatabaseSync } = await import('node:sqlite');
    const writer = new DatabaseSync(path.join(source, 'export.sqlite'));
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    writer.exec("UPDATE boards SET title = 'WAL だけの名前' WHERE title = '開発 Alpha'");
    for (const name of ['export.sqlite', 'export.sqlite-wal', 'export.sqlite-shm'])
      fs.copyFileSync(path.join(source, name), path.join(folder, name));
    writer.close();
    fs.writeFileSync(path.join(folder, 'export.sqlite-journal'), '');

    for (const suffix of ['-wal', '-shm', '-journal']) {
      const target = path.join(folder, `export.sqlite${suffix}`);
      const before = fs.readFileSync(target);
      await usage([folder, '-p', 'WAL だけの名前', '-o', target], /出力先が入力のファイルと同じです/);
      assert.deepEqual(fs.readFileSync(target), before);
    }
    const hardLink = path.join(scratch, 'wal-hard-link');
    fs.linkSync(path.join(folder, 'export.sqlite-wal'), hardLink);
    await usage([folder, '-p', 'WAL だけの名前', '-o', hardLink], /出力先が入力のファイルと同じです/);
    const out = path.join(scratch, 'wal-out.json');
    assert.equal((await run([folder, '-p', 'WAL だけの名前', '-o', out])).code, 0);
    assert.equal(readJson(out).project.name, 'WAL だけの名前');
  });

  it('stops before writing the WAL or journal of the export.sqlite it reads when they are not there yet, by any path to its folder', async () => {
    const folder = path.join(scratch, 'no-wal-unpacked');
    unpack(folder);
    const linked = path.join(scratch, 'no-wal-link');
    fs.symlinkSync(folder, linked);
    for (const out of [
      path.join(folder, 'export.sqlite-wal'),
      path.join(folder, 'export.sqlite-journal'),
      path.join(linked, 'export.sqlite-wal'),
    ]) {
      await usage([folder, '-p', '開発 Alpha', '-o', out], /出力先が入力のファイルと同じです/);
      assert.equal(fs.existsSync(out), false);
    }
    const beside = path.join(folder, 'export.sqlite-wal.backup');
    assert.equal((await run([folder, '-p', '開発 Alpha', '-o', beside])).code, 0);
    assert.equal(readJson(beside).format, 'tasklog-export-v1');
  });

  it('stops before writing the WAL, shared memory or journal not there yet when their name differs only in case', async () => {
    const folder = path.join(scratch, 'no-wal-cased');
    unpack(folder);
    for (const name of ['EXPORT.SQLITE-WAL', 'export.SQLITE-SHM', 'Export.sqlite-Journal']) {
      const out = path.join(folder, name);
      await usage([folder, '-p', '開発 Alpha', '-o', out], /出力先が入力のファイルと同じです/);
      assert.equal(fs.existsSync(out), false);
    }
  });

  it('stops before writing over the user map it reads', async () => {
    const map = path.join(scratch, 'map-and-out.json');
    const text = JSON.stringify({ 'name:山田 太郎': null });
    fs.writeFileSync(map, text);
    await usage([csvFile, '--user-map', map, '-o', map], /出力先が入力のファイルと同じです/);
    assert.equal(fs.readFileSync(map, 'utf8'), text);
  });

  it('is reached through tasklog import, which lists it', async () => {
    const out: string[] = [];
    const io = { out: (text: string) => void out.push(text) } as unknown as Io;
    assert.equal(await importCommand(['--help'], io), 0);
    assert.match(out.join('\n'), /jooto {4}Jooto のエクスポート/);
  });
});

describe('tasklog import jooto: without a connection', () => {
  it('saves one project as a tasklog-export-v1 file only its owner reads, with no server set up', async () => {
    const out = path.join(scratch, 'one.json');
    const result = await run([csvFile, '--target-key', 'SITE', '--target-name', 'サイト', '-o', out]);
    assert.equal(result.code, 0);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    const bundle = readJson(out);
    assert.equal(bundle.format, 'tasklog-export-v1');
    assert.deepEqual([bundle.project.project_key, bundle.project.name], ['SITE', 'サイト']);
    assert.equal(bundle.issues.length, 3);
    assert.deepEqual(
      bundle.wikis.map((wiki: { name: string }) => wiki.name),
      ['Home']
    );
    assert.match(bundle.wikis[0].content, /^# サイト\n\nJooto（旧エクスポート CSV） から移行したプロジェクトです。/);
    assert.match(bundle.wikis[0].content, /- 取り込んだ日: 2026-12-09\n/);
    assert.doesNotMatch(JSON.stringify(bundle), /source_key|user_links/);
    assert.match(result.out, /保存しました: .*one\.json（1 プロジェクト \/ 課題 3 件 \/ コメント 2 件）/);
  });

  it('saves several projects as one tasklog-space-export-v1 file, archived ones only when asked', async () => {
    const out = path.join(scratch, 'all.json');
    assert.equal((await run([zipFile, '--all-projects', '-o', out])).code, 0);
    const space = readJson(out);
    assert.equal(space.format, 'tasklog-space-export-v1');
    assert.deepEqual(
      space.projects.map((bundle: { project: { name: string } }) => bundle.project.name),
      ['開発 Alpha', '営業チーム']
    );
    assert.equal((await run([zipFile, '--all-projects', '--include-archived', '-o', out])).code, 0);
    assert.equal(readJson(out).projects.length, 3);
  });

  it('notes in the Home page and the file that -o carries no attachment', async () => {
    const out = path.join(scratch, 'alpha.json');
    await run([zipFile, '-p', '開発 Alpha', '-o', out]);
    const home = readJson(out).wikis[0].content;
    assert.match(home, /- 添付ファイル: 0 件/);
    assert.match(home, /-o で書き出した JSON に入らない添付（移すには直接取り込む） 3 個: /);
  });

  it('writes the JSON to standard output with -o -', async () => {
    const result = await run([csvFile, '-o', '-']);
    assert.equal(JSON.parse(result.out).format, 'tasklog-export-v1');
  });

  it('gives two projects of one run the same key no more: the later one takes _2', async () => {
    const out = path.join(scratch, 'keys.json');
    await run([zipFile, '--all-projects', '--project-key', '開発 Alpha=SITE', '--project-key', '営業チーム=SITE', '-o', out]);
    assert.deepEqual(
      readJson(out).projects.map((bundle: { project: { project_key: string } }) => bundle.project.project_key),
      ['SITE', 'SITE_2']
    );
  });

  it('dry-runs with counts, the attachments that would go, and the shape of tasklog import backlog --json', async () => {
    const result = await run([zipFile, '-p', '開発 Alpha', '--dry-run', '--json']);
    const report = JSON.parse(result.out);
    assert.deepEqual(Object.keys(report), ['ok', 'partial', 'mode', 'out', 'source', 'exported', 'imported', 'warnings', 'notes']);
    assert.deepEqual([report.ok, report.partial, report.mode, report.out, report.imported], [true, false, 'dry-run', null, null]);
    const [alpha] = report.exported;
    assert.deepEqual([alpha.name, alpha.project_key, alpha.issues, alpha.attachments.send], ['開発 Alpha', 'ALPHA', 12, 3]);
    assert.ok(alpha.bytes > 0 && alpha.rows > 0);
  });

  it('dry-runs a file whose name the ZIP keeps decomposed as one that will be sent', async () => {
    const decomposed = path.join(scratch, 'decomposed.zip');
    fs.writeFileSync(decomposed, buildJootoExportZip({ fileNames: { 303: FIXTURE_FILES[303].name.normalize('NFD') } }));
    const report = JSON.parse((await run([decomposed, '-p', '開発 Alpha', '--dry-run', '--json'])).out);
    assert.deepEqual([report.ok, report.partial, report.exported[0].attachments], [true, false, { send: 3, skipped: [] }]);
  });

  it('accepts export.sqlite alone, finds its adjacent attachments and leaves unrelated files out', async () => {
    const folder = path.join(scratch, 'standalone');
    unpack(folder);
    fs.writeFileSync(path.join(folder, 'unrelated.txt'), 'not part of the export');
    const database = path.join(folder, 'export.sqlite');
    const preview = await run([database, '-p', '開発 Alpha', '--dry-run', '--json']);
    const board = JSON.parse(preview.out).exported[0];
    assert.deepEqual([board.issues, board.comments, board.attachments.send], [12, 5, 3]);
    const inspected = JSON.parse((await run([database, '--inspect', '--json'])).out);
    assert.deepEqual(inspected.top_level, ['attachment/', 'export.sqlite']);
    assert.equal(inspected.readme, null);
    const lists = await run([database, '--list-projects', '--json']);
    assert.equal(JSON.parse(lists.out).projects.length, 3);
    for (const dest of [
      database,
      database + '-wal',
      database + '-shm',
      database + '-journal',
      path.join(folder, 'attachment/301/screen.png'),
    ])
      await usage([database, '-p', '開発 Alpha', '-o', dest], /出力先が入力のファイルと同じです/);
    const alias = path.join(scratch, 'alias.sqlite');
    fs.symlinkSync(database, alias);
    for (const suffix of ['-wal', '-shm', '-journal'])
      await usage([alias, '-p', '開発 Alpha', '-o', database + suffix], /出力先が入力のファイルと同じです/);
    const standalone = path.join(folder, 'renamed.sqlite');
    fs.copyFileSync(database, standalone);
    const result = await run([standalone, '-p', '開発 Alpha', '-o', '-']);
    assert.equal(JSON.parse(result.out).issues.length, 12);
  });

  it('checks the Tasklog URL before connecting for dry runs or direct imports', async () => {
    const env = { TASKLOG_URL: 'http://example.com', TASKLOG_API_KEY: 'not-used' };
    for (const args of [[csvFile, '--dry-run'], [csvFile]]) await assert.rejects(run(args, env), /https:.*localhost/);
    assert.equal((await run([csvFile, '-o', '-'], env)).code, 0);
  });

  it('requires explicit API mode and keeps it separate from file inputs', async () => {
    await usage(['--api', '--list-projects'], /JOOTO_API_KEY/);
    await usage(['--api', csvFile, '--dry-run'], /同時に指定できません/);
    await usage(['--api', zipFile, '--list-projects'], /同時に指定できません/);
  });

  it('lists the projects of an input', async () => {
    const result = await run([zipFile, '--list-projects', '--json']);
    assert.deepEqual(JSON.parse(result.out), {
      projects: [
        { name: '開発 Alpha', archived: false },
        { name: '営業チーム', archived: false },
        { name: 'Old Archive', archived: true },
      ],
    });
  });

  it('inspects an export without its values', async () => {
    const result = await run([zipFile, '--inspect']);
    assert.equal(result.code, 0);
    assert.match(result.out, /合うプロファイル: /);
    assert.doesNotMatch(result.out, /admin@example\.com|開発 Alpha/);
    const lines = result.out.trimEnd().split('\n');
    assert.deepEqual(lines.slice(-2), [
      'データベースの値（タスクの内容・氏名・メールアドレスなど）は含めていません。',
      'ただし「入力」のファイル名、「最上位」のファイル名とフォルダ名、README の本文はそのまま表示しています。共有する前に、氏名やメールアドレスが含まれていないか確かめてください。',
    ]);
    const json = JSON.parse((await run([zipFile, '--inspect', '--json'])).out) as { verbatim: string[] };
    assert.deepEqual(json.verbatim, ['input', 'top_level', 'readme']);
  });

  it('writes single-project -o identically to JSON.stringify(bundle, null, 2) across many issues and matches dry-run bytes', async () => {
    const manyRows = [
      HEADER,
      ...Array.from(
        { length: 135 },
        (_, i) =>
          `未着手,${i + 1},課題 ${i + 1} 日本語,"説明\n改行",設計,山田 太郎,2026-03-01,2026-03-02,手順,項目 ${i + 1},山田 太郎: コメント ${i + 1}`
      ),
    ].join('\r\n');
    const manyCsv = path.join(scratch, '2026-12-08_120000_大量確認.csv');
    fs.writeFileSync(manyCsv, `\uFEFF${manyRows}\r\n`);

    const out = path.join(scratch, 'many.json');
    assert.equal((await run([manyCsv, '--target-key', 'MANY', '-o', out])).code, 0);
    const written = fs.readFileSync(out, 'utf8');
    const parsed = JSON.parse(written);
    assert.equal(written, `${JSON.stringify(parsed, null, 2)}\n`);

    const stdout = await run([manyCsv, '--target-key', 'MANY', '-o', '-']);
    assert.equal(stdout.code, 0);
    assert.equal(stdout.out, JSON.stringify(parsed, null, 2));

    const dry = await run([manyCsv, '--target-key', 'MANY', '--dry-run', '--json']);
    const report = JSON.parse(dry.out) as { exported: { bytes: number }[] };
    // A dry run measures what a direct import sends: the bundle with the import_request_id field.
    const sent = withImportId(parsed, '00000000-0000-4000-8000-000000000000');
    assert.equal(report.exported[0].bytes, Buffer.byteLength(JSON.stringify(sent), 'utf8'));
  });
});
