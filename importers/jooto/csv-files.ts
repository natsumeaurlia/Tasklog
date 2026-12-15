import { decodeCsvBytes } from '../../src/csv-encoding.ts';
import { detectJootoCsv } from './detect.ts';
import type { JootoSnapshot } from './model.ts';
import { readNewCsv } from './new-csv.ts';
import { boardNameFromFileName, readOldCsv } from './old-csv.ts';

/** What the CSV exports leave out, for the result and the project's Home page. */
export const OLD_CSV_NOTES: readonly string[] = [
  '旧エクスポート CSV に無いため移していないもの: ステータス、リスト内の手動の並び順、添付ファイル、チェックリストのアイテムの完了・担当者・日付、コメントの日時、アーカイブ済みのタスクとリスト、予定・実績、作成日・作成者、フォロー',
];
export const NEW_CSV_NOTES: readonly string[] = ['新エクスポート CSV に無いため移していないもの: 添付ファイル、作成日・作成者、フォロー'];

/** The files cannot be read as a Jooto CSV export. */
export class JootoCsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JootoCsvError';
  }
}

export interface CsvFile {
  name: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface CsvRead {
  /** What the input is, for people. */
  label: string;
  snapshot: JootoSnapshot;
  notes: readonly string[];
}

const hex = (digest: ArrayBuffer): string => Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => hex(await crypto.subtle.digest('SHA-256', bytes));

/**
 * What tells one input from another: SHA-256 of a single file, or of the files' hashes joined. The hash uses raw
 * bytes so decoding and newline normalization cannot change the identity of the input.
 */
export async function csvFingerprint(files: readonly CsvFile[]): Promise<string> {
  if (files.length === 1) return sha256(files[0].bytes);
  const hashes = await Promise.all(files.map((file) => sha256(file.bytes)));
  return sha256(new Uint8Array(new TextEncoder().encode(hashes.join(''))));
}

/**
 * Reads one old export file, or the files of a new export (the task file and optionally the comment file). The files
 * are taken task file first, however they were chosen, so the same files are the same input. The board is named after
 * `name`, or else after the first file's name, as the old export names its files.
 */
export async function readJootoCsv(files: readonly CsvFile[], options: { timeZone: string; name?: string }): Promise<CsvRead> {
  if (files.length === 0) throw new JootoCsvError('Jooto の CSV を指定してください');
  const read = files.map((file) => {
    const text = decodeCsvBytes(file.bytes);
    return { file, name: file.name, text, kind: detectJootoCsv(text) };
  });
  const unknown = read.find((text) => text.kind === null);
  if (unknown)
    throw new JootoCsvError(
      `Jooto の CSV として読めません（見出しの行が旧エクスポート・新エクスポートのどれでもありません）: ${unknown.name}`
    );
  const texts = read.toSorted((a, b) => Number(a.kind === 'new_comments') - Number(b.kind === 'new_comments'));
  const boardName = options.name ?? boardNameFromFileName(texts[0].name);
  const fingerprint = await csvFingerprint(texts.map((text) => text.file));
  const old = texts.some((text) => text.kind === 'old');
  if (old && texts.length !== 1) throw new JootoCsvError('旧エクスポート CSV は 1 つずつ指定してください');
  const common = { boardName, fingerprint, timeZone: options.timeZone };
  let snapshot: JootoSnapshot;
  try {
    snapshot = old ? readOldCsv({ ...common, text: texts[0].text }) : readNewCsv({ ...common, files: texts });
  } catch (err) {
    throw new JootoCsvError((err as Error).message);
  }
  if (!snapshot.boards[0].tasks.length) throw new JootoCsvError('CSV に取り込めるタスクがありません');
  return { label: old ? '旧エクスポート CSV' : '新エクスポート CSV', snapshot, notes: old ? OLD_CSV_NOTES : NEW_CSV_NOTES };
}
