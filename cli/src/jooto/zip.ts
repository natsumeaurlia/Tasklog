import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';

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
  /** The text of `README.txt`, or null when the export has none. */
  readme(): Promise<string | null>;
  entries(): ExportEntry[];
  /** The bytes of a file from `start` up to `end` (not included); the whole file by default. */
  read(locator: string, start?: number, end?: number): Promise<Buffer>;
  /** The file in pieces of `size` bytes (the last may be shorter), read once from the start. */
  pieces(locator: string, size: number): AsyncIterable<Buffer>;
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

interface ZipEntry extends ExportEntry {
  method: number;
  flags: number;
  compressedSize: number;
  localOffset: number;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const utf8Loose = new TextDecoder('utf-8');
const shiftJis = new TextDecoder('shift_jis');

/** A name as UTF-8, or as Shift_JIS when the bytes are not valid UTF-8 (archives made on Japanese Windows). */
function decodeName(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    return shiftJis.decode(bytes);
  }
}

/** A path inside the export in one form: `/` between folders, without `./` or a leading `/`. */
export const normalizePath = (name: string): string =>
  name
    .replaceAll('\\', '/')
    .replace(/^(\.\/|\/)+/, '')
    .replace(/\/+$/, '');

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new ZipError('ZIP ファイルが途中で終わっています');
  return buffer;
}

/** Finds the end of central directory record and, when the archive has one, its ZIP64 counterpart. */
async function centralDirectory(handle: FileHandle, fileSize: number): Promise<{ offset: number; size: number; count: number }> {
  const tailLength = Math.min(fileSize, 22 + MAX16);
  const tail = await readAt(handle, fileSize - tailLength, tailLength);
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD) {
      at = i;
      break;
    }
  }
  if (at === -1) throw new ZipError('ZIP ファイルとして読めません（終端の記録がありません）');
  let count = tail.readUInt16LE(at + 10);
  let size = tail.readUInt32LE(at + 12);
  let offset = tail.readUInt32LE(at + 16);

  const locatorAt = at - 20;
  if (locatorAt >= 0 && tail.readUInt32LE(locatorAt) === ZIP64_LOCATOR) {
    const recordOffset = Number(tail.readBigUInt64LE(locatorAt + 8));
    const record = await readAt(handle, recordOffset, 56);
    if (record.readUInt32LE(0) !== ZIP64_EOCD) throw new ZipError('ZIP64 の終端の記録が壊れています');
    count = Number(record.readBigUInt64LE(32));
    size = Number(record.readBigUInt64LE(40));
    offset = Number(record.readBigUInt64LE(48));
  } else if (count === MAX16 || size === MAX32 || offset === MAX32) {
    throw new ZipError('ZIP64 の記録が見つかりません');
  }
  return { offset, size, count };
}

function parseCentral(directory: Buffer, count: number): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let n = 0; n < count; n++) {
    if (directory.readUInt32LE(at) !== CENTRAL) throw new ZipError('ZIP の中央ディレクトリが壊れています');
    const flags = directory.readUInt16LE(at + 8);
    const method = directory.readUInt16LE(at + 10);
    let compressedSize = directory.readUInt32LE(at + 20);
    let size = directory.readUInt32LE(at + 24);
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    let localOffset = directory.readUInt32LE(at + 42);
    const nameBytes = directory.subarray(at + 46, at + 46 + nameLength);
    const extra = directory.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength);

    // ZIP64 keeps the values that do not fit in 32 bits in an extra field, in this order.
    for (let e = 0; e + 4 <= extra.length;) {
      const id = extra.readUInt16LE(e);
      const length = extra.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let field = e + 4;
        const next = (): number => {
          const value = Number(extra.readBigUInt64LE(field));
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
  return Buffer.concat(chunks, total);
}

/** A stream cut into pieces of `size` bytes. */
async function* piecesOf(stream: Readable, size: number): AsyncIterable<Buffer> {
  let pending: Buffer[] = [];
  let pendingLength = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let rest = chunk;
      while (pendingLength + rest.length >= size) {
        const take = size - pendingLength;
        yield Buffer.concat([...pending, rest.subarray(0, take)], size);
        rest = rest.subarray(take);
        pending = [];
        pendingLength = 0;
      }
      if (rest.length > 0) {
        pending.push(rest);
        pendingLength += rest.length;
      }
    }
    if (pendingLength > 0) yield Buffer.concat(pending, pendingLength);
  } finally {
    stream.destroy();
  }
}

/** The shallowest entry whose file name is one of `names`, the earlier name first. */
export function findByName(entries: readonly ExportEntry[], names: readonly string[]): ExportEntry | undefined {
  const depth = (entry: ExportEntry) => entry.path.split('/').length;
  return entries
    .filter((entry) => !entry.isDirectory && names.includes(path.posix.basename(entry.path)))
    .sort((a, b) => depth(a) - depth(b) || names.indexOf(path.posix.basename(a.path)) - names.indexOf(path.posix.basename(b.path)))[0];
}

const README_NAMES = ['README.txt', 'README.ja.txt', 'README.en.txt'];

/** The folders an export keeps its attachment files in: next to its `export.sqlite`. */
export function attachmentFolders(entries: readonly ExportEntry[]): string[] {
  const root = path.posix.dirname(findByName(entries, ['export.sqlite'])?.path ?? 'export.sqlite');
  const prefix = root === '.' ? '' : `${root}/`;
  return [`${prefix}attachment/`, `${prefix}attachments/`];
}

/**
 * The paths of the files of an unpacked export that an import reads: its `export.sqlite` with the WAL, shared memory
 * and journal SQLite reads beside it, its README and its attachment files.
 */
export async function folderFilesRead(root: string): Promise<string[]> {
  const entries = await walk(root);
  const folders = attachmentFolders(entries);
  const sqlite = findByName(entries, ['export.sqlite']);
  const besideSqlite = sqlite ? ['-wal', '-shm', '-journal'].map((suffix) => path.join(root, `${sqlite.path}${suffix}`)) : [];
  return [
    sqlite,
    findByName(entries, README_NAMES),
    ...entries.filter((entry) => !entry.isDirectory && folders.some((folder) => entry.path.startsWith(folder))),
  ]
    .flatMap((entry) => (entry ? [path.join(root, entry.path)] : []))
    .concat(besideSqlite);
}

class ZipArchive implements ExportArchive {
  private readonly file: string;
  private readonly handle: FileHandle;
  private readonly list: ZipEntry[];
  private readonly byPath: Map<string, ZipEntry>;
  private tempDir: string | null = null;
  private extracted: Promise<string> | null = null;

  constructor(file: string, handle: FileHandle, list: ZipEntry[]) {
    this.file = file;
    this.handle = handle;
    this.list = list;
    this.byPath = new Map(list.map((entry) => [entry.path, entry]));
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
    const raw = createReadStream(this.file, { start: dataStart, end: dataStart + entry.compressedSize - 1 });
    if (entry.method === 0) return raw;
    const inflate = createInflateRaw();
    raw.on('error', (err) => inflate.destroy(err));
    inflate.on('close', () => raw.destroy());
    return raw.pipe(inflate);
  }

  async read(locator: string, start = 0, end?: number): Promise<Buffer> {
    const entry = this.entry(locator);
    const stop = Math.min(end ?? entry.size, entry.size);
    if (stop <= start) return Buffer.alloc(0);
    if (entry.method === 0 && start >= 0) {
      const dataStart = await this.dataStart(entry);
      if (stop > entry.compressedSize) throw new ZipError(`ZIP のファイルが壊れています（大きさが合いません）: ${entry.path}`);
      const want = stop - start;
      const buf = Buffer.allocUnsafe(want);
      let offset = 0;
      while (offset < want) {
        const { bytesRead } = await this.handle.read(buf, offset, want - offset, dataStart + start + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== want) throw new ZipError(`ZIP のファイルが壊れています（大きさが合いません）: ${entry.path}`);
      return buf;
    }
    const bytes = await slice(await this.stream(entry), start, stop);
    if (bytes.length !== stop - start) throw new ZipError(`ZIP のファイルが壊れています（大きさが合いません）: ${entry.path}`);
    return bytes;
  }

  async *pieces(locator: string, size: number): AsyncIterable<Buffer> {
    const entry = this.entry(locator);
    let total = 0;
    for await (const piece of piecesOf(await this.stream(entry), size)) {
      total += piece.length;
      yield piece;
    }
    if (total !== entry.size) throw new ZipError(`ZIP のファイルが壊れています（大きさが合いません）: ${entry.path}`);
  }

  sqlitePath(): Promise<string> {
    this.extracted ??= (async () => {
      const entry = findByName(this.list, ['export.sqlite']);
      if (!entry) throw new ZipError('ZIP に export.sqlite がありません。Jooto の「組織情報のエクスポート」の ZIP か確かめてください');
      this.tempDir = await mkdtemp(path.join(tmpdir(), 'tasklog-jooto-'));
      // The file gets a fixed name: a path from inside the ZIP never decides where anything is written.
      const target = path.join(this.tempDir, 'export.sqlite');
      await pipeline(await this.stream(this.entry(entry.path)), createWriteStream(target, { mode: 0o600 }));
      return target;
    })();
    return this.extracted;
  }

  async readme(): Promise<string | null> {
    const entry = findByName(this.list, README_NAMES);
    return entry ? (await this.read(entry.path)).toString('utf8') : null;
  }

  async close(): Promise<void> {
    await this.handle.close();
    if (this.tempDir) await rm(this.tempDir, { recursive: true, force: true });
  }
}

class FolderArchive implements ExportArchive {
  private readonly root: string;
  private readonly list: ExportEntry[];

  constructor(root: string, list: ExportEntry[]) {
    this.root = root;
    this.list = list;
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
    const target = this.resolve(locator);
    const size = (await stat(target)).size;
    const stop = Math.min(end ?? size, size);
    if (stop <= start) return Buffer.alloc(0);
    return slice(createReadStream(target, { start, end: stop - 1 }), 0, stop - start);
  }

  pieces(locator: string, size: number): AsyncIterable<Buffer> {
    return piecesOf(createReadStream(this.resolve(locator)), size);
  }

  sqlitePath(): Promise<string> {
    const entry = findByName(this.list, ['export.sqlite']);
    if (!entry)
      return Promise.reject(
        new ZipError('フォルダに export.sqlite がありません。組織情報のエクスポートを展開したフォルダか確かめてください')
      );
    return Promise.resolve(this.resolve(entry.path));
  }

  async readme(): Promise<string | null> {
    const entry = findByName(this.list, README_NAMES);
    return entry ? readFile(this.resolve(entry.path), 'utf8') : null;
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

/** Opens the organisation export: a `.zip`, or the folder it was unpacked to. */
export async function openExport(input: string): Promise<ExportArchive> {
  const info = await stat(input);
  if (info.isDirectory()) return new FolderArchive(input, await walk(input));
  const handle = await open(input, 'r');
  try {
    const { offset, size, count } = await centralDirectory(handle, info.size);
    return new ZipArchive(input, handle, parseCentral(await readAt(handle, offset, size), count));
  } catch (err) {
    await handle.close();
    throw err;
  }
}
