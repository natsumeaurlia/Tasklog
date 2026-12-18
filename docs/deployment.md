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

## 共有メモリと Cloudflare AI Search

共有メモリは、次の担当や AI が引けるように残す短い記録です。課題の「次回に引き継ぐ」、Wiki の「メモリに残す」、プロジェクトの「共有メモリ」から登録します。本文・版・出典・公開範囲は D1 が持ち、追加の設定がなくても D1 の全文検索で動きます。

- **AI Search（任意）**: `void.config.ts` の `ai_search` で `AI_SEARCH` をつなぐと、承認済みメモリを R2 の `memories/<共有範囲>/` に書き出し、AI Search の結果を候補として使います。インスタンスは R2 バケットを索引にし、オブジェクトのカスタムメタデータ `scope` で絞り込めるようにします。AI Search の結果はオブジェクトのキーだけを候補として使い、本文・権限・期限はその都度 D1 で確かめます。`scope` を返さない構成では AI Search の結果を捨て、D1 の検索だけで答えます。
- **Agent Memory（任意・非公開ベータ）**: `AGENT_MEMORY` としてつなぐと、共有範囲ごとのプロファイルに承認済みメモリを記録し、検索では候補の ID だけを使います。回答文や要約は使いません。
- **組織設定 → 共有範囲・記憶の確認**: 接続状況、AI Search を使うか、R2 に書き出すか、一致のしきい値（既定 0.4）を設定します。同期に失敗したメモリはここから再同期できます。

すでに `AI_SEARCH` をつないでいる環境では、この版から AI チャットの資料検索もハイブリッド検索（しきい値 0.4、再ランキングなし、検索に失敗したときの代替回答なし）で行います。`memories/` 以下のオブジェクトは資料としては使いません。

## 既知の制限

- **SAML には対応していません。** SSO は OpenID Connect だけです。ID トークンは、トークンエンドポイントから TLS で直接受け取ったものだけを使い、iss・aud・nonce・有効期限・`email_verified` を検証します。署名は検証しません（OpenID Connect Core 3.1.3.7 が認める方法です）。
- **SSO はユーザーを作りません。** IdP が確認したメールアドレスと同じアドレスの、有効なアカウントだけがログインできます。ユーザーは管理者が追加するか、SCIM で作成します。
- **受信メールは、差出人アドレスをメール基盤の検証結果のまま信用します。** エンベロープの差出人と From ヘッダーのアドレスが一致しないメールと、認証結果で DMARC が失敗したメール、SPF が失敗（softfail を含む）し、同じ認証結果に差出人ドメインの DKIM の成功もないメールは受け付けません。それでも、DMARC を設定していないドメインのアドレスは偽装されることがあります。メンバーのメールドメインには DMARC（`p=quarantine` 以上）を設定し、差出人を偽装できる経路で受信ドメインを運用しないでください。1人のメンバーが登録できるのは、最初の1通から数えて1時間に60通までです。
