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
