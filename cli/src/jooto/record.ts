import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../../../spec/client.ts';
import { configPath } from '../config.ts';
import type { Io } from '../io.ts';

/**
 * Where one project of an import got to. `sending`: the JSON was about to go, and whether it arrived is unknown.
 * `imported`: the project exists and some attachments may be left. `done`: nothing is left.
 */
export interface ProjectRecord {
  status: 'sending' | 'imported' | 'done';
  /** The local clock when the JSON was sent; shown, never compared with the server's. */
  started_at: string;
  expected: { issues: number; comments: number };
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

/** The record of one input sent to one server. Every change is written to disk at once. */
export class ImportRecord {
  readonly file: string;
  private readonly data: RecordFile;

  private constructor(file: string, data: RecordFile) {
    this.file = file;
    this.data = data;
  }

  /** The record for `fingerprint` sent to `server`, empty when there is none yet. */
  static open(env: Io['env'], server: string, source: { kind: string; fingerprint: string }): ImportRecord {
    const id = sha256(`${server}\n${source.fingerprint}`).slice(0, 16);
    const file = path.join(path.dirname(configPath(env)), 'imports', `jooto-${id}.json`);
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

  /** Records one uploaded attachment and writes the file at once, so stopping mid-run keeps it. */
  recordAttachment(entry: string, sourceKey: string, id: number): void {
    const current = this.get(entry);
    if (!current) return;
    current.attachments[sourceKey] = { id };
    this.save();
  }

  /** Records attachments already found on the server in one atomic write. */
  recordAttachments(entry: string, pairs: readonly [sourceKey: string, id: number][]): void {
    if (pairs.length === 0) return;
    const current = this.get(entry);
    if (!current) return;
    for (const [sourceKey, id] of pairs) current.attachments[sourceKey] = { id };
    this.save();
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
