import { createWriteStream } from 'node:fs';
import { mkdtemp, open, readdir, realpath, rm, stat, statfs } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { NodeBuffer } from '../node-buffer.ts';
import { dig } from '../../../spec/values.ts';

/** A file or folder in the export. */
export interface ExportEntry {
  /** Its path inside the export, with `/` between folders and no leading `/`. */
  path: string;
  size: number;
  isDirectory: boolean;
}

/** The organisation export, as a ZIP or as the folder it unpacks to. */
export interface ExportArchive {
  /** A path to `export.sqlite` on disk. From a ZIP it is copied to a temporary folder that `close` removes. */
  sqlitePath(): Promise<string>;
  /** A bounded preview of `README.txt`, or null when the export has none. */
  readme(): Promise<string | null>;
  entries(): ExportEntry[];
  /** The bytes of a file from `start` up to `end` (not included); the whole file by default. */
  read(locator: string, start?: number, end?: number): Promise<Buffer>;
  close(): Promise<void>;
}

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
const MAX_TEMP_DB_BYTES = 4 * 1024 ** 3;
const MAX_DIRECTORY_BYTES = 64 * 1024 ** 2;
const MAX_DIRECTORY_ENTRIES = 250_000;

interface ZipEntry extends ExportEntry {
  crc: number;
  method: number;
  flags: number;
  compressedSize: number;
  localOffset: number;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const utf8Loose = new TextDecoder('utf-8');

/** A name as UTF-8, or as Shift_JIS when the bytes are not valid UTF-8 (archives made on Japanese Windows). */
function decodeName(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    return new TextDecoder('shift_jis').decode(bytes);
  }
}

/** A path inside the export in one form: `/` between folders, without `./` or a leading `/`. */
export const normalizePath = (name: string): string =>
  name
    .replaceAll('\\', '/')
    .replace(/^(\.\/|\/)+/, '')
    .replace(/\/+$/, '');

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = NodeBuffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw new ZipError('ファイルが途中で終わっています');
    offset += bytesRead;
  }
  return buffer;
}

/** Positional reads share the archive handle without closing it when a partial read stops early. */
async function* readRange(handle: FileHandle, start: number, length: number): AsyncGenerator<Buffer> {
  const chunkSize = 64 * 1024;
  for (let offset = 0; offset < length; offset += chunkSize) {
    yield await readAt(handle, start + offset, Math.min(chunkSize, length - offset));
  }
}

/** Finds the end of central directory record and, when the archive has one, its ZIP64 counterpart. */
async function centralDirectory(handle: FileHandle, fileSize: number): Promise<{ offset: number; size: number; count: number }> {
  const tailLength = Math.min(fileSize, 20 + 22 + MAX16);
  const tail = await readAt(handle, fileSize - tailLength, tailLength);
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
      at = i;
      break;
    }
  }
  if (at === -1) throw new ZipError('ZIP ファイルとして読めません（終端の記録がありません）');
  let count = tail.readUInt16LE(at + 10);
  let size = tail.readUInt32LE(at + 12);
  let offset = tail.readUInt32LE(at + 16);

  let end = fileSize - tailLength + at;
  const locatorAt = at - 20;
  if (locatorAt >= 0 && tail.readUInt32LE(locatorAt) === ZIP64_LOCATOR) {
    const recordOffset = Number(tail.readBigUInt64LE(locatorAt + 8));
    if (!Number.isSafeInteger(recordOffset) || recordOffset + 56 > end - 20) throw new ZipError('ZIP64 の終端の記録が壊れています');
    end = recordOffset;
    const record = await readAt(handle, recordOffset, 56);
    if (record.readUInt32LE(0) !== ZIP64_EOCD) throw new ZipError('ZIP64 の終端の記録が壊れています');
    count = Number(record.readBigUInt64LE(32));
    size = Number(record.readBigUInt64LE(40));
    offset = Number(record.readBigUInt64LE(48));
  } else if (count === MAX16 || size === MAX32 || offset === MAX32) {
    throw new ZipError('ZIP64 の記録が見つかりません');
  }
  if (![offset, size, count].every(Number.isSafeInteger) || offset + size > end || count > Math.floor(size / 46))
    throw new ZipError('ZIP の中央ディレクトリの範囲が壊れています');
  if (size > MAX_DIRECTORY_BYTES || count > MAX_DIRECTORY_ENTRIES)
    throw new ZipError('ZIP の中央ディレクトリが 64 MiB または 25 万件を超えています。ZIP を展開してフォルダを指定してください');
  return { offset, size, count };
}

function parseCentral(directory: Buffer, count: number): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > directory.length || directory.readUInt32LE(at) !== CENTRAL) throw new ZipError('ZIP の中央ディレクトリが壊れています');
    const flags = directory.readUInt16LE(at + 8);
    const method = directory.readUInt16LE(at + 10);
    let compressedSize = directory.readUInt32LE(at + 20);
    let size = directory.readUInt32LE(at + 24);
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    let localOffset = directory.readUInt32LE(at + 42);
    if (at + 46 + nameLength + extraLength + commentLength > directory.length)
      throw new ZipError('ZIP の中央ディレクトリが途中で終わっています');
    const nameBytes = directory.subarray(at + 46, at + 46 + nameLength);
    const extra = directory.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength);

    // ZIP64 keeps the values that do not fit in 32 bits in an extra field, in this order.
    for (let e = 0; e + 4 <= extra.length;) {
      const id = extra.readUInt16LE(e);
      const length = extra.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let field = e + 4;
        const next = (): number => {
          if (field + 8 > e + 4 + length || field + 8 > extra.length) throw new ZipError('ZIP64 の拡張情報が壊れています');
          const value = Number(extra.readBigUInt64LE(field));
          if (!Number.isSafeInteger(value)) throw new ZipError('ZIP64 のサイズが大きすぎます');
          field += 8;
          return value;
        };
        if (size === MAX32) size = next();
        if (compressedSize === MAX32) compressedSize = next();
        if (localOffset === MAX32) localOffset = next();
      }
      e += 4 + length;
    }

    const name = (flags & 0x800) !== 0 ? utf8Loose.decode(nameBytes) : decodeName(nameBytes);
    entries.push({
      path: normalizePath(name),
      crc: directory.readUInt32LE(at + 16),
      size,
      isDirectory: name.endsWith('/'),
      method,
      flags,
      compressedSize,
      localOffset,
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** The bytes from `start` to `end` of a stream, which is stopped once they are read. */
async function slice(stream: Readable, start: number, end: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  let position = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const from = Math.max(start - position, 0);
      const to = Math.min(end - position, chunk.length);
      if (to > from) {
        chunks.push(chunk.subarray(from, to));
        total += to - from;
      }
      position += chunk.length;
      if (position >= end) break;
    }
  } finally {
    stream.destroy();
  }
  return NodeBuffer.concat(chunks, total);
}

/** The shallowest entry whose file name is one of `names`, the earlier name first. */
export function findByName(entries: readonly ExportEntry[], names: readonly string[]): ExportEntry | undefined {
  const depth = (entry: ExportEntry) => entry.path.split('/').length;
  return entries
    .filter((entry) => !entry.isDirectory && names.includes(path.posix.basename(entry.path)))
    .sort((a, b) => depth(a) - depth(b) || names.indexOf(path.posix.basename(a.path)) - names.indexOf(path.posix.basename(b.path)))[0];
}

const README_NAMES = ['README.txt', 'README.ja.txt', 'README.en.txt'];

const README_PREVIEW_BYTES = 64 * 1024;

async function readmePreview(archive: ExportArchive, entries: readonly ExportEntry[]): Promise<string | null> {
  const entry = findByName(entries, README_NAMES);
  if (!entry) return null;
  const bytes = await archive.read(entry.path, 0, README_PREVIEW_BYTES + 1);
  if (bytes.length <= README_PREVIEW_BYTES) return bytes.toString('utf8');
  // Leave any partial UTF-8 character at the boundary in the decoder.
  const prefix = new TextDecoder().decode(bytes.subarray(0, README_PREVIEW_BYTES), { stream: true });
  return `${prefix}\n…（README は先頭 64 KiB のみ表示しています）`;
}

/** The folders an export keeps its attachment files in: next to its `export.sqlite`. */
export function attachmentFolders(entries: readonly ExportEntry[]): string[] {
  const root = path.posix.dirname(findByName(entries, ['export.sqlite'])?.path ?? 'export.sqlite');
  const prefix = root === '.' ? '' : `${root}/`;
  return [`${prefix}attachment/`, `${prefix}attachments/`];
}

export const isSqlitePath = (file: string): boolean => /\.sqlite$/i.test(file);

/** The standalone database only owns the documented attachment folders next to it. */
async function sqliteEntries(file: string, size: number): Promise<ExportEntry[]> {
  const root = path.dirname(file);
  const entries: ExportEntry[] = [{ path: 'export.sqlite', size, isDirectory: false }];
  if (path.basename(file).toLowerCase() !== 'export.sqlite') return entries;
  for (const dirent of await readdir(root, { withFileTypes: true })) {
    if (dirent.isDirectory() && (dirent.name === 'attachment' || dirent.name === 'attachments')) {
      entries.push({ path: dirent.name, size: 0, isDirectory: true }, ...(await walk(root, dirent.name)));
    }
  }
  return entries;
}

/**
 * The paths of the files of an unpacked export that an import reads: its `export.sqlite` with the WAL, shared memory
 * and journal SQLite reads beside it, its README and its attachment files.
 */
export async function unpackedFilesRead(input: string, folder: boolean): Promise<string[]> {
  const root = folder ? input : path.dirname(input);
  const entries = folder ? await walk(root) : await sqliteEntries(input, 0);
  const folders = attachmentFolders(entries);
  const sqlite = findByName(entries, ['export.sqlite']);
  const dbPath = folder && sqlite ? path.join(root, sqlite.path) : input;
  const databases = [...new Set([dbPath, ...(sqlite ? [await realpath(dbPath)] : [])])];
  return [
    ...databases.flatMap((file) => ['', '-wal', '-shm', '-journal'].map((suffix) => file + suffix)),
    ...[
      findByName(entries, README_NAMES),
      ...entries.filter((entry) => !entry.isDirectory && folders.some((prefix) => entry.path.startsWith(prefix))),
    ].flatMap((entry) => (entry ? [path.join(root, entry.path)] : [])),
  ];
}

class ZipArchive implements ExportArchive {
  private readonly handle: FileHandle;
  private readonly list: ZipEntry[];
  private readonly byPath: Map<string, ZipEntry>;
  private tempDir: string | null = null;
  private extracted: Promise<string> | null = null;

  constructor(handle: FileHandle, list: ZipEntry[]) {
    this.handle = handle;
    this.list = list;
    this.byPath = new Map();
    for (const entry of list) {
      if (this.byPath.has(entry.path)) throw new ZipError(`ZIP に重複するパスがあります: ${entry.path}`);
      this.byPath.set(entry.path, entry);
    }
  }

  entries(): ExportEntry[] {
    return this.list.map(({ path: entryPath, size, isDirectory }) => ({ path: entryPath, size, isDirectory }));
  }

  private entry(locator: string): ZipEntry {
    const entry = this.byPath.get(normalizePath(locator));
    if (!entry || entry.isDirectory) throw new ZipError(`ZIP に見つかりません: ${locator}`);
    if ((entry.flags & 0x1) !== 0) throw new ZipError(`暗号化されたファイルは読めません: ${entry.path}`);
    if (entry.method !== 0 && entry.method !== 8)
      throw new ZipError(`対応していない圧縮方式（${entry.method}）のファイルです: ${entry.path}。無圧縮と deflate だけ読めます`);
    return entry;
  }

  /** Offset of an entry's payload bytes after checking its local header signature. */
  private async dataStart(entry: ZipEntry): Promise<number> {
    const local = await readAt(this.handle, entry.localOffset, 30);
    if (local.readUInt32LE(0) !== LOCAL) throw new ZipError(`ZIP のファイルの見出しが壊れています: ${entry.path}`);
    // The local header's own name and extra lengths can differ from the central directory's.
    return entry.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  }

  /** The content of an entry as a stream, inflated when it is compressed. */
  private async stream(entry: ZipEntry): Promise<Readable> {
    const dataStart = await this.dataStart(entry);
    if (entry.compressedSize === 0) return Readable.from([]);
    const raw = Readable.from(readRange(this.handle, dataStart, entry.compressedSize), { objectMode: false });
    if (entry.method === 0) return raw;
    const inflate = zlib.createInflateRaw();
    raw.on('error', (err) => inflate.destroy(err));
    inflate.on('close', () => raw.destroy());
    return raw.pipe(inflate);
  }

  /** Verify the actual expanded length while streaming, including for SQLite files written to disk. */
  private async *verified(entry: ZipEntry): AsyncGenerator<Buffer> {
    const stream = await this.stream(entry);
    let length = 0;
    let crc = 0;
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      length += chunk.length;
      if (length > entry.size) throw new ZipError(`ZIP の大きさが合いません: ${entry.path}`);
      crc = zlib.crc32(chunk, crc);
      yield chunk;
    }
    if (length !== entry.size) throw new ZipError(`ZIP の大きさが合いません: ${entry.path}`);
    if (crc !== entry.crc) throw new ZipError(`ZIP の CRC-32 が一致しません: ${entry.path}`);
  }

  async read(locator: string, start = 0, end?: number): Promise<Buffer> {
    const entry = this.entry(locator);
    const stop = Math.min(end ?? entry.size, entry.size);
    if (start === 0 && stop === entry.size) {
      const chunks: Buffer[] = [];
      for await (const chunk of this.verified(entry)) chunks.push(chunk);
      return NodeBuffer.concat(chunks, entry.size);
    }
    if (stop <= start) return NodeBuffer.alloc(0);
    if (entry.method === 0 && start >= 0) {
      const dataStart = await this.dataStart(entry);
      if (stop > entry.compressedSize) throw new ZipError(`ZIP のファイルが壊れています（大きさが合いません）: ${entry.path}`);
      return readAt(this.handle, dataStart + start, stop - start);
    }
    const bytes = await slice(await this.stream(entry), start, stop);
    if (bytes.length !== stop - start) throw new ZipError(`ZIP のファイルが壊れています（大きさが合いません）: ${entry.path}`);
    return bytes;
  }

  sqlitePath(): Promise<string> {
    this.extracted ??= (async () => {
      const entry = findByName(this.list, ['export.sqlite']);
      if (!entry) throw new ZipError('ZIP に export.sqlite がありません。Jooto の「組織情報のエクスポート」の ZIP か確かめてください');
      if (entry.size > MAX_TEMP_DB_BYTES)
        throw new ZipError('export.sqlite が 4 GiB を超えています。ZIP を展開してフォルダを指定してください');
      const { bavail, bsize } = await statfs(tmpdir());
      if (entry.size > bavail * bsize * 0.9)
        throw new ZipError('一時領域の空き容量が不足しています。別の場所に ZIP を展開してフォルダを指定してください');
      this.tempDir = await mkdtemp(path.join(tmpdir(), 'tasklog-jooto-'));
      // The file gets a fixed name: a path from inside the ZIP never decides where anything is written.
      const target = path.join(this.tempDir, 'export.sqlite');
      await pipeline(this.verified(this.entry(entry.path)), createWriteStream(target, { mode: 0o600 }));
      return target;
    })();
    return this.extracted;
  }

  readme(): Promise<string | null> {
    return readmePreview(this, this.list);
  }

  async close(): Promise<void> {
    await this.handle.close();
    if (this.tempDir) await rm(this.tempDir, { recursive: true, force: true });
  }
}

class FolderArchive implements ExportArchive {
  private readonly root: string;
  private readonly list: ExportEntry[];

  private readonly database?: string;

  constructor(root: string, list: ExportEntry[], database?: string) {
    this.root = root;
    this.list = list;
    this.database = database;
  }

  entries(): ExportEntry[] {
    return this.list;
  }

  /** A path inside the folder; one that would lead outside it is refused. */
  private resolve(locator: string): string {
    const relative = normalizePath(locator);
    const target = path.resolve(this.root, relative);
    if (!target.startsWith(`${path.resolve(this.root)}${path.sep}`)) throw new ZipError(`フォルダの外を指しています: ${locator}`);
    return target;
  }

  async read(locator: string, start = 0, end?: number): Promise<Buffer> {
    const handle = await open(this.resolve(locator), 'r');
    try {
      const { size } = await handle.stat();
      const stop = Math.min(end ?? size, size);
      return stop <= start ? NodeBuffer.alloc(0) : await readAt(handle, start, stop - start);
    } finally {
      await handle.close();
    }
  }

  sqlitePath(): Promise<string> {
    if (this.database) return Promise.resolve(this.database);
    const entry = findByName(this.list, ['export.sqlite']);
    if (!entry)
      return Promise.reject(
        new ZipError('フォルダに export.sqlite がありません。組織情報のエクスポートを展開したフォルダか確かめてください')
      );
    return Promise.resolve(this.resolve(entry.path));
  }

  readme(): Promise<string | null> {
    return readmePreview(this, this.list);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

async function walk(root: string, prefix = ''): Promise<ExportEntry[]> {
  const out: ExportEntry[] = [];
  for (const dirent of await readdir(path.join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) {
      out.push({ path: relative, size: 0, isDirectory: true }, ...(await walk(root, relative)));
    } else if (dirent.isFile()) {
      out.push({ path: relative, size: (await stat(path.join(root, relative))).size, isDirectory: false });
    }
  }
  return out;
}

/** Opens an organisation ZIP, its unpacked folder, or a standalone SQLite file. */
export async function openExport(input: string): Promise<ExportArchive> {
  const folder = async () => new FolderArchive(input, await walk(input));
  let handle: FileHandle;
  try {
    handle = await open(input, 'r');
  } catch (err) {
    if (dig(err, 'code') === 'EISDIR') return folder();
    throw err;
  }
  try {
    const info = await handle.stat();
    if (info.isFile() && isSqlitePath(input)) {
      if (info.size < 16 || (await readAt(handle, 0, 16)).toString() !== 'SQLite format 3\0')
        throw new ZipError('SQLite ファイルとして読めません');
      await handle.close();
      return new FolderArchive(path.dirname(input), await sqliteEntries(input, info.size), input);
    }
    if (!info.isDirectory()) {
      const { offset, size, count } = await centralDirectory(handle, info.size);
      return new ZipArchive(handle, parseCentral(await readAt(handle, offset, size), count));
    }
  } catch (err) {
    await handle.close();
    throw err;
  }
  await handle.close();
  return folder();
}
