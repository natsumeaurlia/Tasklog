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

`tasklog import jooto` は Jooto のリストを状態、タスクを課題、ラベルをカテゴリーに変換し、Tasklog に新しいプロジェクトを作ります。まず `--dry-run` で件数、警告、ユーザーの割り当てを確認し、取り込むときは `--dry-run` を外してください。

### CSV

[旧形式](https://tayori.com/q/jooto-help-center/detail/1011225/)は CSV 1 つ、[新形式](https://tayori.com/q/jooto-help-center/detail/1011373/)はタスク CSV（チェックリスト付きまたはタスクのみ）1 つと、必要に応じてコメント CSV 1 つを指定します。UTF-8（BOM あり・なし）と Shift_JIS に対応します。

```bash
tasklog import jooto tasks.csv --target-key SITE --dry-run
tasklog import jooto tasks.csv comments.csv --target-key SITE --user-map users.json
```

CSV にはメールアドレスがないため、直接取り込む際は `--user-map` で対応を指定した担当者だけをプロジェクトのメンバーにします。コメントにだけ登場する人には、プロジェクトの参加権限を付けません。CSV に添付ファイル本体はありません。旧形式では項目の完了状態、コメント日時、リスト内の手動の並び順を復元できません。新形式ではリスト名とタスク名が両方一致する最初の課題にコメントを付けます。

### 公開 API v1

[Jooto の API キー](https://www.jooto.com/api/reference/authentication/)を環境変数 `JOOTO_API_KEY` に設定してから実行します。キーは Jooto の [API v1](https://www.jooto.com/api/reference/request/) にだけ送信します。`--api` のときは一覧表示、事前確認、JSON 保存でも Jooto に GET リクエストを送り、[API の利用上限](https://www.jooto.com/api/reference/restriction/)にカウントされます。タスクごとにチェックリストとコメントを取得するため、件数が多いと時間がかかります。

```bash
tasklog import jooto --api --list-projects
tasklog import jooto --api -p "サイト改修" --target-key SITE --dry-run
tasklog import jooto --api -p "サイト改修" --target-key SITE
```

API の移行先キーは既定で `JT_<Jooto のプロジェクト ID>` です。名前が変わっても同じキーで再開できます。キーを変える場合は `--target-key`、複数の場合は `--project-key "サイト改修=SITE"` を使います。

`-p` は繰り返し指定できます。`--all-projects` でアーカイブ済みを除く全プロジェクトを選び、`--include-archived` を加えるとアーカイブ済みも含めます。アクティビティ履歴、フォロワー、タスクの手動の並び順は移行しません。

### 組織情報の SQLite・ZIP（実験的対応）

[公式の組織情報エクスポート](https://tayori.com/q/jooto-closed/detail/1430350/)の ZIP、展開したフォルダ、または `export.sqlite` を指定できます。SQLite の読み取りには Node.js 22.13 以降が必要です。ZIP 内の `export.sqlite` が 4 GiB または一時領域の空き容量の 90% を超える場合は、空き容量のある場所に展開してフォルダを指定してください。ZIP の中央ディレクトリが 64 MiB または 25 万件を超える場合も同様です。添付も移す場合は、`export.sqlite` と同じ場所に `attachment/` を残してください。プロジェクトの選び方は API と同じです。

```bash
tasklog import jooto export.sqlite --inspect
tasklog import jooto jooto_export.zip --list-projects
tasklog import jooto export.sqlite -p "サイト改修" --target-key SITE --dry-run
```

公式ガイドにはファイル構成が記載されていますが、テーブル定義は確認できていません。公開 API の項目に対応するテーブル・列がある合成データで検証しており、実際の SQLite との互換性は未確認です。必要なテーブルや列がない場合は書き込み前に停止します。`--inspect` は端末上で構成を調べます。出力にはファイル名と README の先頭 64 KiB が含まれるため、共有前に確認してください。

### 取り込みと再実行

- `--dry-run` は書き込みを行いません。接続設定がある場合は Tasklog からユーザーと移行先プロジェクトの情報を取得します。
- 直接取り込むときはメールアドレスで自動照合します。表示名だけでは結び付けません。`--user-map` には、例えば `{"name:担当 A": 12, "name:担当 B": null}` のように、Jooto の表示名と Tasklog のユーザー ID の対応を JSON で指定します。`name:` 以下は空白も含めて表示名と完全一致するように指定します。`null` は割り当てなしです。スペース管理者が直接取り込むと、Jooto や対応表にメールアドレスがある未登録ユーザーが招待される場合があります。事前に `--dry-run` の結果を確認してください。閲覧者は既定で除外します。`--include-viewers` を指定すると、プロジェクト内で編集できるゲストとして取り込みます。
- `-o site.json` を付けると Tasklog には送信せず、ポータブル JSON を保存します。プロジェクト設定の「インポート・エクスポート」から JSON を選び、画面でユーザーを割り当ててください。ユーザー ID と `null` の指定、添付本体はファイルに含まれません。
- API と組織情報から直接取り込む場合は、添付ファイルも 1 つ 25 MB まで送信します。コメントを除くには `--no-comments`、添付を除くには `--no-attachments` を指定します。
- 直接取り込むと、設定ファイルと同じ場所の `imports/` に進捗を記録します。同じ端末で同じ入力と移行先を指定すると、取り込み済みのプロジェクトはスキップします。同じ SQLite に不足していた添付を揃えて再実行すると、未送信の添付だけを送ります。変更分の同期には対応していません。
- API からの直接取り込みでは、組織 ID、プロジェクト ID、移行先キーで進捗を探します。移行中に課題名やコメントが変わっても、当初と同じ添付一覧と添付先であれば残りの添付を送れます。組織 ID が応答にない場合は、取得内容が一致するときだけ再開します。
- 通信が途切れた場合は、まず同じコマンドを再実行してください。作成結果が不明な場合、CLI は Wiki の Home に記載された移行 ID と、そのプロジェクトの ID を照合します。移行 ID が削除された場合や、移行 ID を記録しない旧バージョンの Tasklog では、自動で確認できません。添付の送信結果が不明なときは、移行先のファイル名、サイズ、内容を照合します。見つからなければ自動再送を止めます。プロジェクトや添付が処理中でも取り込み済みでもないことを確認した場合だけ `--resend` を使ってください。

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

同梱した Tasklog を、自分の Cloudflare アカウントにデプロイします。同じコマンドで新しい版に更新できます。デプロイには Node.js 22 以降が必要です（wrangler の要件）。条件と注意は [README](https://github.com/natsumeaurlia/Tasklog#クイックスタート) を参照してください。

## ライセンス

MIT
