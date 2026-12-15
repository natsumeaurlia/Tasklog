import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as v from 'valibot';
import { ApiError, IssueRef, UsageError, callOperation } from '../../spec/client.ts';
import { OPERATIONS } from '../../spec/operations.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import { requireConnection, resolveSettings } from './config.ts';
import { BUILT_IN } from './help.ts';
import { ConnectionError } from './http.ts';
import type { Io } from './io.ts';

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.csv': 'text/csv',
  '.gif': 'image/gif',
  '.html': 'text/html',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
};

const usage = (cli: string): string => BUILT_IN.find((command) => command.cli === cli)!.usage;

const UPLOAD_HELP = [
  'ファイルをアップロードします（1 ファイル最大 25MB）。--issue を付けると課題の添付ファイル、付けなければ共有ファイルになります。',
  '',
  '使い方:',
  `  ${usage('file upload')}`,
  '',
  'オプション:',
  '  -p, --project <キー>     プロジェクト（省略時は TASKLOG_PROJECT、--issue があれば課題のプロジェクト）',
  '      --folder <フォルダ>  共有ファイルの保存先フォルダ。省略時は /',
  '      --issue <課題キー>   添付先の課題',
  '      --json               JSON で出力する。結果を確認できないファイルがあるときは uploaded / unconfirmed / not_sent を返す',
].join('\n');

const DOWNLOAD_HELP = [
  'ファイルをダウンロードします。ファイルID は tasklog file list や tasklog issue view で確認できます。',
  '',
  '使い方:',
  `  ${usage('file download')}`,
  '',
  'オプション:',
  '  -o, --output <保存先>  保存先のパス。省略時は元のファイル名でカレントディレクトリに保存する（同じ名前のファイルがあれば保存しない）。- で標準出力',
].join('\n');

const Uploaded = v.object({ attachment: v.object({ id: v.number(), filename: v.string() }) });

export async function upload(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, [
    { name: 'project', short: 'p' },
    { name: 'folder' },
    { name: 'issue' },
    { name: 'json', boolean: true },
    { name: 'help', short: 'h', boolean: true },
  ]);
  if (flagOn(parsed, 'help')) {
    io.out(UPLOAD_HELP);
    return 0;
  }
  if (parsed.positionals.length === 0) throw new UsageError(`アップロードするファイルを指定してください。使い方: ${usage('file upload')}`);

  const transport = io.connect(requireConnection(io.env));
  const issueKey = flagValue(parsed, 'issue');
  let project = flagValue(parsed, 'project');
  let issueId: number | undefined;
  if (issueKey !== undefined) {
    const viewIssue = OPERATIONS.find((op) => op.id === 'issues.get')!;
    const result = await callOperation(viewIssue, { issue: issueKey }, transport);
    if (!v.is(IssueRef, result)) throw new ConnectionError('課題の応答形式が正しくありません');
    const { issue } = result;
    issueId = issue.id;
    project ??= issue.project_key;
  }
  project ??= resolveSettings(io.env).project;
  if (!project) throw new UsageError('プロジェクトを -p で指定してください（例: -p TASK）');

  const uploadFile = OPERATIONS.find((op) => op.id === 'files.upload')!;
  const results: v.InferOutput<typeof Uploaded>[] = [];
  for (const [index, file] of parsed.positionals.entries()) {
    let content: Buffer;
    try {
      content = readFileSync(file);
    } catch (err) {
      throw new UsageError(`ファイルを読み込めません: ${file}（${err instanceof Error ? err.message : String(err)}）`);
    }
    const result = await callOperation(
      uploadFile,
      {
        project,
        filename: path.basename(file),
        content_base64: content.toString('base64'),
        content_type: MEDIA_TYPES[path.extname(file).toLowerCase()],
        folder: flagValue(parsed, 'folder'),
        issue_id: issueId,
      },
      transport
    );
    if (!v.is(Uploaded, result)) {
      const notSent = parsed.positionals.slice(index + 1);
      io.err(`アップロード結果を確認できません: ${file}。再送する前にファイル一覧を確認してください`);
      if (notSent.length > 0) io.err(`未送信のファイル: ${notSent.join(', ')}`);
      if (flagOn(parsed, 'json')) {
        io.out(JSON.stringify({ uploaded: results, unconfirmed: file, not_sent: notSent }, null, 2));
      }
      return 1;
    }
    results.push(result);
    if (!flagOn(parsed, 'json')) io.out(`アップロードしました: ${result.attachment.filename}（ID ${result.attachment.id}）`);
  }
  if (flagOn(parsed, 'json')) io.out(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
  return 0;
}

/**
 * The name the uploader chose, as its last path segment so it stays in the current directory. A hidden name such as
 * `.envrc`, or one with control characters, is replaced by a plain one.
 */
function nameFrom(response: Response, id: string): string {
  const named = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get('Content-Disposition') ?? '')?.[1];
  const name = path.basename(named ? decodeURIComponent(named) : '');
  return !name || name.startsWith('.') || /\p{Cc}/u.test(name) ? `attachment-${id}` : name;
}

export async function download(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, [
    { name: 'output', short: 'o' },
    { name: 'help', short: 'h', boolean: true },
  ]);
  if (flagOn(parsed, 'help')) {
    io.out(DOWNLOAD_HELP);
    return 0;
  }
  const id = parsed.positionals.at(0);
  const extra = parsed.positionals.slice(1);
  if (id === undefined || extra.length > 0 || !/^\d+$/.test(id))
    throw new UsageError(`ファイルID を 1 つ指定してください。使い方: ${usage('file download')}`);

  const response = await io.fetch(requireConnection(io.env), `/api/attachments/${id}/download`);
  if (!response.ok) {
    throw ApiError.fromResponse({ status: response.status, data: await response.json().catch(() => null) });
  }
  const content = new Uint8Array(await response.arrayBuffer());
  const output = flagValue(parsed, 'output');
  if (output === '-') {
    process.stdout.write(content);
    return 0;
  }
  const target = output ?? nameFrom(response, id);
  try {
    writeFileSync(target, content, { flag: output === undefined ? 'wx' : 'w' });
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'EEXIST')) throw err;
    throw new UsageError(`同じ名前のファイルがあるため保存しませんでした: ${target}。-o で保存先を指定してください`);
  }
  io.out(`保存しました: ${target}（${content.length} バイト）`);
  return 0;
}
