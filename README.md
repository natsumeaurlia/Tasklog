# Tasklog

**Cloudflare で動かせるセルフホスト型のプロジェクト管理ツールです。**

MIT ライセンスのオープンソースソフトウェアです。課題管理・ボード・ガントチャート・Wiki・ファイル共有に加え、GitHub 連携や REST API・CLI・MCP サーバー・AI アシスタントを備えています。

Cloudflare Workers + D1 + R2 のみで完結する軽量構成を採用し、**月額 $5（Workers Paid プラン / 小規模チームなら Free プラン）** で無制限ユーザー・無制限プロジェクトを高速運用できます。アプリ全体を TypeScript で記述し、[Void](https://void.cloud)（Vite プラグイン）でビルド・ローカル実行・デプロイします。フロントエンドは `vite` + `lucide`（アイコン）+ `marked` + `dompurify` + `uqr`（2段階認証の QR コード）で構成し、全ビューをルート単位でコード分割することで初期 JS を **69.5 KB（gzip 20.7 KB）** まで軽量化しています。

<table>
  <tr>
    <td width="50%"><img src="docs/media/screen-issues.webp" alt="課題一覧画面" /><br />課題一覧画面</td>
    <td width="50%"><img src="docs/media/screen-board.webp" alt="ボード画面" /><br />ボード画面</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/media/screen-gantt.webp" alt="ガントチャート画面" /><br />ガントチャート画面</td>
    <td width="50%"><img src="docs/media/screen-detail.webp" alt="課題の詳細画面" /><br />課題の詳細画面</td>
  </tr>
</table>

---

## クイックスタート

リポジトリの clone やビルドなしで、[`tasklog-cli`](https://www.npmjs.com/package/tasklog-cli) から Cloudflare へデプロイできます。Node.js 22 以降が必要です（macOS・Linux 対応、Windows は WSL）。

```bash
# 初回のみ（CI では CLOUDFLARE_API_TOKEN を設定）
npx wrangler login

# tasklog の Worker と D1・R2 を作成してデプロイ
npx tasklog-cli@latest deploy
```

- 最後に Worker の URL を表示します。最初に登録した人が管理者になるため、すぐ開いて登録します。
- 更新も同じコマンドです。いまの D1・R2 のままマイグレーションを適用し、`workers.dev`・カスタムドメイン・ルート・cron は変えません。
- 版固定は `npx tasklog-cli@<版> deploy`、名前変更は `--name`、確認省略は `--yes` を使います。
- 失敗したら原因を直して再実行します。

---

## 主な機能

- **画面と操作**:
  - 既定のインディゴほか全10色（ティール・エメラルド・チャコール・ローズ・ネイビー・スカイブルー・フォレスト・ラベンダー・ウォームオレンジ）をプロジェクトごとに選べ、左上のロゴ・ボタン・リンク・サイドバーの選択項目に反映されます
  - 200px のサイドバーや画面下に固定されたコメント欄、スクロールしても残る課題の見出しで迷わず操作できます
  - 期限切れの印や種別・状態のラベルで状況を把握でき、/・p・c・? のキーボードショートカットにも対応します
- **複数プロジェクト＆横断ビュー**:
  - プロジェクトピン留め、**プロジェクト横断ガントチャート (`/gantt`)**
  - **課題の検索（プロジェクト横断、`/search`）**: 状態・担当者・日付などの条件、並び替え、ページ送り、検索条件の保存、CSV 出力（コメント付きも可）、まとめて操作
  - プロジェクト別の権限（管理者／メンバー）・種別・状態（ICEBOX 等カスタム追加可）・カテゴリー・マイルストーン・カスタム属性（課題フォームで入力し、型と必須を検証）
- **ダッシュボード & プロジェクトホーム**:
  - 自分の課題（担当／登録／ウォッチ＋件数、4日以内／今日まで／期限切れフィルタ、`.ics` カレンダー取込）
  - 日付グループ別「最近の更新」（前回の訪問以降の更新をクリーム色で強調、フィルタ、スター `★`）
  - プロジェクトホームの状態進捗バー＆ピルグリッド、状態変更の履歴から描く**バーンダウンチャート**、マイルストーン進捗
- **課題管理**:
  - 親子課題（サブタスク展開・進捗バッジ `X/Y`）、関連課題、Markdown ツールバー＋ライブプレビュー＋`@メンション`（課題とコメントで通知）＋`TASK-123` 自動リンク
  - 課題一覧の右スライド詳細パネル、一括編集（まとめて操作）、**一括登録**、列表示設定、保存済みフィルタ、CSV 出力（絞り込みに合う全件、カスタム属性つき）
  - 開始日・期限日に時刻を付けられます（任意）。同じ日付の中では時刻順に並び、時刻の無い期限日はその日の最後に並びます。CSV では末尾の「開始時刻」「期限時刻」列になります
  - チェックリストの進捗 `完了/全体` を課題一覧・検索・ボードに表示し、課題一覧と検索では行を展開して項目と担当者・日付を見られます
- **ボード（カンバン）**:
  - ステータス列ごとのドラッグ＆ドロップ状態更新、列内クイック課題追加、担当者／種別／カテゴリー／マイルストーン絞り込み
- **ガントチャート（単体 & プロジェクト横断）**:
  - バーの水平ドラッグ移動＆左右端リサイズによる開始日・期限日更新、日／週／月スケール切替、マイルストーン旗表示、親課題ブラケットバー、未設定課題一覧モーダル。横断ガントは選んだプロジェクトだけを表示します（バーは 1,000 本まで）
  - 日付のあるチェックリストの項目を課題の下に細い灰色のバーで表示します。課題ごとに畳め、ツールバーの「チェックリスト」で隠せます。項目のバーをドラッグすると項目の日付が変わります（項目は 1,000 件まで）
- **ドキュメント & Wiki**:
  - 階層ツリー型 **ドキュメント**、タグ・全文検索・バージョン履歴・添付ファイル対応の **Wiki**
  - 本文の `[[ページ名]]` は同じプロジェクトの Wiki ページへのリンクになります。まだないページ名なら、その名前で作成画面が開きます
- **ファイル共有**:
  - Cloudflare R2 バックエンドのフォルダ階層管理、一括操作（名前変更／削除／ダウンロード）、最近更新されたファイル＆検索サイドバー
  - ブラウザーでそのまま開くのは画像（PNG・JPEG・GIF・WebP など）、PDF、テキスト、音声、動画だけです。HTML や SVG などはファイルとして保存されます。アップロードされたスクリプトを Tasklog の画面として動かさないためです
  - ファイルとフォルダを選んで、ログインせずに開ける共有リンクを発行できます（有効期限・パスワード・ダウンロード可否を指定。フォルダは発行時点の中身を共有し、無効化・URL 再発行・閲覧回数の確認は管理画面から）
- **GitHub 連携（Git タブ）**:
  - プロジェクトごとに自分の GitHub リポジトリを接続し（複数可）、ファイルブラウザ・コミット履歴・ブランチ・タグ・プルリクエストを閲覧
  - GitHub Webhook（HMAC-SHA256 署名検証、Webhook Secret は必須）により、`TASK-12` の自動コメントリンクと、デフォルトブランチへの push と、デフォルトブランチへマージされた PR にある `fixes TASK-12` での課題自動完了に対応
- **公開 API・CLI・AI エージェント連携**:
  - API キーで呼び出せる REST API（OpenAPI 3.1 の定義と API リファレンスをサーバーが配信）
  - コマンドラインから操作する `tasklog` CLI、AI エージェント向けの MCP サーバー（リモート / 標準入出力）と Agent Skill
- **AI アシスタント**:
  - チャット、課題要約、文章レビュー。送信先は Cloudflare Workers AI か、OpenAI 互換の Chat Completions API のどちらかを組織設定で選びます
  - チャットは、プロジェクトの課題（未完了を優先して 60 件）、Wiki（10 ページ）、今日の日付、直近の会話を読んで答えます。会話はプロジェクトごとに分かれます
- **アカウントとセキュリティ**:
  - 個人 API キー（複数発行、メモ、有効期限、最終利用日時。発行と削除はブラウザーでログインした本人だけ）
  - 2段階認証（TOTP、QR コード、リカバリーコード）、組織による必須化、管理者によるリセット
  - パスワード最小文字数、セッション有効期間、メールでのパスワード再設定、ログイン履歴
  - 新規登録の承認制、インポートしたユーザーの招待リンク
  - ゲストは、参加プロジェクトの中では一般メンバーとして扱います。プロジェクト管理者にはなれません
  - 既定の防御（Hono の `secureHeaders` / CSP / CSRF 検証 / `bodyLimit`、スキャナー探索遮断、認証・公開共有リンクの D1 レート制限）
- **組織管理**:
  - OpenID Connect SSO（認可コードフロー、PKCE、nonce）と SSO の強制、SCIM 2.0 ユーザープロビジョニング、IP 制限（IPv4・IPv6・CIDR）、容量使用状況
  - チーム（プロジェクトの参加ユーザーへ、チームのメンバーをまとめて追加）
  - 監査ログ（認証・設定変更・課題などの操作を、IP アドレス・ブラウザー・地域つきで記録。絞り込みと CSV 出力）
- **メール**:
  - 担当者設定・コメント・メンションの通知、アカウント案内、テスト送信。宛先ドメインの制限と本文の非表示設定
  - 受信メールからの課題登録とコメント追記（プロジェクトのメンバーが登録アドレスから送ったものだけ）

---

## データのインポート・エクスポート

Tasklog は、プロジェクト全体の JSON 入出力、課題 CSV のインポート、および REST API / CLI による一括投入に対応しています。

### 1. プロジェクト JSON のエクスポート・インポート

**プロジェクト設定 → インポート・エクスポート**（または `GET /api/projects/{project}/export/json`）から、プロジェクトのポータブル JSON（`tasklog-export-v1`）を書き出せます。設定、テーマ、機能スイッチ、カスタム属性、完了理由、課題とコメント、変更履歴、関連課題、Wiki、メンバーと権限を出力します。添付ファイルの中身、ドキュメント、共有ファイル、テンプレート、Webhook、Git 連携は含みません。

単体プロジェクト形式（`tasklog-export-v1`）および複数プロジェクト形式（`tasklog-space-export-v1`）の JSON は、同画面または `POST /api/migration/json/import` から取り込めます。

- どのインポートでも、取り込んだ課題について Webhook は送りません。
- 課題の登録者とコメントの投稿者を元のユーザーにできるのは、スペース管理者がインポートしたときだけです。スペース管理者でないユーザーがインポートすると、登録者と投稿者はインポートした本人になります。担当者と参加メンバーは、どちらの場合もユーザーの紐付けに従います。

### 2. 課題 CSV インポート

**プロジェクト設定 → インポート・エクスポート** または `POST /api/projects/{project}/import/csv` から、課題データを既存プロジェクトへ追加取り込みできます。Web UI で CSV ファイルを選択した場合は UTF-8 と Shift_JIS を自動判定して読み込み、API へ直接送る場合は JSON の `csv` フィールドに UTF-8 文字列を渡します。

- 読む列: キー、件名（必須）、詳細、種別、状態、優先度、完了理由、担当者、カテゴリー、マイルストーン、開始日、期限日、予定時間、実績時間、親課題、カスタム属性、開始時刻、期限時刻（日本語・英語の列名に対応）
- 使えなかった値と行、知らない列は結果画面に表示します。

### 3. Backlog からの移行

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
- Backlog API v2 では通常メンバーと制限なしゲストが同じ `roleType: 2` として返るため、新規招待アカウントの既定権限は `guest` です。通常メンバーとして招待する場合は `--invite-role member` を指定してください（いずれかの移行対象プロジェクトで管理者 `roleType: 1` またはプロジェクト管理者であるユーザーは常に `member` として招待され、メールアドレスが一致する既存アカウントは元のアカウント権限を保ちます）。
- Backlog は株式会社ヌーラボの登録商標です。Tasklog は株式会社ヌーラボと提携・関係するものではありません。

### 4. Jooto からの移行

Jooto は 2027 年 7 月 31 日にサービスを終了します。Tasklog が取り込むのは、Jooto が公式に出力するデータ（組織情報のエクスポート ZIP と CSV エクスポート）です。手元の端末で `tasklog import jooto` を実行してファイルを読み、Tasklog へは変換した JSON と添付ファイルだけを送ります。Jooto の 1 プロジェクトが Tasklog の 1 プロジェクトになります。

#### 組織情報のエクスポート ZIP（おすすめ）

Jooto の「組織」→「組織情報のエクスポート」でリクエストします。実行できるのは組織の管理者だけで、ZIP は週末に作られます。

```bash
# ZIP にあるプロジェクトの一覧（通信しない）
tasklog import jooto jooto_export.zip --list-projects

# ZIP の構成を確かめる（データベースの値は表示しない。ファイル名と README の本文はそのまま表示する。通信もしない）
tasklog import jooto jooto_export.zip --inspect

# 件数・警告・ユーザーの結び付け・書き込み行数の見積もりを確かめる（保存も送信もしない）
tasklog import jooto jooto_export.zip -p "サイト改修" --dry-run

# tasklog auth login 済みの環境から直接取り込む（添付ファイルも送る）
tasklog import jooto jooto_export.zip -p "サイト改修" --target-key SITE

# ローカルにポータブル JSON を書き出し、Web UI の「JSONからインポート」で取り込む（添付ファイルは含まない）
tasklog import jooto jooto_export.zip -p "サイト改修" -o site-export.json
```

- 移るもの: プロジェクト、リスト（ボードの列）、タスク、説明、日付と時刻、担当者、ラベル、チェックリスト、コメント、添付ファイル、アーカイブ済みのタスクとリスト、メンバー。
- ZIP を読むには Node.js 22.13 以降が要ります（`node:sqlite` を使うため）。CSV の取り込みと、ほかのコマンドは Node.js 20 で動きます。
- `-p` を繰り返すと複数のプロジェクトを、`--all-projects` で全プロジェクトを取り込みます。アーカイブ済みのプロジェクトは `--include-archived` を付けたときだけ含めます。複数のときの移行先キーは `--project-key "<名前>=<キー>"` で指定します。`--no-attachments` で添付ファイルを除けます。オプションの一覧は `tasklog import jooto --help` で確認できます。
- 添付ファイルは、プロジェクトを作った後で、課題の添付としてファイルごとに送ります。1 ファイル 25MB までです。25MB を超えるものと ZIP に本体が無いものがあると、`--allow-partial` を付けない限り、プロジェクトを作る前に止まります。付けると、それらは送らずに取り込み、ファイル名を実行結果とプロジェクトの Wiki「Home」に書きます。
- 添付ファイルの登録者と日時は、取り込んだ人と時刻になります。コメントに付いていた添付ファイルは課題の添付になり、コメントの本文にファイル名が残ります。
- `-o` で書き出した JSON に添付ファイルは入りません。添付ファイルも移すときは直接取り込みます。
- 1 つのプロジェクトは 1 回の要求で取り込みます。JSON にして 48MB を超えるプロジェクトは、何も送らずに止まります（`--no-comments` でコメントを除くと小さくなります）。
- CLI は 1 つのプロジェクトの中身をまとめてメモリに読みます。ローカルで測った目安として、説明 300 文字・コメント 5 件（各 150 文字）・チェックリストのアイテム 3 つのタスクが 1 万件あるプロジェクトで、JSON は約 47MB、直接の取り込みで CLI は約 540MB を使いました。

#### CSV エクスポート（旧エクスポート・新エクスポート）

Jooto のプロジェクトから出力した CSV も CLI で取り込みます。Web UI から取り込むときは、`-o` で JSON に書き出してから「JSONからインポート」で取り込みます。

```bash
tasklog import jooto 2026-12-08_120000_サイト改修.csv --target-key SITE
```

旧エクスポート CSV は 1 ファイル、新エクスポート CSV はタスクの CSV とコメントの CSV を一緒に指定します。CSV に無いものは移りません。日時は `--timezone`（既定は `Asia/Tokyo`）の日付と時刻として取り込みます。

| 移らないもの                                 | 旧エクスポート CSV                         | 新エクスポート CSV |
| -------------------------------------------- | ------------------------------------------ | ------------------ |
| ステータス（未着手・進行中など）             | 移らない                                   | 移る               |
| 添付ファイル                                 | 移らない                                   | 移らない           |
| チェックリストのアイテムの完了・担当者・日付 | 移らない                                   | 移る               |
| コメントの日時                               | 移らない（取り込んだ時刻を出現順に入れる） | 移る               |
| アーカイブ済みのタスクとリスト               | 移らない                                   | 移らない           |

#### 対応表

| Jooto                  | Tasklog                                                                            |
| ---------------------- | ---------------------------------------------------------------------------------- |
| リスト                 | 状態（同じ名前・同じ順でボードの列になる）                                         |
| ラベル                 | カテゴリー（複数のまま。`優先度:高` / `優先度:中` / `優先度:低` は優先度にもなる） |
| ステータス             | カスタム属性「Jooto ステータス」                                                   |
| 開始・締切の時刻       | 開始日・期限日とその時刻（課題とチェックリストのアイテム）                         |
| チェックリスト         | 課題のチェックリスト                                                               |
| アーカイブ済みのタスク | 状態「アーカイブ」（ボードに表示しない）とカスタム属性「元のリスト」               |

「完了」「完了済み」などの名前のリストと、自動ステータスが「完了」「中止」のリストは、完了扱いの状態になります。違うときは `--closed-list` / `--open-list` で変えられます。

#### 注意

- スペース管理者で取り込んでください。課題の登録者とコメントの投稿者を元のユーザーにできるのは、スペース管理者が取り込んだときだけです。ほかの人が取り込むと、投稿者は取り込んだ本人になり、本文の先頭に Jooto での投稿者名が入ります。
- Jooto のユーザーは、同じメールアドレスの Tasklog ユーザーに結び付きます。CSV のようにメールアドレスが無いときは、スペース管理者の取り込みに限り、同じ表示名の有効なユーザーが 1 人だけなら CLI が結び付けます（同名が複数いる、または停止中・承認待ちのときは結び付けません）。結び付けは `--dry-run` で確かめ、`--user-map` で変えられます。
- Jooto の閲覧者は、既定では招待しません（`--include-viewers` でゲストとして招待します）。
- 同じ端末で同じコマンドをもう一度実行すると、取り込み済みのプロジェクトは飛ばし、添付ファイルは続きから送ります。記録は `~/.config/tasklog/imports/` にあります。別の端末からもう一度送ると、プロジェクトが重複します。
- 直接取り込むと、Wiki「Home」の最後に移行 ID を 1 行書きます（`-o` で書き出す JSON には入りません）。送信の応答が届かなかったときは、同じコマンドをもう一度実行すると、この ID で前回作られたプロジェクトを探して続けます。見つからないときは、スペース管理者でも何も送らずに止まります。前回の送信がまだ処理中でないことと Tasklog のプロジェクトを確かめてから、`--resend` を付けて実行します。
- 別のプロジェクトとしてもう一度作るときは、`--target-key` で別のキーを指定します。取り込み直すときは、Tasklog のプロジェクトを削除してから実行します。
- Cloudflare Workers の Free プランでは、1 日に書き込める行数に上限があります。1 つのプロジェクトは 1 回の要求で取り込むので、途中から続けられません。`--dry-run` の見積もりが 1 日の上限を超えるプロジェクトは、Free プランでは取り込めません。
- ZIP には組織の全メンバーの氏名とメールアドレスが入っています。取り扱いに注意してください。

### 5. REST API / `tasklog` CLI を用いた投入

外部ツールや独自スクリプトからの一括登録には、[REST API](#rest-api) または [`tasklog` CLI](#tasklog-cli) を利用できます。

---

## API・CLI・AI エージェント連携

REST API、`tasklog` CLI、MCP サーバーは、すべて同じ API 定義（`spec/operations.ts`）から作られています。認証にはユーザーごとの API キー（`pk_...`）を使います。API キーは画面右上のメニュー **個人設定・APIキー** で確認できます。

### REST API

画面が使っている API を、そのまま外部のプログラムから呼び出せます。

| URL                 | 内容                                          |
| ------------------- | --------------------------------------------- |
| `/api/docs`         | API リファレンス（認証不要）                  |
| `/api/openapi.json` | OpenAPI 3.1 の定義（認証不要）                |
| `/api/mcp`          | MCP サーバー（Streamable HTTP、API キー必須） |

API キーは `X-API-Key: pk_...` ヘッダー、`Authorization: Bearer pk_...` ヘッダー、または `?apiKey=pk_...`で送ります。

```bash
curl -H "X-API-Key: $TASKLOG_API_KEY" "https://<your-tasklog-domain>/api/projects/TASK/issues?statusId=not_closed"

curl -X POST -H "X-API-Key: $TASKLOG_API_KEY" -H "Content-Type: application/json" \
  -d '{"summary": "API から登録した課題"}' "https://<your-tasklog-domain>/api/projects/TASK/issues"
```

### tasklog CLI

依存パッケージのない Node.js（20 以降）製のコマンドです。npm の [`tasklog-cli`](https://www.npmjs.com/package/tasklog-cli) から入れます。

```bash
npm install -g tasklog-cli   # tasklog コマンドとして登録（npx tasklog-cli でも実行できます）

tasklog auth login --url https://<your-tasklog-domain>   # ブラウザで許可すると API キーを発行して保存（~/.config/tasklog/config.json）
```

リポジトリからビルドする場合は、`bun run build:cli` で `cli/dist/tasklog.mjs` を生成し、`npm install -g ./cli` で登録します（Releases に添付した `tasklog.mjs` も使えます）。

- `tasklog auth login` はブラウザを開き、ターミナルと同じ確認コードが表示された画面で「この CLI を許可」を押すと、有効期限つきの API キーを発行して保存します。SSH 先などでは、表示された URL を手元のブラウザで開いて許可します。ブラウザでのログインに対応していない Tasklog では、今までどおり API キーを入力します。
- API キーを自分で用意する場合は `tasklog auth login --url <URL> --with-token < key.txt` で標準入力から渡します。端末以外から実行するときは `--with-token` が必要です。

`tasklog auth login` の代わりに、環境変数 `TASKLOG_URL` / `TASKLOG_API_KEY` / `TASKLOG_PROJECT` でも設定できます（CI や AI エージェント向け。環境変数が優先されます）。

```bash
tasklog issue list -p TASK --status 未対応,処理中 --assignee me
tasklog issue create -p TASK --summary "ログインできない" --issue-type バグ --priority 高 --assignee me
tasklog issue comment TASK-12 --body "対応しました" --status 完了 --resolution 対応済み
tasklog issue view TASK-12 --json
tasklog wiki edit -p TASK "設計/認証" --content - < auth.md
tasklog repo list -p TASK
tasklog file share -p TASK 12,15 --label "納品物"          # ファイルの共有リンクを発行して URL を表示
tasklog api /api/projects/TASK/templates                   # 専用コマンドのない API も呼び出せる
```

- 状態・種別・カテゴリー・マイルストーン・優先度・担当者は、ID のほか名前で指定できます。
- `--json` で JSON、`--fields a,b` で必要な項目だけを出力します。削除など元に戻せない操作には `--yes` が必要です。
- コマンドの一覧は `tasklog --help`、引数とオプションは `tasklog <コマンド> --help` で確認できます。

### MCP サーバー

AI エージェントから Tasklog を操作するための [Model Context Protocol](https://modelcontextprotocol.io/) サーバーです。課題・Wiki・ドキュメント・GitHub 連携などのツールを提供し、CLI と同じく名前での指定に対応しています。

Tasklog のサーバー自身が `/api/mcp` で提供しているので、インストールは不要です（Streamable HTTP、API キーを Bearer トークンとして送ります）。

```bash
claude mcp add --transport http tasklog https://<your-tasklog-domain>/api/mcp \
  --header "Authorization: Bearer $TASKLOG_API_KEY"
```

標準入出力で接続するクライアントでは、CLI の `tasklog mcp` を使います。

```json
{
  "mcpServers": {
    "tasklog": {
      "command": "tasklog",
      "args": ["mcp"],
      "env": { "TASKLOG_URL": "https://<your-tasklog-domain>", "TASKLOG_API_KEY": "pk_..." }
    }
  }
}
```

- ツールセット（`issue` / `project` / `wiki` / `document` / `file` / `git` / `space` / `notification` / `auth`）を絞るには、URL に `?toolsets=issue,wiki`、または `tasklog mcp --toolsets issue,wiki` を指定します。
- 読み取り専用にするには、URL に `?readOnly=1`、または `tasklog mcp --read-only` を指定します。
- ツールは API キーの持ち主として実行されます。

### Agent Skill

`skills/using-tasklog/SKILL.md` は、AI エージェントが `tasklog` CLI を使うための手順書（Agent Skill）です。Claude Code では `.claude/skills/using-tasklog/` にコピーすると使えます。

```bash
npx skills add natsumeaurlia/tasklog --skill using-tasklog
```

---

## ローカル起動・開発

[Bun](https://bun.com) 1.4 以降と Node.js `^24.22.0` または `>=26.12.0`（Void の要件）で開発サーバーを起動できます。D1・R2 は Void がローカルに再現し、`db/migrations/` のマイグレーションは起動時に自動適用されます。

```bash
bun install
bun run dev        # http://localhost:8787 でクリーン起動（初回アクセス時に初期管理者を作成）
# サンプルデータ付きで試したい場合（データが空のときだけ投入）:
bun run dev:seed
```

テスト・型チェック・リント・整形・本番ビルド:

```bash
bun test           # API・ビルド成果物・メール・シード・リントルールのテスト（開発サーバーを一時DBで自動起動）
bun check          # サーバー / フロントエンドの型チェック
bun lint           # oxlint（型情報を使うルールと lint/ の独自ルール）
bun fmt            # 整形（確認だけなら bun fmt --check）
bun run build      # 本番ビルド（bun run preview でビルド結果を確認）
bun run build:cli  # tasklog CLI を 1 ファイルにビルド（開発中は bun run cli -- issue list のように直接実行できる）
```

### リントの独自ルール

`lint/plugin.ts` が oxlint のプラグインとして次のルールを提供します。各ルールの通る例と通らない例は `lint/cases.ts` にあり、`bun test` が検証します。

| ルール                           | 通さないもの                                                                |
| -------------------------------- | --------------------------------------------------------------------------- |
| `tasklog/no-silent-catch`        | エラーを記録も再送出もせずに握りつぶす `catch`                              |
| `tasklog/require-route-auth`     | 認証ガードを通らない API ハンドラー（公開ルートは `.oxlintrc.json` に列挙） |
| `tasklog/use-route-guard`        | `requireProject` / `requireIssue` を使わずに URL のキーから直接引く処理     |
| `tasklog/no-repeated-statements` | 同じファイル内で繰り返される 5 文以上の並び                                 |
| `tasklog/no-history-comments`    | 過去の実装や移行の経緯を語るコメント                                        |
| `tasklog/no-emoji-or-em-dash`    | 絵文字と全角ダッシュ                                                        |
| `tasklog/no-feature-flag-env`    | 機能の切り替えに使う環境変数                                                |
| `tasklog/no-unused-env`          | 定義されているのにどこからも読まれない環境変数                              |

### CI

`.github/workflows/ci.yml` が、プルリクエストと main への push で `bun lint`・`bun fmt --check`・`bun check`・ビルド・`bun test` を並列に実行します。

- テストは 2 シャードに分かれ、main で記録したファイルごとの実行時間が均等になるように振り分けます。
- プルリクエストでは、変更が import の追跡だけで影響を判定できるファイル（`tests/unit/`、`scripts/`、ドキュメント、`.oxlintrc.json`）に収まるときに限り、`bun test --changed` で影響するテストだけを実行します。それ以外の変更では全テストを実行します。
- `tests/api` と `tests/build` は、テストプロセスごとに開発サーバーと本番ビルドを 1 回だけ用意して共有します（`tests/helpers/server.ts`）。
- セキュリティ自動監査として、CodeQL（`.github/workflows/codeql.yml`）、Dependency Review（`.github/workflows/dependency-review.yml`）、OpenSSF Scorecard（`.github/workflows/scorecard.yml`）、および Dependabot（`.github/dependabot.yml`）を実行します。

### リリース

`.github/workflows/release.yml` が main への push ごとに [Release Please](https://github.com/googleapis/release-please) を実行します。

- main のコミットメッセージ（`feat:`・`fix:`・`perf:` などの Conventional Commits）から、次の版番号と `CHANGELOG.md` を書いたリリース用プルリクエストを作り、更新し続けます。`feat:` は 2 つ目、`fix:` と `perf:` は 3 つ目の数字を上げ、`feat!:` のような破壊的変更は 1 つ目の数字を上げます。
- リリース用プルリクエストをマージすると、タグ `vX.Y.Z` と GitHub のリリースができます。リリースには CLI の `tasklog.mjs`、本番ビルドアーカイブ `tasklog-dist-vX.Y.Z.tar.gz`、および `SHA256SUMS.txt` を添付し、`actions/attest-build-provenance` でビルド来歴証明（GitHub Artifact Attestations）を付与します。
- リポジトリ変数 `NPM_PUBLISH` が `true` のときは、同じリリースで CLI を npm に `tasklog-cli` として公開します。公開するのは、リリースに添付した `tasklog.mjs` と同じファイルです。npm の [Trusted Publishing](https://docs.npmjs.com/trusted-publishers)（OIDC）を使うので、トークンは保存しません。
- 版番号は `package.json` と `cli/package.json` で揃えます。
- main へのマージは squash だけなので、プルリクエストのタイトルがそのまま main のコミットメッセージになります。タイトルは Conventional Commits の形式で書きます。
- リリース用プルリクエストは GitHub Actions の標準の権限で作られるため、GitHub は CI を起動しません。変更は `CHANGELOG.md` と版番号だけなので、リポジトリ管理者が必須チェックを回避してマージします。

リリースから取得した成果物は `gh attestation verify` と `SHA256SUMS.txt` で出所と完全性を検証できます。

```bash
gh attestation verify tasklog.mjs --repo natsumeaurlia/Tasklog
sha256sum -c SHA256SUMS.txt
```

### ディレクトリ構成

| パス                           | 役割                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `routes/api/**`                | API エンドポイント（ファイルパスが URL に対応する Void のファイルベースルーティング）  |
| `middleware/00.security.ts`    | 共通エッジ防御（Hono `secureHeaders` / CSP / CSRF / `bodyLimit` / スキャナー探索遮断） |
| `middleware/01.api.ts`         | API 共通処理（IP 制限・認証・2段階認証の必須化・監査ログ・エラー整形）                 |
| `server/`                      | ルートから使う共通ロジックと型                                                         |
| `spec/`                        | API 定義（OpenAPI・API リファレンス・CLI・MCP ツールの元になるカタログ）               |
| `cli/`                         | `tasklog` CLI（標準入出力の MCP サーバーを含む）                                       |
| `skills/`                      | AI エージェント向けの Agent Skill                                                      |
| `email/`                       | 受信メールからの課題登録・コメント追記（`issues+<KEY>@…` 宛て）                        |
| `crons/`                       | Cloudflare Cron Triggers で動く定期ジョブ（繰り返しタスクの自動起票など）              |
| `db/migrations/`, `db/seed.ts` | D1 マイグレーションとサンプルデータ                                                    |
| `index.html`, `src/`           | フロントエンド（SPA）                                                                  |
| `env.ts`, `void.config.ts`     | 環境変数の定義、Worker・Cloudflare の設定                                              |

### 環境変数

ローカルの秘密値はプロジェクト直下の `.env` に書きます（キーは `env.ts` に定義、すべて任意）。Void は `.env` 以外の env ファイル（`.env.*`、`.dev.vars`、`.dev.vars.*`）が直下にあると起動しません。

```bash
# .env
GITHUB_TOKEN=...
GITHUB_WEBHOOK_SECRET=...
RESEND_API_KEY=...
APP_URL=https://tasklog.example.com
```

`APP_URL` は、ブラウザーのリクエストなしで発火する Webhook（受信メールで登録した課題など）のリンクを絶対 URL にするときだけ使います。メール本文のリンクはリクエストの origin から作るので、`APP_URL` は要りません。メールの送信元は `.env` ではなく [メール送信の設定](#メール送信の設定) で決めます。

開発サーバーが送ったメールは外に出ず、`http://localhost:8787/__void/inbox/` で読めます。

---

## Cloudflare Workers へのデプロイ（月額 $5 / Free プラン）

`void deploy` が、ビルド → 利用リソース（D1・R2・Workers AI）の検出とバインディング作成 → マイグレーション適用 → Workers デプロイまでを1コマンドで実行します。

```bash
# 1. 初回のみ Cloudflare にログイン
bunx void cloudflare login

# 2. デプロイ前検証（ビルドのみ・リモート変更なし）
bun run deploy:dry-run

# 3. 本番デプロイ（自分の Cloudflare アカウントへ）
bun run deploy
```

本番のシークレット（任意。GitHub プライベートリポジトリ連携など）:

```bash
bunx void secret put GITHUB_TOKEN
bunx void secret put GITHUB_WEBHOOK_SECRET
bunx void secret put RESEND_API_KEY
bunx void secret put APP_URL
```

Void がリソース ID を記録した `void.lock.json` が生成された場合はコミットしてください。

### `bun run deploy` で運用中の場合

- `npx tasklog-cli@latest deploy` で更新でき、シークレットとダッシュボードで追加した変数は残ります（`WORKERS_AI_MODEL` は同梱の値に戻ります）。
- `email.from` や AI Search などビルドにないバインディングがあると、`tasklog-cli` は Worker を更新せずに止まります。その場合は `bun run deploy` を使います。
- `tasklog-cli` で更新後に `bun run deploy` へ戻すときは、`void.config.ts` の `cloudflare` に `routes`（カスタムドメインとルート、なければ `[]`）・`workers_dev`・`preview_urls` を書きます（ないと Void が止めます）。

### 新しい版への更新

変更点は GitHub の [Releases](https://github.com/natsumeaurlia/Tasklog/releases) か `CHANGELOG.md` で確認します。新しいリリースのタグを取り込んでからデプロイします。D1 のマイグレーションは `bun run deploy` が適用します。

```bash
git fetch --tags
git merge vX.Y.Z
bun install
bun run deploy:dry-run
bun run deploy
```

#### 2.0.0 より前にクローンした場合

2.0.0 で git の履歴を書き換えたため、2.0.0 より前にクローンした作業コピーでは新しいタグを `git merge` で取り込めません。リポジトリをクローンし直したうえで、次の設定をしてから `bun install` と `bun run deploy` を実行します。

1. `void.config.ts` の `cloudflare.name` に、これまで使っていた Worker の名前を設定します。
2. 既存の D1 と R2 を使うため、`void.config.ts` の `cloudflare` 内のコメントにある `d1_databases` と `r2_buckets` の書き方で指定します。指定しないと `bun run deploy` が新しく作成します。

### メール送信の設定

メールを送れないデプロイでも Tasklog は動きます。その間、組織設定の **メールセキュリティ設定** は「未設定」と表示し、ログイン画面はパスワード再設定のリンクを出しません。送信経路は次の 3 つです。

**Cloudflare Email を `void deploy` で設定する（推奨）**

1. `void.config.ts` の `email.from` に、自分の Cloudflare ゾーンかそのサブドメインのアドレスを書きます。
   ```ts
   email: { from: 'Tasklog <noreply@mail.example.com>' },
   ```
2. `bun run deploy` を実行し、表示されるメール設定のチェックリストに同意します。Void が `SEND_EMAIL` バインディングと送信元を `void.lock.json` に書くので、コミットします。
3. 任意の宛先へ送るには、Workers Paid プランで `bunx void email setup --platform cloudflare` を実行します。ドメインを Email Sending に登録し、DNS レコード（MX、SPF、DKIM、DMARC）を追加するコマンドです。Free プランで届くのは、Email Routing で認証済みの宛先だけです。
4. `bunx void email status --platform cloudflare` で状態を確認します。

**`vite build` の成果物を自分でデプロイする**

`email.from` から送信元を作るのは `void deploy` と開発サーバーだけです。ビルドだけを使う場合は、バインディングと送信元を `void.config.ts` に直接書きます。Email Sending へのドメイン登録は別に必要です。

```ts
worker: {
	vars: { __VOID_EMAIL_FROM: 'Tasklog <noreply@mail.example.com>' },
},
cloudflare: {
	send_email: [{ name: 'SEND_EMAIL' }],
},
```

**Resend を使う**

組織設定の **メールセキュリティ設定** で送信プロバイダーを Resend にし、API キーと、Resend で認証済みのドメインの送信元アドレスを入力します。API キーは `RESEND_API_KEY` でも渡せます。両方あるときは画面の値を使います。

どの経路でも、同じ画面の **テストメール送信** で確認できます。

**受信メール**

`issues+<プロジェクトキー>@<受信ドメイン>` 宛てのメールは、そのプロジェクトの課題になります。件名に同じプロジェクトの課題キー（`TASK-12`）があれば、その課題のコメントになります。受け付けるのは、差出人のアドレスがそのプロジェクトのメンバー（またはスペース管理者）の登録アドレスと一致するメールだけです。

### セキュリティ多層防御と自動監査

1. **Worker 内蔵防御（設定不要・`workers.dev` と Free プランで常時有効）**
   - Hono 標準の `secureHeaders`（`script-src 'self'` の厳格 CSP・`X-Frame-Options: DENY`・`nosniff`・`Permissions-Policy`・HTTPS 時 HSTS）、`csrf`（クロスサイト送信の拒否）、`bodyLimit`（通常 API 2MB / アップロード・移行 50MB）
   - `/.env`・`/.git`・`/wp-*`・パストラバーサル等のスキャナー探索を D1 に触れず 404 で即遮断
   - ログイン失敗（15分あたり IP 30回・アカウント 10回）、新規登録、パスワード再設定、公開共有リンクへのアクセスを D1 でレート制限（期限切れレコードは毎時 Cron で自動掃除）
2. **Cloudflare WAF（独自ドメイン運用向け・任意）**
   - 独自ドメインで運用する場合は、Cloudflare ダッシュボードから Free プランの WAF Custom Rules / Rate Limiting Rules を追加すると Worker 到達前にエッジ遮断できます（外部トークンを渡す独自スクリプトは同梱していません）。
3. **GitHub 自動セキュリティ監査**
   - 独自 oxlint セキュリティルール（`require-route-auth` / `use-route-guard` / `no-silent-catch`）、CodeQL、Dependency Review、OpenSSF Scorecard、Dependabot、リリース成果物の GitHub Artifact Attestations を常時実行しています。

### Cloudflare 運用コスト目安

| サービス                | Free プラン            | Workers Paid ($5/月)                      |
| ----------------------- | ---------------------- | ----------------------------------------- |
| Workers                 | 10万リクエスト/日      | 1,000万リクエスト/月                      |
| D1 (SQLite)             | 500万行読取/日・5GB    | 250億行読取/月・5,000万行書込/月          |
| R2 (添付・共有ファイル) | 10GB・転送料 $0        | 10GB 無料・以降 $0.015/GB・転送料 $0      |
| Workers AI (`env.AI`)   | 10,000 Neurons/日 無料 | 従量課金（外部 OpenAI 互換 API も利用可） |

---

## GitHub 連携セットアップ

リポジトリはプロジェクトごとに連携します。1 つのプロジェクトに複数のリポジトリを連携できます。

1. Tasklog のプロジェクト画面から **Git → + GitHubリポジトリを連携** をクリックし、`owner/repo`、Webhook Secret、（プライベートリポジトリの場合）GitHub Personal Access Token を登録
2. GitHub リポジトリの **Settings → Webhooks → Add webhook** を設定:
   - **Payload URL**: `https://<your-tasklog-domain>/api/webhooks/github`
   - **Content type**: `application/json`
   - **Secret**: Tasklog 側で登録した Webhook Secret（必須。署名がどの連携の Secret とも一致しない Webhook は 401 で拒否します）
   - **Events**: `Pushes`, `Pull requests`
3. コミットメッセージや PR タイトルに `TASK-12` で自動リンク。デフォルトブランチへの push と、デフォルトブランチへマージされた PR にある `fixes TASK-12` / `closes TASK-12` で自動完了。

Webhook Secret は連携ごとに登録します。同じリポジトリを複数のプロジェクトが連携している場合、Webhook は署名が Secret と一致した連携にだけ届きます。

Secret を省略できるのは、`GITHUB_WEBHOOK_SECRET` を設定した環境で、スペース管理者が連携を登録するときだけです。その連携は `GITHUB_WEBHOOK_SECRET` で署名された Webhook を受け取ります。

スペース共通の GitHub トークン（スペース設定で登録したトークン、または `GITHUB_TOKEN`）も、スペース管理者が登録した連携だけが使います。プロジェクト管理者が登録した連携は、その連携に登録したトークンと Secret だけを使います。プロジェクト管理者は任意のリポジトリ名を指定できるため、スペース共通の認証情報を渡すと、権限のないリポジトリを読めるからです。

---

## 既知の制限

- **SAML には対応していません。** SSO は OpenID Connect だけです。ID トークンは、トークンエンドポイントから TLS で直接受け取ったものだけを使い、iss・aud・nonce・有効期限・`email_verified` を検証します。署名は検証しません（OpenID Connect Core 3.1.3.7 が認める方法です）。
- **SSO はユーザーを作りません。** IdP が確認したメールアドレスと同じアドレスの、有効なアカウントだけがログインできます。ユーザーは管理者が追加するか、SCIM で作成します。
- **受信メールは、差出人アドレスをメール基盤の検証結果のまま信用します。** 差出人を偽装できる経路で受信ドメインを運用しないでください。

連携後の設定（表示名、デフォルトブランチ、トークン、Webhook Secret、自動完了の有効・無効）は、Git タブの **連携設定** から変更できます。CLI では `tasklog repo add -p TASK owner/repo` / `tasklog repo edit -p TASK <ID> --default-branch main`、API では `PATCH /api/projects/{project}/git/repos/{repo}` です。トークンと Secret は保存後に画面や API へ返されません。

---

## メンテナンスについて

Tasklog は1人のメンテナが空いた時間に細く長く保守しています。不具合の報告は GitHub の Issues で受け付けています。返信や対応には時間がかかることがあります。

---

## ライセンス

MIT License
