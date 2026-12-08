import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../../../spec/client.ts';
import { detectJootoCsv } from '../../../importers/jooto/detect.ts';
import type { JBoard, JootoSnapshot } from '../../../importers/jooto/model.ts';
import { readNewCsv } from '../../../importers/jooto/new-csv.ts';
import { boardNameFromFileName, readOldCsv } from '../../../importers/jooto/old-csv.ts';

/** Reads the files of the attachments an export holds. */
export interface AttachmentFiles {
  /** The whole file. */
  read(locator: string): Promise<Uint8Array>;
  /** The file in pieces of at most `size` bytes, from the start. */
  pieces(locator: string, size: number): AsyncIterable<Uint8Array>;
}

/** A Jooto export opened for reading, one project at a time. */
export interface JootoSource {
  /** What the input is, for people. */
  label: string;
  meta: Pick<JootoSnapshot, 'source' | 'organization' | 'users' | 'warnings'>;
  boards: { key: string; title: string; archived: boolean }[];
  readBoard(key: string): Promise<JBoard>;
  /** Null when the input carries no attachment files. */
  files: AttachmentFiles | null;
  /** What the input leaves out, for the result and the project's Home page. */
  notes: string[];
  close(): Promise<void>;
}

export const sha256Hex = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

function readInput(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (err) {
    throw new UsageError(`ファイルを読み込めません: ${file}（${(err as Error).message}）`);
  }
}

const OLD_CSV_NOTES = [
  '旧エクスポート CSV に無いため移していないもの: ステータス、添付ファイル、チェックリストのアイテムの完了・担当者・日付、コメントの日時、アーカイブ済みのタスクとリスト、予定・実績、作成日・作成者、フォロー',
];
const NEW_CSV_NOTES = ['新エクスポート CSV に無いため移していないもの: 添付ファイル、作成日・作成者、フォロー'];

/** Opens one or two CSV files: an old export, or a new export's task file with its comment file. */
export function openCsv(files: readonly string[], options: { timeZone: string; name: string | undefined }): JootoSource {
  const read = files.map((file) => ({ file, bytes: readInput(file) }));
  const texts = read.map(({ file, bytes }) => ({
    name: path.basename(file),
    text: bytes.toString('utf8'),
    kind: detectJootoCsv(bytes.toString('utf8')),
  }));
  const unknown = texts.find((text) => text.kind === null);
  if (unknown)
    throw new UsageError(
      `Jooto の CSV として読めません（見出しの行が旧エクスポート・新エクスポートのどれでもありません）: ${unknown.name}`
    );
  const boardName = options.name ?? boardNameFromFileName(files[0]);
  const fingerprint = read.length === 1 ? sha256Hex(read[0].bytes) : sha256Hex(read.map(({ bytes }) => sha256Hex(bytes)).join(''));

  let snapshot: JootoSnapshot;
  if (texts.some((text) => text.kind === 'old')) {
    if (texts.length !== 1) throw new UsageError('旧エクスポート CSV は 1 つずつ指定してください');
    snapshot = readOldCsv({ boardName, text: texts[0].text, fingerprint, timeZone: options.timeZone });
  } else {
    try {
      snapshot = readNewCsv({ boardName, files: texts, fingerprint, timeZone: options.timeZone });
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
  }
  const [board] = snapshot.boards;
  return {
    label: snapshot.source.kind === 'old_csv' ? '旧エクスポート CSV' : '新エクスポート CSV',
    meta: snapshot,
    boards: [{ key: board.key, title: board.title, archived: board.archived }],
    readBoard: () => Promise.resolve(board),
    files: null,
    notes: snapshot.source.kind === 'old_csv' ? OLD_CSV_NOTES : NEW_CSV_NOTES,
    close: () => Promise.resolve(),
  };
}
