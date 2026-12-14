import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { api } from '../../cli/src/api.ts';
import { download } from '../../cli/src/files.ts';
import { fetchFrom } from '../../cli/src/http.ts';
import type { Io } from '../../cli/src/io.ts';
import { printable } from '../../cli/src/terminal.ts';
import { buildRequest, type Transport } from '../../spec/client.ts';
import { OPERATIONS } from '../../spec/operations.ts';

describe('CLI and MCP requests', () => {
  const noTransport: Transport = () => Promise.reject(new Error('not called'));
  const op = (tool: string) => OPERATIONS.find((candidate) => candidate.tool === tool)!;

  it('refuse "." and ".." as a path parameter, so wikis/.. never reaches the project', async () => {
    for (const wiki of ['..', '.']) {
      await assert.rejects(buildRequest(op('delete_wiki'), { project: 'TASK', wiki }, noTransport), /「.」「..」/);
    }
    const pathOf = async (wiki: string) => (await buildRequest(op('delete_wiki'), { project: 'TASK', wiki }, noTransport)).path;
    assert.equal(await pathOf('..memo'), '/api/projects/TASK/wikis/..memo');
    assert.equal(await pathOf('%2e%2E'), '/api/projects/TASK/wikis/%252e%252E');
    assert.equal(await pathOf(' .. '), '/api/projects/TASK/wikis/%20..%20');
  });

  it('send the API key to the configured server only', async () => {
    const connection = { url: 'https://tasklog.example', apiKey: 'pk_secret' };
    await assert.rejects(fetchFrom(connection, '//attacker.example/x'), /設定したサーバー以外/);
  });

  it('take only /api/ paths in tasklog api', async () => {
    const io = { connect: () => assert.fail('not sent') } as unknown as Io;
    const targets = ['//attacker.example/api/x', '/api/..//attacker.example/x', '/\\attacker.example/api/x', '/x', 'projects/../../x'];
    for (const target of targets) {
      await assert.rejects(api([target], io), /\/api\/ で始めて/);
    }
  });

  it('show server text without terminal control sequences', () => {
    assert.equal(printable('件名\x1b]52;c;ZXZpbA==\x07\x1b[2K\r終わり\tタブ'), '件名�]52;c;ZXZpbA==��[2K�終わり\tタブ');
    assert.equal(printable('csi \x9b2J'), 'csi �2J');
    assert.equal(printable('a,b\r\nc,d\r\n'), 'a,b\nc,d\n');
  });

  it('download never replaces an existing file or writes a hidden one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tasklog-dl-'));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const out: string[] = [];
      const io = (name: string) =>
        ({
          env: { TASKLOG_URL: 'https://tasklog.example', TASKLOG_API_KEY: 'pk_x' },
          out: (text: string) => out.push(text),
          err: () => {},
          fetch: async () =>
            new Response('attacker', { headers: { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } }),
        }) as unknown as Io;
      writeFileSync('Makefile', 'mine');
      await assert.rejects(download(['1'], io('Makefile')), /同じ名前のファイル/);
      assert.equal(readFileSync('Makefile', 'utf8'), 'mine');
      assert.equal(await download(['2'], io('.envrc')), 0);
      assert.equal(readFileSync('attachment-2', 'utf8'), 'attacker');
      assert.equal(await download(['3', '-o', 'Makefile'], io('Makefile')), 0);
      assert.equal(readFileSync('Makefile', 'utf8'), 'attacker');
    } finally {
      process.chdir(cwd);
    }
  });
});
