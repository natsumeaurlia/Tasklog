import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AttachmentToSend } from '../../../importers/jooto/to-bundle.ts';
import { UsageError } from '../../../spec/client.ts';
import { configPath } from '../config.ts';
import type { Io } from '../io.ts';

/**
 * Where one project of an import got to. `sending`: the JSON was about to go, and whether it arrived is unknown.
 * `imported`: the project exists and some attachments may be left. `done`: nothing is left.
 */
export interface ProjectRecord {
  status: 'sending' | 'imported' | 'done';
  /** A UUID for one send, used with the project ID to verify the receipt on Home. */
  import_id: string;
  /** The initial API attachment IDs, targets and metadata as one digest. Other edits do not invalidate a retry. */
  api_files?: string;
  /** Uploads without a confirmed response. They may still be committing on the server. */
  uploading?: string[];
  project?: { id: number; project_key: string };
  /** The attachments sent, by their key in the export, with the id Tasklog gave them. */
  attachments: Record<string, { id: number }>;
}

/**
 * What one input sent to one server, kept next to the CLI settings so the same command can pick up where it stopped.
 * It holds no API key, email address, name or file content; a project is named by a hash of its key in Jooto.
 */
interface RecordFile {
  version: 1;
  server: string;
  source: { kind: string; fingerprint: string };
  imports: Record<string, ProjectRecord>;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export function attachmentPlan(files: readonly AttachmentToSend[]): string {
  const rows = files.map((f) => JSON.stringify([f.source_key, f.key_id, f.filename, f.size, f.content_type]));
  return sha256(rows.sort().join('\n'));
}

/** Whether a process is running. A process of another user answers EPERM, and is running. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A lock of a record file as its holder wrote it: the process id and a token of that one run. */
const LOCK_OWNER = /^(\d+) [0-9a-f]{24}\n$/;

interface Lock {
  file: string;
  owner: string;
}

/**
 * Takes the lock of a record file: a file next to it that names the run holding it. The file is written whole under
 * another name and linked into place, which fails when a lock is there, so a lock is never seen half written. A lock
 * that does not read as a holder is taken to be held; one whose process is no longer running was left by a run that
 * stopped, and is taken over.
 */
function takeLock(file: string): Lock {
  const lock = { file: `${file}.lock`, owner: `${process.pid} ${randomBytes(12).toString('hex')}\n` };
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${lock.file}.${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(temporary, lock.owner, { mode: 0o600, flag: 'wx' });
    acquire(lock.file, temporary, 0);
    return lock;
  } finally {
    rmSync(temporary, { force: true });
  }
}

function acquire(file: string, temporary: string, depth: number): void {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      linkSync(temporary, file);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    const pid = Number(LOCK_OWNER.exec(text)?.[1] ?? Number.NaN);
    if (!Number.isSafeInteger(pid) || running(pid))
      throw new UsageError(
        `同じ入力を同じ Tasklog へ取り込む別の実行が動いています（${Number.isSafeInteger(pid) ? `プロセス ${pid}` : 'ロックの持ち主を読めません'}）。終わってからもう一度実行してください。動いていない場合は ${file} を消してください`
      );
    // Serialize reclamation of this particular owner. If another process took over
    // between our first read and the claim, its new lock must remain in place.
    const claim = `${file}.reap-${sha256(text).slice(0, 24)}`;
    // A previous reclaimer can also have stopped. Reclaim that owner under its own claim.
    if (depth >= 3) throw new UsageError(`古いロックの回収が繰り返し中断されています。実行状況を確認してください: ${file}`);
    acquire(claim, temporary, depth + 1);
    try {
      if (readFileSync(file, 'utf8') === text) rmSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    } finally {
      rmSync(claim, { force: true });
    }
  }
  throw new UsageError(`取り込みの記録をロックできません: ${file}`);
}

/** The record of one input sent to one server. Every change is written to disk at once. */
export class ImportRecord {
  readonly file: string;
  private readonly data: RecordFile;
  private lock: Lock | null = null;

  private constructor(file: string, data: RecordFile) {
    this.file = file;
    this.data = data;
  }

  /**
   * The record for `fingerprint` sent to `server`, empty when there is none yet. With `lock`, it is read once no other
   * run holds it, and held until `release()`, so two runs of one input to one server do not both send.
   */
  static open(
    env: Io['env'],
    server: string,
    source: { kind: string; fingerprint: string },
    options: { lock?: boolean } = {}
  ): ImportRecord {
    const id = sha256(`${server}\n${source.fingerprint}`).slice(0, 16);
    const file = path.join(path.dirname(configPath(env)), 'imports', `jooto-${id}.json`);
    const lock = options.lock ? takeLock(file) : null;
    try {
      const record = ImportRecord.read(file, server, source);
      record.lock = lock;
      return record;
    } catch (err) {
      if (lock) rmSync(lock.file, { force: true });
      throw err;
    }
  }

  private static read(file: string, server: string, source: { kind: string; fingerprint: string }): ImportRecord {
    let text: string | null = null;
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (text === null) return new ImportRecord(file, { version: 1, server, source, imports: {} });
    try {
      const data: unknown = JSON.parse(text);
      const known = typeof data === 'object' && data !== null && 'version' in data && data.version === 1 && 'imports' in data;
      if (!known || typeof data.imports !== 'object' || data.imports === null) throw new Error('unknown shape');
      return new ImportRecord(file, data as RecordFile);
    } catch {
      throw new UsageError(`取り込みの記録ファイルを読み込めません: ${file}（消すと、新しい取り込みとして扱います）`);
    }
  }

  /** The key a project is recorded under: a hash of its key in Jooto, and the Tasklog key asked for. */
  static entryKey(sourceProjectKey: string, askedKey: string): string {
    return `${sha256(sourceProjectKey).slice(0, 16)}:${askedKey}`;
  }

  get(entry: string): ProjectRecord | undefined {
    return this.data.imports[entry];
  }

  set(entry: string, record: ProjectRecord): void {
    this.data.imports[entry] = record;
    this.save();
  }

  start(entry: string, importId: string, files: readonly AttachmentToSend[]): void {
    const apiFiles = this.data.source.kind === 'jooto:api' ? attachmentPlan(files) : undefined;
    this.set(entry, { status: 'sending', import_id: importId, attachments: {}, api_files: apiFiles });
  }

  beginUpload(entry: string, sourceKey: string): void {
    const current = this.get(entry);
    if (!current) throw new UsageError('添付先の取り込み記録がありません');
    const pending = (current.uploading ??= []);
    if (!pending.includes(sourceKey)) {
      pending.push(sourceKey);
      this.save();
    }
  }

  rejectUpload(entry: string, sourceKey: string): void {
    const current = this.get(entry);
    if (!current?.uploading?.includes(sourceKey)) return;
    current.uploading = current.uploading.filter((key) => key !== sourceKey);
    this.save();
  }

  /** Records attachments already found on the server in one atomic write. */
  recordAttachments(entry: string, pairs: readonly [sourceKey: string, id: number][]): void {
    if (pairs.length === 0) return;
    const current = this.get(entry);
    if (!current) return;
    for (const [sourceKey, id] of pairs) current.attachments[sourceKey] = { id };
    if (current.uploading) current.uploading = current.uploading.filter((key) => !Object.hasOwn(current.attachments, key));
    this.save();
  }

  /** Lets other runs take the record again. A lock another run has taken over since is left to it. */
  release(): void {
    const lock = this.lock;
    this.lock = null;
    if (!lock) return;
    try {
      if (readFileSync(lock.file, 'utf8') === lock.owner) rmSync(lock.file, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  delete(entry: string): void {
    delete this.data.imports[entry];
    this.save();
  }

  /** Written to a temporary file and renamed, so a stop halfway leaves the last whole record. */
  private save(): void {
    const dir = path.dirname(this.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const temporary = path.join(dir, `.${path.basename(this.file)}.${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      writeFileSync(temporary, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.file);
    } catch (err) {
      rmSync(temporary, { force: true });
      throw err;
    }
  }
}
