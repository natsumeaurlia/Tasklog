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
    assert.match(read.notes[0], /旧エクスポート CSV に無いため/);
  });

  it('refuses a file that is not a Jooto export', async () => {
    await assert.rejects(readJootoCsv([file('x.csv', 'a,b\r\n')], { timeZone: 'Asia/Tokyo' }), /Jooto の CSV として読めません/);
  });
});
