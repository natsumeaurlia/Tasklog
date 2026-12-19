# Cloudflare Workers へのデプロイ

## CLI からインストール・更新

リポジトリの clone やビルドなしで、[`tasklog-cli`](https://www.npmjs.com/package/tasklog-cli) から Cloudflare へデプロイできます。Node.js 22 以降が必要です（macOS・Linux 対応、Windows は WSL）。

```bash
# 初回のみ（CI では CLOUDFLARE_API_TOKEN を設定）
npx wrangler login

# tasklog の Worker と D1・R2 を作成してデプロイ
npx tasklog-cli@latest deploy
```

初回の対話実行では、デプロイが終わると次のように表示されます。

```text
url : https://tasklog.example.workers.dev
token : <初回登録用トークン>
```

`url` を開き、画面の「セットアップトークン」欄に `token` の値を入力して、最初の管理者を登録します。CLI が自動生成した [`SETUP_TOKEN`](#環境変数) は公開時から Worker に設定され、端末には一度だけ表示されます。

- `--yes` または CI では値を出力せず、CLI 設定ディレクトリの `setup/` に所有者だけが読めるファイルを作り、`token file` に保存先を表示します。管理者登録後にファイルを削除してください。使い捨ての実行環境では事前に環境変数 `SETUP_TOKEN` を指定すると、その値を使い、表示も保存もしません。
- 再デプロイや途中からの再開では再発行しません。登録前に紛失したら `npx wrangler secret put SETUP_TOKEN --name tasklog`（`--name` は実際の Worker 名）で新しい値に変更してください。
- 署名付きの公式版では初回配備時に [ワンクリック更新](updates.md) を選べます。更新専用 Worker が動くので、利用者の GitHub アカウントや CI の設定は不要です。
- 手動更新も同じコマンドです。いまの D1・R2 のままマイグレーションを適用し、`workers.dev`・カスタムドメイン・ルート・cron は変えません。
- 版固定は `npx tasklog-cli@<版> deploy`、名前変更は `--name`、確認省略は `--yes` を使います。旧版の CLI がバインディングを認識できない場合は、[手動で戻す手順](updates.md#手動で配備し直したとき)を確認してください。
- 失敗したら原因を直して再実行します。

## 環境変数

ローカルの秘密値はプロジェクト直下の `.env` に書きます（キーは `env.ts` に定義、すべて任意）。Void は `.env` 以外の env ファイル（`.env.*`、`.dev.vars`、`.dev.vars.*`）が直下にあると起動しません。

```bash
# .env
GITHUB_TOKEN=...
GITHUB_WEBHOOK_SECRET=...
RESEND_API_KEY=...
APP_URL=https://tasklog.example.com
SETUP_TOKEN=...
```

`SETUP_TOKEN` を設定すると、ユーザーがまだいないときの最初の登録（スペース管理者になるアカウント）で、この値の入力を求めます。公開した直後に第三者が先に管理者になるのを防ぐため、本番では設定してください。2人目以降の登録には使いません。

`APP_URL` は、ブラウザーのリクエストなしで発火する Webhook（受信メールで登録した課題など）のリンクを絶対 URL にするときだけ使います。メール本文のリンクはリクエストの origin から作るので、`APP_URL` は要りません。メールの送信元は `.env` ではなく [メール送信の設定](#メール送信の設定) で決めます。

開発サーバーが送ったメールは外に出ず、`http://localhost:8787/__void/inbox/` で読めます。

## bun run deploy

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
bunx void secret put SETUP_TOKEN
```

Void がリソース ID を記録した `void.lock.json` が生成された場合はコミットしてください。

### `bun run deploy` で運用中の場合

- `npx tasklog-cli@latest deploy` で更新でき、シークレットとダッシュボードで追加した変数は残ります（`WORKERS_AI_MODEL` は同梱の値に戻ります。組織設定でモデルを明示した場合は、その設定が優先されます）。
- `email.from` や AI Search などビルドにないバインディングがあると、`tasklog-cli` は Worker を更新せずに止まります。その場合は `bun run deploy` を使います。
- `tasklog-cli` で更新後に `bun run deploy` へ戻すときは、`void.config.ts` の `cloudflare` に `routes`（カスタムドメインとルート、なければ `[]`）・`workers_dev`・`preview_urls` を書きます（ないと Void が止めます）。

## 新しい版への更新

現在の版はプロジェクトのサイドバー下部に表示されます。公式の npm 配布版は、運用者が [ワンクリック更新](updates.md) を設定すると、指定された管理者だけが互換性を確認済みの新しい版を適用できます。初期状態での外部への更新チェックはありません。

ワンクリック更新を利用中に手動配備した場合、配備した署名付き公式版と同じ版の `npx tasklog-cli@<版> update --name <Worker 名>` で再設定してください。ソースからのビルドや署名情報のない版では再設定できません。

変更点は GitHub の [Releases](https://github.com/natsumeaurlia/Tasklog/releases) か `CHANGELOG.md` で確認します。新しいリリースのタグを取り込んでからデプロイします。D1 のマイグレーションは `bun run deploy` が適用します。

```bash
git fetch --tags
git merge vX.Y.Z
bun install
bun run deploy:dry-run
bun run deploy
```

### 2.0.0 より前にクローンした場合

2.0.0 で git の履歴を書き換えたため、2.0.0 より前にクローンした作業コピーでは新しいタグを `git merge` で取り込めません。リポジトリをクローンし直したうえで、次の設定をしてから `bun install` と `bun run deploy` を実行します。

1. `void.config.ts` の `cloudflare.name` に、これまで使っていた Worker の名前を設定します。
2. 既存の D1 と R2 を使うため、`void.config.ts` の `cloudflare` 内のコメントにある `d1_databases` と `r2_buckets` の書き方で指定します。指定しないと `bun run deploy` が新しく作成します。

## メール送信の設定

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

## 共有メモリと Tasklog Brain

共有メモリは、次の担当や AI が引けるように残す短い記録です。課題の「次回に引き継ぐ」、Wiki の「メモリに残す」、プロジェクトの「Tasklog Brain」から登録します。本文・版・出典・公開範囲は D1 が持ち、追加の設定がなくても D1 の全文検索で動きます。

Tasklog Brain は、Wiki・完了した課題・ドキュメントの変更から出典つきの知識を育て、検索・参照・Skills の利用をまとめて見せる機能です。画面はプロジェクトの「Tasklog Brain」と、スペースの「Tasklog Brain」（`/brain`）です。初期状態ではすべてオフで、既存の動作は変わりません。

### 取り込み

- **Tasklog Brain → 設定**（`/brain?tab=settings`、管理者のみ。組織設定の「共有範囲・記憶の確認」からも開けます）で「取り込む」をオンにし、プロジェクトごとに完了した課題・Wiki・ドキュメントの扱いを選びます。「候補として」は人が承認するまで検索に使いません。「確定として」は管理者が信頼した出典の内容をそのまま承認済みにします。AI の推測、矛盾、指示のような文、個人情報の確認が必要な文は、この設定でも候補になります。
- 取り込みは D1 のトリガーが変更を列（`brain_queue`）に入れ、既存の 5 分ごとの cron（`crons/mcp-events.ts`、`*/5 * * * *`）が少しずつ処理します。リクエストの応答は重くなりません。1 回の処理は最大 15 件で、20 秒を過ぎると次のジョブを開始しません（開始済みのジョブは中断せず、残り時間の中で外部複製の削除も実行します）。
- 既存のデータは「既存を取り込む」（`POST /api/brain/backfill`）で、プロジェクトと種類を選んで 500 件ずつ列に入れます（`has_more` が `true` のときは `after_id` に `next_after_id` を渡して続きを実行できます）。
- 元の Wiki や課題が変わると知識の版が上がり、古い版は検索に出なくなります。元が削除されると知識も削除し、社内限定になると知識も社内限定に移ります。元の資料が見えなくなった読み手には、列の処理を待たずに検索・一覧・グラフから外します。
- 課題は完了したものだけを取り込み、社内限定のコメントは使いません。個人の会話や AI との会話の記録は取り込みません。

### 外部サービス（任意・同意が必要）

| バインディング | 用途                                                                | 設定                                                                            |
| -------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `AI`（既存）   | `@cf/google/gemma-4-26b-a4b-it` で知識の候補と Skill の下書きを作る | 既定でつながっている                                                            |
| `VECTORIZE`    | `@cf/google/embeddinggemma-2`（768 次元）で意味検索する             | 768 次元・cosine のインデックスを作り、`void.config.ts` の `vectorize` でつなぐ |
| `AGENT_MEMORY` | 共有範囲ごとのプロファイルに承認済みの知識を保存し、検索に使う      | `void.config.ts` の `agent_memory` でつなぐ                                     |
| `AI_SEARCH`    | これまでどおりの任意の検索                                          | 下の「AI Search」を参照                                                         |

```bash
npx wrangler vectorize create tasklog-brain --dimensions=768 --metric=cosine
```

- `VECTORIZE` と `AGENT_MEMORY` は公式 CLI（`npx tasklog-cli deploy`）のビルドに含まれません。つなげるのは、リポジトリの作業コピーで `void.config.ts` に書いて `bun run deploy` で配備する場合だけです。つないだ Worker を `tasklog-cli` で更新しようとすると、AI Search と同じくバインディングが外れるため止まります。つながっていなければ、設定画面に「未接続」と表示され、D1 の検索だけで動きます。

- どの外部サービス（Workers AI・Vectorize・Agent Memory・共有メモリ向けの AI Search・AI チャットへの共有メモリ挿入）も、管理者が送信内容と費用への同意（設定画面のチェック、API では `consent: true`）をしてから有効になります。同意した人と日時は残り、監査ログにも記録します。
- 送信データの範囲は用途で分かれます。Vectorize・Agent Memory・R2 への同期と検索は承認済みの知識だけが対象です。一方、取り込み対象（Wiki・完了した課題・ドキュメント）から AI で候補を自動抽出する設定（`ai_enabled`）を有効にしている場合は、個人情報・秘密値の検査で保留（`held`）にならなかった伏字処理済みの原文を、個別の承認前に Gemma へ送って候補を作ります。
- 送るのは、個人情報・顧客識別子・秘密値を除いた文だけです。判断できない文（`held`）は送らず、検索は D1 だけで答えます。
- 1 日の呼び出し回数とトークンの上限（既定 200 回・200,000 トークン）は呼び出し前に枠を確保して超過を防ぎ、上限に達するとその日は外部サービスを使わず D1 で答えます。Workers AI が無料枠の終了（3036）や有料プランが必要なモデル（5035）を返したときは、翌日（UTC）まで自動で止めます。設定画面からすぐ止める・再開することもできます。
- サービスをオフにする、同意を取り消す、知識が失効・置換・削除されると、Vectorize・Agent Memory・自動取り込み由来の R2 複製を削除の列に入れ、失敗しても間隔を空けて最大 10 回まで再試行します。外部書き込みの前に削除予定を記録し、書き込み完了時に同意の世代を再確認するため、同意取り消しと重なった同期でも孤立した複製を残しません。
- Agent Memory と Vectorize の答えは候補の ID としてだけ使い、本文・権限・期限は毎回 D1 で確かめます。Agent Memory の回答文や要約は使いません。

### AI Search

- `void.config.ts` の `ai_search` で `AI_SEARCH` をつなぐと、承認済みメモリを R2 の `memories/<共有範囲>/` に書き出し、AI Search の結果を候補として使います。インスタンスは R2 バケットを索引にし、オブジェクトのカスタムメタデータ `scope` で絞り込めるようにします。AI Search の結果はオブジェクトのキーだけを候補として使い、本文・権限・期限はその都度 D1 で確かめます。`scope` を返さない構成では AI Search の結果を捨て、D1 の検索だけで答えます。
- R2 に書き出す文も個人情報と秘密値を除いたものです。出典から自動で取り込んだ知識は、外部サービスへの同意があるときだけ書き出します。
- **組織設定 → 共有範囲・記憶の確認**: 接続状況、AI Search を使うか、R2 に書き出すか、一致のしきい値（既定 0.4）を設定します。同期に失敗したメモリはここから再同期できます。

すでに `AI_SEARCH` をつないでいる環境では、AI チャットの資料検索もハイブリッド検索（しきい値 0.4、再ランキングなし、検索に失敗したときの代替回答なし）で行います。`memories/` 以下のオブジェクトは資料としては使いません。

### 利用状況の集計

検索・検索結果への表示・閲覧・作業での利用・Skill の取得と成否を、日ごとの件数だけで数えます。検索語と、誰が何をしたかは保存しません。集計は閲覧できる知識と Skills の分だけを表示します。

## 既知の制限

- **個人情報の検出は規則と辞書によるもので、完全ではありません。** メールアドレス、電話番号、住所、郵便番号、顧客番号の形、秘密値の形、カード番号、メンバーの氏名・ユーザー ID・メールアドレス、管理者が登録した「外部へ出さない語」を除きます。それ以外の固有名詞（取引先の担当者名など）は見落とすことがあります。マイナンバーや病歴などの語を含む文と、除けなかった長い数字を含む文は送信を保留し、人が確かめるまで共有しません。端末の CLI と MCP サーバー（`tasklog mcp`）は送信前にパターン規則（および環境変数 `TASKLOG_PRIVATE_TERMS` で指定したローカル非公開語）で検査しますが、スペースのメンバー辞書と管理者の非公開語辞書はサーバー側で適用されます。

- **SAML には対応していません。** SSO は OpenID Connect だけです。ID トークンは、トークンエンドポイントから TLS で直接受け取ったものだけを使い、iss・aud・nonce・有効期限・`email_verified` を検証します。署名は検証しません（OpenID Connect Core 3.1.3.7 が認める方法です）。
- **SSO はユーザーを作りません。** IdP が確認したメールアドレスと同じアドレスの、有効なアカウントだけがログインできます。ユーザーは管理者が追加するか、SCIM で作成します。
- **受信メールは、差出人アドレスをメール基盤の検証結果のまま信用します。** エンベロープの差出人と From ヘッダーのアドレスが一致しないメールと、認証結果で DMARC が失敗したメール、SPF が失敗（softfail を含む）し、同じ認証結果に差出人ドメインの DKIM の成功もないメールは受け付けません。それでも、DMARC を設定していないドメインのアドレスは偽装されることがあります。メンバーのメールドメインには DMARC（`p=quarantine` 以上）を設定し、差出人を偽装できる経路で受信ドメインを運用しないでください。1人のメンバーが登録できるのは、最初の1通から数えて1時間に60通までです。
