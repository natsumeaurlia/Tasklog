# tasklog-cli

セルフホスト型のプロジェクト管理ツール [Tasklog](https://github.com/natsumeaurlia/Tasklog) を、コマンドラインと AI エージェント（MCP）から操作するためのクライアントです。

## インストール

Node.js 20 以降が必要です。依存パッケージはありません。

```bash
npm install -g tasklog-cli   # tasklog コマンドとして登録
npx tasklog-cli --help        # インストールせずに実行
```

## ログイン

```bash
tasklog auth login https://tasklog.example.com
```

ブラウザが開き、ターミナルに表示された確認コードと同じコードが表示されます。内容を確かめて「この CLI を許可」を押すと、API キーが発行されて `~/.config/tasklog/config.json` に保存されます。SSH 先などブラウザを開けない環境では、表示された URL を手元のブラウザで開いて許可してください。

- API キーを自分で用意する場合は、標準入力から渡します: `tasklog auth login https://tasklog.example.com --with-token < key.txt`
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

## 複数の接続先

接続先ごとに設定（profile）を保存できます。profile の名前は、省略すると URL のホスト名になります。

```bash
tasklog auth login https://tasklog.example.com
tasklog auth login https://staging.tasklog.example.com --profile staging
tasklog auth switch staging                          # 以後のコマンドの接続先を切り替える
TASKLOG_PROFILE=tasklog.example.com tasklog issue list -p TASK   # 1 回だけ別の接続先を使う
tasklog auth status                                  # 接続先と profile の一覧を表示する
tasklog auth logout --profile staging                # profile を 1 つ削除する
```

IPv6 アドレスの URL では profile の名前を決められないので、`--profile` で名前を付けてください。古い版（2.2 以前）の tasklog は、使用中の profile の URL と API キーを読み込みます。

## MCP サーバー

```bash
tasklog mcp
```

標準入出力で MCP サーバーを起動します。AI エージェントの設定に、このコマンドを MCP サーバーとして登録してください。

## ライセンス

MIT
