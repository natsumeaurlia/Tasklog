import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { csvFingerprint, readJootoCsv } from '../../importers/jooto/csv-files.ts';

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const file = (name: string, text: string) => ({ name, bytes: new Uint8Array(new TextEncoder().encode(text)) });

const OLD = `﻿リスト,タスク番号,タスク名,説明,ラベル,担当者,開始日,締切日,チェックリスト,チェックリスト項目,コメント\r\n未着手,1,準備,,,,,,,,\r\n`;

describe('reading Jooto CSV files the same way in the CLI and the browser', () => {
  it('names the input by the SHA-256 of the file, or of the files hashes joined', async () => {
    const one = file('a.csv', OLD);
    const two = file('b.csv', 'リスト名,タスク名\r\n');
    assert.equal(await csvFingerprint([one]), sha256(one.bytes));
    assert.equal(await csvFingerprint([one, two]), sha256(sha256(one.bytes) + sha256(two.bytes)));
  });

  it('reads an old export and names the board after the file', async () => {
    const read = await readJootoCsv([file('2026-12-08_120000_合成ボード.csv', OLD)], { timeZone: 'Asia/Tokyo' });
    assert.equal(read.label, '旧エクスポート CSV');
    assert.equal(read.snapshot.boards[0].title, '合成ボード');
    assert.equal(read.snapshot.boards[0].tasks[0].title, '準備');
    assert.match(read.notes[0], /旧エクスポート CSV に無いため.*手動の並び順/);
  });

  it('decodes Shift_JIS exports and fingerprints the original bytes', async () => {
    // リスト,タスク番号,タスク名 followed by 完了,7,見積書 in Shift_JIS.
    const bytes = new Uint8Array(
      Buffer.from('838a835883672c835e8358834e94d48d862c835e8358834e96bc0d0a8aae97b92c372c8ca990cf8f910d0a', 'hex')
    );
    const { snapshot } = await readJootoCsv([{ name: 'old.csv', bytes }], { timeZone: 'Asia/Tokyo' });
    assert.equal(snapshot.source.fingerprint, sha256(bytes));
    assert.equal(snapshot.boards[0].tasks[0].title, '見積書');
  });

  it('does not turn a header or a continuation without a task into an empty project', async () => {
    for (const bad of ['リスト,タスク番号,タスク名\r\n,,続き', 'リスト名,タスク名\r\n']) {
      await assert.rejects(readJootoCsv([file('empty.csv', bad)], { timeZone: 'Asia/Tokyo' }), /タスクがありません/);
    }
  });

  it('takes the files of a new export in either order as the same input, named after the task file', async () => {
    const tasks = file(
      '合成ボード_tasks.csv',
      'リスト名,タスク名,説明,ステータス,ラベル,タスク担当者,タスク開始日,タスク開始時間,タスク締切日,タスク締切時間,予定,実績\r\nToDo,準備,,未着手,,,,,,,,\r\n'
    );
    const comments = file(
      '合成ボード_comments.csv',
      'リスト名,タスク名,コメント投稿日,コメント投稿時間,コメント投稿者,コメント投稿内容\r\nToDo,準備,2026/3/2,9:05,担当A,確認します\r\n'
    );
    const inOrder = await readJootoCsv([tasks, comments], { timeZone: 'Asia/Tokyo' });
    const reversed = await readJootoCsv([comments, tasks], { timeZone: 'Asia/Tokyo' });
    assert.equal(reversed.snapshot.source.fingerprint, inOrder.snapshot.source.fingerprint);
    assert.deepEqual([reversed.snapshot.boards[0].title, inOrder.snapshot.boards[0].title], ['合成ボード_tasks', '合成ボード_tasks']);
  });

  it('refuses a file that is not a Jooto export', async () => {
    await assert.rejects(readJootoCsv([file('x.csv', 'a,b\r\n')], { timeZone: 'Asia/Tokyo' }), /Jooto の CSV として読めません/);
  });
});
