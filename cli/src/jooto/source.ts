import { readFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../../../spec/client.ts';
import { JootoCsvError, readJootoCsv } from '../../../importers/jooto/csv-files.ts';
import type { CsvRead } from '../../../importers/jooto/csv-files.ts';
import type { JBoard, JootoSnapshot } from '../../../importers/jooto/model.ts';

/** Reads the files of the attachments an export holds. */
export interface AttachmentFiles {
  /** The whole file, or bytes from `start` up to `end` (not included). */
  read(locator: string, start?: number, end?: number): Promise<Uint8Array>;
}

/** A Jooto export opened for reading, one project at a time. */
export interface JootoSource {
  /** What the input is, for people. */
  label: string;
  meta: Pick<JootoSnapshot, 'source' | 'organization' | 'users' | 'warnings'>;
  boards: { key: string; title: string; archived: boolean }[];
  /** An API source fetches only the selected boards and populates users before planning. */
  loadSelected?(keys: readonly string[]): Promise<void>;
  readBoard(key: string): Promise<JBoard>;
  /** Null when the input carries no attachment files. */
  files: AttachmentFiles | null;
  /** What the input leaves out, for the result and the project's Home page. */
  notes: string[];
  close(): Promise<void>;
}

function readInput(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (err) {
    throw new UsageError(`ファイルを読み込めません: ${file}（${err instanceof Error ? err.message : String(err)}）`);
  }
}

/** Opens one or two CSV files: an old export, or a new export's task file with its comment file. */
export async function openCsv(files: readonly string[], options: { timeZone: string; name: string | undefined }): Promise<JootoSource> {
  const read = files.map((file) => ({ name: path.basename(file), bytes: new Uint8Array(readInput(file)) }));
  let csv: CsvRead;
  try {
    csv = await readJootoCsv(read, { timeZone: options.timeZone, name: options.name });
  } catch (err) {
    if (err instanceof JootoCsvError) throw new UsageError(err.message);
    throw err;
  }
  const [board] = csv.snapshot.boards;
  return {
    label: csv.label,
    meta: csv.snapshot,
    boards: [{ key: board.key, title: board.title, archived: board.archived }],
    readBoard: () => Promise.resolve(board),
    files: null,
    notes: [...csv.notes],
    close: () => Promise.resolve(),
  };
}
