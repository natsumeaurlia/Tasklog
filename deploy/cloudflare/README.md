# Tasklog を Cloudflare にインストールする

[Tasklog](https://github.com/natsumeaurlia/Tasklog) の新規インストール用テンプレートです。[公式 npm パッケージ](https://www.npmjs.com/package/tasklog-cli) に含まれる Worker、画面、D1 マイグレーションを使います。PC に開発環境を用意する必要はありません。

1. Cloudflare で [R2 を有効にします](https://developers.cloudflare.com/r2/get-started/)。無料枠を超えると利用料がかかります。
2. Tasklog の README から **Deploy to Cloudflare** を開き、GitHub または GitLab の保存先を選びます。GitHub との連携後に作成方法の選択画面に戻ったら、もう一度 README のボタンを開きます。Cloudflare がこのフォルダを新しいリポジトリにコピーします。
3. Worker、D1、R2 には未使用の名前を指定してください。既存の D1 や R2 が選ばれている場合は、候補から「新規作成」を選びます。
4. パスワードマネージャーでランダムな文字列を生成し、保存してからシークレット `SETUP_TOKEN` に入力します。Cloudflare の API トークンは使いません。
5. デプロイを実行します。ビルドコマンドは空欄、デプロイコマンドは `npm run deploy` です。D1 のマイグレーションが成功すると Worker を公開します。
6. 公開された URL を開き、「セットアップトークン」に手順 4 の値を入力して最初の管理者を登録します。ログイン用パスワードは別に設定します。

## 更新する

コピー先の `package.json` で `tasklog-cli` のバージョンを固定しています。Workers Builds は本番ブランチへの反映でデプロイを始めます。既存環境では D1 の変更前に CLI と同じ保守ロックを取得し、公開まで保持します。ほかの更新が進行中か結果が未確認の場合や、ワンクリック更新が有効な場合はデプロイを中止します。

### 更新前の準備

1. [リリースノート](https://github.com/natsumeaurlia/Tasklog/releases) と [テンプレートの変更履歴](https://github.com/natsumeaurlia/Tasklog/commits/main/deploy/cloudflare) を確認します。
2. 本番ブランチへの反映、手動ビルド、CLI の新規実行を止めます。Workers Builds に接続中なら、対象 Worker のビルド設定を控え、[Settings → Builds → Disconnect](https://developers.cloudflare.com/workers/ci-cd/builds/#disconnecting-builds) で自動デプロイを停止します。待機中・実行中のビルドと CLI がすべて終了するまで待ちます。
3. ワンクリック更新を使っている場合は、更新担当者を控えてから[更新申請を止めて無効化](https://github.com/natsumeaurlia/Tasklog/blob/main/docs/updates.md#無効にする)します。本体とは別に動く更新専用 Worker の Cron 停止と専用トークンの失効まで済ませます。引き続き使う場合は[更新後に再設定](#ワンクリック更新に戻す)します。
4. D1 コンソールで `SELECT owner FROM update_maintenance` を実行します。ロックが残っている場合は[中断した作業を確認](https://github.com/natsumeaurlia/Tasklog/blob/main/docs/updates.md#手動で配備し直したとき)し、結果が 0 行になるまで進みません。
5. 利用者や外部連携の書き込みを止め、本体の **Settings → Triggers** で [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) を記録して削除します。反映（最大 15 分）と実行中の処理の終了を待ち、D1 と対応する R2 のファイルを同じ時点で保全します。D1 の復元だけでは、削除したファイルは戻りません。

### Workers Builds で更新する

`npm run deploy` は公開時に配布版の Cron を再設定します。動作確認前の書き込みや外部通知を避けたい場合や、独自の時刻や停止状態を維持したい場合は、下記の CLI 手順で更新してください。

1. 保全後も CLI とワンクリック更新を止めたまま、[再接続前の確認](#再接続前の確認)を済ませます。
2. [既存の Worker に同じリポジトリを接続](https://developers.cloudflare.com/workers/ci-cd/builds/#connect-an-existing-worker)し、本番ブランチとデプロイコマンド `npm run deploy` を確認します。
3. コピー先の固定版を更新し、ロックファイルがあれば一緒に本番ブランチに反映します。Worker 名、D1 の ID、R2 のバケット名は引き継ぎます。
4. ビルドの成功、公開先の `/api/health` の `build.version`、添付の読み出し、Cron の設定を確認してから、利用者や外部連携の書き込みを再開します。

### CLI で更新する

Node.js 22 以降を用意し、初回は `npx wrangler login` で対象 Worker のアカウントにログインします。

1. 更新前の準備を済ませ、自動デプロイを止めたまま `npx tasklog-cli@<版> deploy --name <既存のWorker名>` を実行します。ボタンの既定名は `tasklog-web`、CLI の既定名は `tasklog` です。既存 Worker の更新と表示された場合だけ続け、ワンクリック更新の設定はスキップします。
2. CLI は既存 Worker の Cron 設定を変えません。公開先の `/api/health` の `build.version` が更新した版と一致し、添付を読み出せることを確認します。
3. **Settings → Triggers** で更新前に記録した Cron に戻します。意図的に停止していた処理は停止したままにします。配布版の設定を採用する場合だけ、空の作業フォルダで `npm install --prefix . --no-save --ignore-scripts tasklog-cli@<稼働版>` を実行し、`node_modules/tasklog-cli/dist/server/ssr/wrangler.json` の `triggers.crons` を登録します。
4. Cron の設定を確認し、利用者や外部連携の書き込みを再開します。

### ワンクリック更新に戻す

更新後の動作確認を済ませ、Workers Builds の自動デプロイを停止して待機中・実行中のビルドがなくなるまで待ちます。署名付き公式版では `npx tasklog-cli@<稼働版> update --name <既存のWorker名>` で[更新専用 Worker を再設定](https://github.com/natsumeaurlia/Tasklog/blob/main/docs/updates.md#手動で配備し直したとき)します。新しい専用トークンを使い、控えた更新担当者を再登録してください。ワンクリック更新を使う間は自動デプロイを停止したままにします。

### 再接続前の確認

CLI やワンクリック更新はコピー先の固定版を変更しません。古い版を再公開しないよう、自動デプロイを止めた状態で確認します。

1. コピー先の本番ブランチで `package.json` の `tasklog-cli` を稼働中の `/api/health` の `build.version` と同じ版に揃えます。ロックファイルがあれば一緒に更新します。
2. D1 コンソールで `SELECT name FROM d1_migrations ORDER BY id` を実行し、[公式リポジトリの db/migrations/（v3.2.1 の例）](https://github.com/natsumeaurlia/Tasklog/tree/v3.2.1/db/migrations) で稼働版のタグを選び、SQL ファイル名と適用履歴を照合します。版や履歴に食い違いが残る間は再開しません。

## デプロイに失敗したとき

作成済みの D1 と R2 は残してください。Worker の公開に失敗しても、適用済みの D1 マイグレーションは自動では戻りません。

- ビルドの中断で `update_maintenance` に `build:` で始まるロックが残った場合は、関連するビルド・CLI・更新ジョブの終了と配備結果を確認し、中断したビルドのログにある `update_maintenance.owner` と一致する行だけを削除します。
- ビルドログと Cloudflare のデプロイ履歴を確認します。既存環境では上記の手順で稼働版と D1 の適用履歴を照合します。
- 初回導入時や、稼働中の版が現在の D1 で動く場合は、エラーの原因を修正します。初回の「ビルドを再試行」が使えない場合も、コピー先の本番ブランチに修正を push すると再デプロイできます。
- 旧版が現在の D1 で動かない場合は書き込みを止めたまま、対応する新版を配備します。旧版へ戻す場合は、復元時点以降の変更が失われる影響を確認し、[D1](https://developers.cloudflare.com/d1/reference/time-travel/) と R2 を保全した時点に復元して Worker を切り戻します。コピー先の固定版も揃え、稼働版と添付を確認してから書き込みを再開します。
