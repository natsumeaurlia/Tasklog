# Tasklog を Cloudflare にインストールする

[Tasklog](https://github.com/natsumeaurlia/Tasklog) の新規インストール用テンプレートです。[公式 npm パッケージ](https://www.npmjs.com/package/tasklog-cli) に含まれる Worker、画面、D1 マイグレーションを使います。PC に開発環境を用意する必要はありません。

1. Cloudflare で [R2 を有効にします](https://developers.cloudflare.com/r2/get-started/)。無料枠を超えると利用料がかかります。
2. Tasklog の README から **Deploy to Cloudflare** を開き、GitHub または GitLab の保存先を選びます。GitHub との連携後に作成方法の選択画面に戻ったら、もう一度 README のボタンを開きます。Cloudflare がこのフォルダを新しいリポジトリにコピーします。
3. Worker、D1、R2 には未使用の名前を指定してください。既存の D1 や R2 が選ばれている場合は、候補から「新規作成」を選びます。
4. パスワードマネージャーでランダムな文字列を生成し、保存してからシークレット `SETUP_TOKEN` に入力します。Cloudflare の API トークンは使いません。
5. デプロイを実行します。ビルドコマンドは空欄、デプロイコマンドは `npm run deploy` です。D1 のマイグレーションが成功すると Worker を公開します。
6. 公開された URL を開き、「セットアップトークン」に手順 4 の値を入力して最初の管理者を登録します。ログイン用パスワードは別に設定します。

## 更新と再試行

コピー先の `package.json` で `tasklog-cli` のバージョンを固定しています。更新するときは [リリースノート](https://github.com/natsumeaurlia/Tasklog/releases) と [テンプレートの差分](https://github.com/natsumeaurlia/Tasklog/commits/main/deploy/cloudflare) を確認し、D1 をバックアップしてからコピー先のバージョンを変更します。Worker 名、D1 の ID、R2 のバケット名は引き継ぎます。Workers Builds の自動デプロイが有効な場合、対象ブランチへの反映で更新が始まります。

この方法では更新専用 Worker は作りません。配備に失敗したときは作成済みの D1 と R2 を残し、ログを確認してください。初回の「ビルドを再試行」が使えない場合は、コピー先の本番ブランチに修正を push すると再デプロイできます。
