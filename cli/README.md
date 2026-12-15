# tasklog-cli

セルフホスト型のプロジェクト管理ツール [Tasklog](https://github.com/natsumeaurlia/Tasklog) を、コマンドラインと AI エージェント（MCP）から操作するためのクライアントです。

## インストール

Node.js 20 以降が必要です。依存パッケージはありません。

```bash
npm install -g tasklog-cli   # tasklog コマンドとして登録
npx tasklog-cli --help       # インストールせずに実行
```

## ログイン

```bash
tasklog auth login --url https://tasklog.example.com
```

端末から実行するとブラウザが開き、ターミナルに表示された確認コードと同じコードが表示されます。内容を確かめて「この CLI を許可」を押すと、API キーが発行されて `~/.config/tasklog/config.json` に保存されます。SSH 先などブラウザを開けない環境では、表示された URL を手元のブラウザで開いて許可してください。

- API キーを自分で用意する場合は、標準入力から渡します: `tasklog auth login --url https://tasklog.example.com --with-token < key.txt`。API キーは Tasklog の画面右上のメニュー「個人設定・APIキー」で確認できます。端末以外から実行するときは `--with-token` が必要です。
- 保存する接続先は 1 つです。別の Tasklog に `tasklog auth login` すると、保存した接続先と API キーを置き換えます。`tasklog auth logout` で削除します。
- CI やスクリプトでは、環境変数 `TASKLOG_URL` / `TASKLOG_API_KEY` / `TASKLOG_PROJECT` でも設定できます。環境変数は保存した設定より優先されます。

## 使用例

```bash
tasklog issue list -p TASK --status 未対応,処理中 --assignee me
tasklog issue create -p TASK --summary "ログインできない" --issue-type バグ --priority 高 --assignee me
tasklog issue comment TASK-12 --body "対応しました" --status 完了 --resolution 対応済み
tasklog issue view TASK-12 --json
tasklog api /api/projects/TASK/templates
```

コマンドの一覧は `tasklog --help`、引数とオプションは `tasklog <コマンド> --help` で確認できます。

## Jooto からの移行

旧形式なら CSV 1 つ、新形式ならタスク CSV（チェックリスト付きまたはタスクのみ）1 つと、必要に応じてコメント CSV 1 つを指定します。1 回の取り込みで新しいプロジェクトを作ります。

```bash
tasklog import jooto tasks.csv comments.csv --target-key SITE --dry-run
tasklog import jooto tasks.csv comments.csv --target-key SITE --user-map users.json
```

- `--dry-run` は取り込みを行いません。ログイン済みの場合は Tasklog からユーザーと移行先プロジェクトの情報を取得します。
- `--user-map` には、例えば `{"name:担当 A": 12, "name:担当 B": null}` のように、Jooto の表示名と Tasklog のユーザー ID の対応を JSON で指定します。`null` は割り当てなしです。メールアドレスを指定すると、スペース管理者による CSV 取り込み時に新規ユーザーがスペースゲストとして招待される場合があります。
- `-o site.json` を付けると通信せずにポータブル JSON を保存します。プロジェクト設定の「インポート・エクスポート」から JSON を選び、画面でユーザーを割り当ててください。ユーザー ID と `null` の指定はファイルに含まれません。
- 直接取り込むと、設定ファイルと同じ場所の `imports/` に進捗を記録します。同じ端末で同じ入力と移行先を指定すると取り込み済みのプロジェクトをスキップします。変更分の同期には対応していません。通信が途切れた場合はまず同じコマンドを再実行し、結果を確認できない場合だけ、移行先にプロジェクトが作られていないことを確かめてから `--resend` を使ってください。
- [組織情報の ZIP](https://tayori.com/q/jooto-closed/detail/1430350/) は実験的な対応です。Node.js 22.13 以降が必要です。想定した SQLite の構成でのみ動作し、実際の ZIP では未検証です。構成が異なる場合は取り込みを中止します。`tasklog import jooto jooto_export.zip --inspect` で端末上で構成を確認できます。出力にはファイル名と README の内容が含まれます。

その他のオプションは `tasklog import jooto --help` で確認できます。

## MCP サーバー

```bash
tasklog mcp
```

標準入出力で MCP サーバーを起動します。AI エージェントの設定に、このコマンドを MCP サーバーとして登録してください。

## Tasklog をデプロイする

```bash
npx wrangler login
npx tasklog-cli@latest deploy
```

同梱した Tasklog を、自分の Cloudflare アカウントにデプロイします。同じコマンドで新しい版に更新できます。このコマンドだけは Node.js 22 以降が必要です（wrangler の要件）。条件と注意は [README](https://github.com/natsumeaurlia/Tasklog#クイックスタート) を参照してください。

## ライセンス

MIT
