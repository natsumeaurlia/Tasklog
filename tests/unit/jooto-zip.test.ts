import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipError, openExport } from '../../cli/src/jooto/zip.ts';
import type { ExportArchive } from '../../cli/src/jooto/zip.ts';
import { buildZip } from '../helpers/zip-builder.ts';
import type { ZipFile } from '../helpers/zip-builder.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-jooto-zip-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

let count = 0;
async function zipOf(files: readonly ZipFile[], options: { zip64?: boolean } = {}): Promise<ExportArchive> {
  const file = path.join(scratch, `${++count}.zip`);
  fs.writeFileSync(file, buildZip(files, options));
  return openExport(file);
}

const TEXT = 'あいうえお 0123456789 abcdefghij '.repeat(40);
/** `添付.txt` in Shift_JIS, as an archiver on Japanese Windows writes it without the UTF-8 flag. */
const SHIFT_JIS_NAME = new Uint8Array([0x93, 0x59, 0x95, 0x74, 0x2e, 0x74, 0x78, 0x74]);

describe('openExport: ZIP', () => {
  it('keeps reading the opened ZIP if its path is replaced, including compressed entries and SQLite', async () => {
    const file = path.join(scratch, 'replaced.zip');
    fs.writeFileSync(
      file,
      buildZip([
        { name: 'export.sqlite', data: TEXT },
        { name: 'note.txt', data: TEXT, method: 8 },
      ])
    );
    const archive = await openExport(file);
    try {
      fs.renameSync(file, path.join(scratch, 'original.zip'));
      fs.writeFileSync(file, 'another export', { flag: 'wx' });
      assert.deepEqual(await archive.read('note.txt', 5, 21), Buffer.from(TEXT).subarray(5, 21));
      assert.equal(fs.readFileSync(await archive.sqlitePath(), 'utf8'), TEXT);
      assert.equal((await archive.read('note.txt')).toString(), TEXT);
    } finally {
      await archive.close();
    }
  });

  it('reads stored and deflated files, whole and by range', async () => {
    const archive = await zipOf([
      { name: 'stored.txt', data: TEXT, method: 0 },
      { name: 'deflated.txt', data: TEXT, method: 8 },
      { name: 'empty.txt', data: '' },
      { name: 'folder/' },
    ]);
    const bytes = Buffer.from(TEXT);
    for (const name of ['stored.txt', 'deflated.txt']) {
      assert.deepEqual(await archive.read(name), bytes, name);
      assert.deepEqual(await archive.read(name, 100, 250), bytes.subarray(100, 250), name);
      assert.deepEqual(await archive.read(name, bytes.length - 5), bytes.subarray(bytes.length - 5), name);
    }
    assert.equal((await archive.read('empty.txt')).length, 0);
    assert.deepEqual(
      archive.entries().find((entry) => entry.path === 'folder'),
      { path: 'folder', size: 0, isDirectory: true }
    );
    await archive.close();
  });

  it('reads UTF-8 names, Shift_JIS names and sizes written after the data', async () => {
    const archive = await zipOf([
      { name: 'attachment/7/日本語の名前.txt', data: 'utf8' },
      { name: SHIFT_JIS_NAME, data: 'sjis', utf8: false },
      { name: 'streamed.txt', data: TEXT, dataDescriptor: true },
    ]);
    assert.deepEqual(
      archive.entries().map((entry) => entry.path),
      ['attachment/7/日本語の名前.txt', '添付.txt', 'streamed.txt']
    );
    assert.equal((await archive.read('添付.txt')).toString(), 'sjis');
    assert.equal((await archive.read('streamed.txt')).toString(), TEXT);
    await archive.close();
  });

  it('reads ZIP64 records', async () => {
    const archive = await zipOf(
      [
        { name: 'export.sqlite', data: 'db' },
        { name: 'attachments/1/a.bin', data: TEXT, method: 0 },
      ],
      { zip64: true }
    );
    assert.deepEqual(
      archive.entries().map((entry) => [entry.path, entry.size]),
      [
        ['export.sqlite', 2],
        ['attachments/1/a.bin', Buffer.byteLength(TEXT)],
      ]
    );
    assert.deepEqual(await archive.read('attachments/1/a.bin', 3, 9), Buffer.from(TEXT).subarray(3, 9));
    await archive.close();
  });

  it('refuses encrypted files, other compression methods and files it does not have', async () => {
    const archive = await zipOf([
      { name: 'secret.txt', data: 'x', encrypted: true },
      { name: 'bzip2.txt', data: 'x', method: 12 },
    ]);
    await assert.rejects(archive.read('secret.txt'), (err: Error) => err instanceof ZipError && /暗号化/.test(err.message));
    await assert.rejects(archive.read('bzip2.txt'), /対応していない圧縮方式（12）/);
    await assert.rejects(archive.read('missing.txt'), /ZIP に見つかりません/);
    await archive.close();
  });

  it('copies export.sqlite out under a fixed name and removes it on close', async () => {
    const archive = await zipOf([
      { name: 'README.txt', data: 'お読みください' },
      { name: 'nested/export.sqlite', data: 'nested' },
      { name: 'export.sqlite', data: 'top' },
    ]);
    const file = await archive.sqlitePath();
    assert.equal(path.basename(file), 'export.sqlite');
    assert.equal(fs.readFileSync(file, 'utf8'), 'top');
    assert.equal(await archive.sqlitePath(), file);
    assert.equal(await archive.readme(), 'お読みください');
    await archive.close();
    assert.equal(fs.existsSync(file), false);
  });

  it('says what is wrong with a file that is not an export ZIP', async () => {
    const notZip = path.join(scratch, 'not.zip');
    fs.writeFileSync(notZip, 'リスト,タスク番号\n');
    await assert.rejects(openExport(notZip), /ZIP ファイルとして読めません/);
    const archive = await zipOf([{ name: 'other.txt', data: 'x' }]);
    await assert.rejects(archive.sqlitePath(), /export\.sqlite がありません/);
    assert.equal(await archive.readme(), null);
    await archive.close();
  });

  it('rejects a corrupt stored entry when its local header or compressed size does not match', async () => {
    const raw = Buffer.from(buildZip([{ name: 'stored.txt', data: TEXT, method: 0 }]));
    const centralAt = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));

    // Local header signature corrupted.
    const badHeader = Buffer.from(raw);
    badHeader.writeUInt32LE(0, 0);
    const badHeaderFile = path.join(scratch, 'bad-header.zip');
    fs.writeFileSync(badHeaderFile, badHeader);
    const badHeaderArchive = await openExport(badHeaderFile);
    await assert.rejects(
      badHeaderArchive.read('stored.txt'),
      (err: Error) => err instanceof ZipError && /見出しが壊れています/.test(err.message)
    );
    await badHeaderArchive.close();

    // Central directory claims a smaller compressedSize than uncompressed size.
    const shortCompressed = Buffer.from(raw);
    shortCompressed.writeUInt32LE(10, centralAt + 20);
    const shortFile = path.join(scratch, 'short-stored.zip');
    fs.writeFileSync(shortFile, shortCompressed);
    const shortArchive = await openExport(shortFile);
    await assert.rejects(
      shortArchive.read('stored.txt'),
      (err: Error) => err instanceof ZipError && /大きさが合いません/.test(err.message)
    );
    await assert.rejects(
      shortArchive.read('stored.txt', 5, 20),
      (err: Error) => err instanceof ZipError && /大きさが合いません/.test(err.message)
    );
    await assert.rejects(
      shortArchive.read('stored.txt', 20, 30),
      (err: Error) => err instanceof ZipError && /大きさが合いません/.test(err.message)
    );
    // A range strictly within the available bytes still reads those bytes.
    assert.deepEqual(await shortArchive.read('stored.txt', 2, 8), Buffer.from(TEXT).subarray(2, 8));
    await shortArchive.close();
  });
});

describe('openExport: unpacked folder', () => {
  it('lists and reads the files the same way, and refuses paths outside it', async () => {
    const root = path.join(scratch, 'unpacked');
    fs.mkdirSync(path.join(root, 'attachment', '3'), { recursive: true });
    fs.writeFileSync(path.join(root, 'export.sqlite'), 'db');
    fs.writeFileSync(path.join(root, 'attachment', '3', '図.png'), TEXT);
    fs.writeFileSync(path.join(scratch, 'outside.txt'), 'secret');
    const archive = await openExport(root);
    assert.deepEqual(
      archive
        .entries()
        .filter((entry) => !entry.isDirectory)
        .map((entry) => entry.path)
        .sort(),
      ['attachment/3/図.png', 'export.sqlite']
    );
    assert.deepEqual(await archive.read('attachment/3/図.png', 10, 20), Buffer.from(TEXT).subarray(10, 20));
    assert.equal(await archive.sqlitePath(), path.join(root, 'export.sqlite'));
    await assert.rejects(archive.read('../outside.txt'), /フォルダの外/);
    await archive.close();
  });
});
