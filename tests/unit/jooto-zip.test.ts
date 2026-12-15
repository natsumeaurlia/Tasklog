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
  it('bounds both the directory size and entry count before reading a ZIP64 directory', async () => {
    for (const [size, count] of [
      [64 * 1024 ** 2 + 1, 1],
      [250001 * 46, 250001],
    ]) {
      const file = path.join(scratch, `directory-${count}.zip`);
      const tail = Buffer.from(buildZip([], { zip64: true }));
      tail.writeBigUInt64LE(BigInt(count), 24);
      tail.writeBigUInt64LE(BigInt(count), 32);
      tail.writeBigUInt64LE(BigInt(size), 40);
      tail.writeBigUInt64LE(BigInt(size), 56 + 8);
      const fd = fs.openSync(file, 'w');
      try {
        fs.writeSync(fd, tail, 0, tail.length, size);
      } finally {
        fs.closeSync(fd);
      }
      await assert.rejects(openExport(file), /中央ディレクトリ.*展開/);
    }
  });

  it('reads a ZIP containing the end signature in its comment and rejects out-of-file directory bounds', async () => {
    const raw = Buffer.from(buildZip([{ name: 'note.txt', data: TEXT }]));
    const comment = Buffer.alloc(38, 65);
    comment.writeUInt32LE(0x06054b50, 2);
    raw.writeUInt16LE(comment.length, raw.length - 2);
    const file = path.join(scratch, 'comment.zip');
    fs.writeFileSync(file, Buffer.concat([raw, comment]));
    const archive = await openExport(file);
    try {
      assert.equal((await archive.read('note.txt')).toString(), TEXT);
    } finally {
      await archive.close();
    }
    raw.writeUInt16LE(0, raw.length - 2);
    raw.writeUInt32LE(raw.length + 1, raw.length - 10);
    fs.writeFileSync(file, raw);
    await assert.rejects(openExport(file), /中央ディレクトリ/);
  });

  it('rejects duplicate normalized paths and verifies CRC on full attachment reads', async () => {
    await assert.rejects(
      zipOf([
        { name: 'export.sqlite', data: 'first' },
        { name: './export.sqlite', data: 'second' },
      ]),
      /重複/
    );
    for (const method of [0, 8]) {
      const raw = Buffer.from(buildZip([{ name: 'file.txt', data: TEXT, method }]));
      const at = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      raw.writeUInt32LE(0, at + 16);
      const file = path.join(scratch, `wrong-crc-${method}.zip`);
      fs.writeFileSync(file, raw);
      const archive = await openExport(file);
      try {
        assert.equal((await archive.read('file.txt', 3, 7)).length, 4);
        await assert.rejects(archive.read('file.txt'), /CRC/);
      } finally {
        await archive.close();
      }
    }
  });

  it('refuses an oversized temporary database before opening an extraction stream', async () => {
    const name = 'export.sqlite';
    const raw = Buffer.from(buildZip([{ name, data: TEXT }], { zip64: true }));
    const at = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    raw.writeBigUInt64LE(4n * 1024n ** 3n + 1n, at + 46 + name.length + 4);
    const file = path.join(scratch, 'oversized-db.zip');
    fs.writeFileSync(file, raw);
    const archive = await openExport(file);
    try {
      await assert.rejects(archive.sqlitePath(), /4 GiB.*展開/);
    } finally {
      await archive.close();
    }
  });

  it('stops extracting SQLite if its expanded length or checksum differs from the directory', async () => {
    for (const field of [16, 24]) {
      const raw = Buffer.from(buildZip([{ name: 'export.sqlite', data: TEXT }]));
      const at = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      raw.writeUInt32LE(1, at + field);
      const file = path.join(scratch, `wrong-db-${field}.zip`);
      fs.writeFileSync(file, raw);
      const archive = await openExport(file);
      try {
        await assert.rejects(archive.sqlitePath(), field === 16 ? /CRC/ : /大きさ/);
      } finally {
        await archive.close();
      }
    }
  });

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

  it('limits the README preview for ZIPs and folders without splitting a UTF-8 character', async () => {
    const name = 'README.txt';
    const data = '見'.repeat(30000) + 'END';
    const dir = fs.mkdtempSync(path.join(scratch, 'preview-'));
    fs.writeFileSync(path.join(dir, name), data);
    for (const archive of [await zipOf([{ name, data }]), await zipOf([{ name, data, method: 0 }]), await openExport(dir)]) {
      try {
        const preview = await archive.readme();
        assert.ok(preview && Buffer.byteLength(preview) < 66_000);
        assert.ok(preview.startsWith('見') && !preview.includes('END') && !preview.includes('�'));
        assert.match(preview, /先頭 64 KiB/);
      } finally {
        await archive.close();
      }
    }
    const exact = 'z'.repeat(64 * 1024);
    const small = await zipOf([{ name, data: exact }]);
    try {
      assert.equal(await small.readme(), exact);
    } finally {
      await small.close();
    }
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
