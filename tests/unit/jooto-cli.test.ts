import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importCommand } from '../../cli/src/import.ts';
import { importJooto } from '../../cli/src/import-jooto.ts';
import type { Io } from '../../cli/src/io.ts';
import { sqliteLoader } from '../../cli/src/jooto/sqlite-source.ts';
import { UsageError } from '../../spec/client.ts';
import { buildJootoExportZip } from '../helpers/jooto-export-fixture.ts';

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
async function run(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: { TASKLOG_CONFIG: path.join(scratch, 'none.json') },
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    interactive: false,
    readInput: () => Promise.resolve(''),
    inputLines: async function* () {},
    ask: () => Promise.resolve(''),
    connect: () => {
      throw new Error('This test has no server');
    },
    fetch: () => Promise.reject(new Error('This test has no server')),
  };
  const code = await importJooto(argv, io, { loadSqlite: sqliteLoader(), now: () => Date.parse('2026-12-09T00:00:00Z') });
  return { code, out: out.join('\n'), err: err.join('\n') };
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
    await usage([zipFile, '--list-projects', '-p', '開発 Alpha'], /--list-projects には/);
    await usage([zipFile, '--inspect', '--dry-run'], /--inspect には --json 以外/);
    await usage([csvFile, '--bogus'], /不明なオプション/);
  });

  it('asks which projects to take from an export with several, and names a project it lacks', async () => {
    await usage([zipFile, '--dry-run'], /プロジェクトが 3 個あります/);
    await usage([zipFile, '-p', 'ありません', '--dry-run'], /-p のプロジェクトがありません: ありません/);
    await usage([csvFile, '-p', 'サンプル', '--dry-run'], /組織情報のエクスポート ZIP にだけ/);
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
    assert.equal(report.exported[0].bytes, Buffer.byteLength(JSON.stringify(parsed), 'utf8'));
  });
});
