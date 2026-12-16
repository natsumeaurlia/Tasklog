# データのインポート・エクスポート

Tasklog は、プロジェクト全体の JSON 入出力、課題 CSV のインポート、および REST API / CLI による一括投入に対応しています。

## 1. プロジェクト JSON のエクスポート・インポート

**プロジェクト設定 → インポート・エクスポート**（または `GET /api/projects/{project}/export/json`）から、プロジェクトのポータブル JSON（`tasklog-export-v1`）を書き出せます。設定、テーマ、機能スイッチ、カスタム属性、完了理由、課題とコメント、変更履歴、関連課題、Wiki、メンバーと権限を出力します。添付ファイルの中身、ドキュメント、共有ファイル、テンプレート、Webhook、Git 連携は含みません。

単体プロジェクト形式（`tasklog-export-v1`）および複数プロジェクト形式（`tasklog-space-export-v1`）の JSON は、同画面または `POST /api/migration/json/import` から取り込めます。

- どのインポートでも、取り込んだ課題について Webhook は送りません。
- 課題の登録者とコメントの投稿者を元のユーザーにできるのは、スペース管理者がインポートしたときだけです。スペース管理者でないユーザーがインポートすると、登録者と投稿者はインポートした本人になります。担当者と参加メンバーは、どちらの場合もユーザーの紐付けに従います。

## 2. 課題 CSV インポート

**プロジェクト設定 → インポート・エクスポート** または `POST /api/projects/{project}/import/csv` から、課題データを既存プロジェクトへ追加取り込みできます。Web UI で CSV ファイルを選択した場合は UTF-8 と Shift_JIS を自動判定して読み込み、API へ直接送る場合は JSON の `csv` フィールドに UTF-8 文字列を渡します。

- 読む列: キー、件名（必須）、詳細、種別、状態、優先度、完了理由、担当者、カテゴリー、マイルストーン、開始日、期限日、予定時間、実績時間、親課題、カスタム属性、開始時刻、期限時刻（日本語・英語の列名に対応）
- 「開始時刻」「期限時刻」と同じ名前のカスタム属性があるプロジェクトでは、その名前の列が 1 つならカスタム属性として読みます。時刻も取り込むときは、時刻の列名を `Start Time`・`Due Time` にするか、同じ名前の列を 2 つ置きます（後ろの列が時刻）。
- 使えなかった値と行、知らない列は結果画面に表示します。
- Tasklog が書き出す CSV（課題一覧・課題検索・監査ログ）では、`=` `+` `-` `@`・タブ・CR で始まるセルの先頭に `'` を 1 つ付けます。表計算ソフトで開いたときに数式として実行させないためです。`'` の後にこれらの文字が続くセルにも付けます。`-5` のような数値だけのセルには付けません。取り込みでは、この形のセルから先頭の `'` を 1 つ外し、書き出す前の文字に戻します。

## 3. Backlog からの移行

1. **課題のみ（Web UI の CSV インポート）**: Backlog の課題一覧から出力した CSV（Shift_JIS / UTF-8）を、**プロジェクト設定 → インポート・エクスポート** からそのまま取り込めます。
2. **コメントや Wiki も含めた移行（ローカル CLI `tasklog import backlog`）**: コメント、状態の変更履歴（バーンダウンチャート用）、Wiki、親子課題、カスタム属性、メンバー構成まで移す場合は、手元の端末で `tasklog import backlog` を実行します。Backlog API v2 に対して読み取り専用（GET のみ）で動作し、Backlog の API キーは Tasklog サーバーへ送信しません。

```bash
# 参加中のプロジェクト一覧を確認する
BACKLOG_API_KEY=... tasklog import backlog --domain example.backlog.com --list-projects

# ローカルにポータブル JSON を書き出して Web UI から取り込む（Tasklog へのログイン不要）
BACKLOG_API_KEY=... tasklog import backlog --domain example.backlog.com -p PROJ -o proj-export.json

# tasklog auth login 済みの環境から直接 Tasklog へ取り込む
BACKLOG_API_KEY=... tasklog import backlog --domain example.backlog.com -p PROJ

# 参加中の全プロジェクト（アーカイブ済みを除く）をまとめて取り込む
BACKLOG_API_KEY=... tasklog import backlog --domain example.backlog.com --all-projects
```

- 課題や Wiki の添付ファイル、共有ファイルの本体、関連課題のリンクはポータブル JSON に含まれません。また、Backlog 記法のテキストは変換せずそのまま取り込みます。
- 権限不足などで一部のコメントや Wiki を取得できなかった場合は警告を表示し、`--allow-partial` を指定しない限り直接取り込みを中断します。
- Backlog API v2 では通常メンバーと制限なしゲストが同じ `roleType: 2` として返るため、新規招待アカウントの既定権限は `guest` です。通常メンバーとして招待する場合は `--invite-role member` を指定してください（いずれかの移行対象プロジェクトで管理者 `roleType: 1` またはプロジェクト管理者であるユーザーは常に `member` として招待され、メールアドレスが一致する既存アカウントは元のアカウント権限を保ちます）。また、Tasklog には課題削除不可・閲覧専用のロールがないため、登録限定（`roleType: 3 / 5`）と閲覧限定（`roleType: 4 / 6`）は既定で除外します（必要な場合は `--include-reporters` / `--include-viewers` でプロジェクトゲストとして登録できます）。
- スペース管理者（`admin`）以外が直接取り込む場合、新規ユーザー招待や他ユーザーの課題登録者・コメント投稿者の維持はできません（`--out` で JSON を書き出して管理者へ依頼するか、`--allow-partial` を指定して本文先頭に元の氏名を保持した状態で取り込みます）。
- Backlog は株式会社ヌーラボの登録商標です。Tasklog は株式会社ヌーラボと提携・関係するものではありません。

## 4. Jooto からの移行

Jooto の CSV、[公開 API v1](https://www.jooto.com/api/reference/request/)、[組織情報のエクスポート](https://tayori.com/q/jooto-closed/detail/1430350/)（SQLite・ZIP は実験的対応）を CLI で読み取れます。

[Jooto の旧エクスポート](https://tayori.com/q/jooto-help-center/detail/1011225/)の CSV 1 ファイル、または[新エクスポート](https://tayori.com/q/jooto-help-center/detail/1011373/)のタスク CSV と任意のコメント CSV を手元の端末で変換し、**新しいプロジェクト**を作ります。リストは状態、タスクは課題、ラベルはカテゴリーになります。担当者、日付と時刻、チェックリスト、コメントも読み取ります。

```bash
# 件数、警告、接続設定がある場合はユーザーの割り当てと移行先キーも確認する
tasklog import jooto tasks.csv --target-key SITE --dry-run

# 方法 1. ログインせずに JSON を作り、プロジェクト設定 → インポート・エクスポート → JSONからインポート で取り込む
tasklog import jooto tasks.csv --target-key SITE -o site.json

# 方法 2. tasklog auth login 済みなら直接取り込む（新形式でコメント CSV もある場合）
tasklog import jooto tasks.csv comments.csv --target-key SITE
```

- CSV は UTF-8（BOM の有無を問わず）と Shift_JIS に対応します。添付ファイル本体は含みません。旧形式ではアイテムの完了状態、コメント日時、リスト内で手動で並べた順序も復元できません。
- 新形式の読み取りは公開されている列定義と公式テンプレートで検証しています。タスク番号がないため、コメントはリスト名とタスク名が一致する最初の課題に結び付けます。
- 公開 API を使う場合は環境変数 `JOOTO_API_KEY` を設定し、`tasklog import jooto --api --list-projects` でプロジェクト名を調べます。例として `tasklog import jooto --api -p "サイト改修" --dry-run` で件数を確認できます。
- 組織情報は ZIP、展開したフォルダ、または `export.sqlite` を指定します。実際の SQLite では未検証です。Node.js 22.13 以降で `tasklog import jooto export.sqlite --inspect` を実行し、対応する構成か確認してください。
- 直接取り込む前に `--dry-run` で割り当てを確認できます。`--user-map` や再実行の扱いは [CLI の移行手順](../cli/README.md#jooto-からの移行)を参照してください。

## 5. REST API / `tasklog` CLI を用いた投入

外部ツールや独自スクリプトからの一括登録には、[REST API](integrations.md#rest-api) または [`tasklog` CLI](../cli/README.md) を利用できます。
