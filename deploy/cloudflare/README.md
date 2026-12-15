# Tasklog を Cloudflare にインストールする

[Tasklog](https://github.com/natsumeaurlia/Tasklog) の新規インストール用テンプレートです。[公式 npm パッケージ](https://www.npmjs.com/package/tasklog-cli) に含まれる Worker、画面、D1 マイグレーションを使います。PC に開発環境を用意する必要はありません。

1. Cloudflare で [R2 を有効にします](https://developers.cloudflare.com/r2/get-started/)。無料枠を超えると利用料がかかります。
2. Tasklog の README から **Deploy to Cloudflare** を開き、GitHub または GitLab の保存先を選びます。GitHub との連携後に作成方法の選択画面に戻ったら、もう一度 README のボタンを開きます。Cloudflare がこのフォルダを新しいリポジトリにコピーします。
3. Worker、D1、R2 には未使用の名前を指定してください。既存の D1 や R2 が選ばれている場合は、候補から「新規作成」を選びます。
4. パスワードマネージャーでランダムな文字列を生成し、保存してからシークレット `SETUP_TOKEN` に入力します。Cloudflare の API トークンは使いません。
5. デプロイを実行します。ビルドコマンドは空欄、デプロイコマンドは `npm run deploy` です。D1 のマイグレーションが成功すると Worker を公開します。
6. 公開された URL を開き、「セットアップトークン」に手順 4 の値を入力して最初の管理者を登録します。ログイン用パスワードは別に設定します。

## 更新する

コピー先の `package.json` で `tasklog-cli` のバージョンを固定しています。[リリースノート](https://github.com/natsumeaurlia/Tasklog/releases) と [テンプレートの変更履歴](https://github.com/natsumeaurlia/Tasklog/commits/main/deploy/cloudflare) を確認し、D1 をバックアップしてからコピー先のバージョンを変更します。Worker 名、D1 の ID、R2 のバケット名は引き継ぎます。Workers Builds の自動デプロイが有効な場合、本番ブランチへの反映で更新が始まります。

同じ Worker と D1 を更新する方法は一つに絞ってください。CLI に切り替えるときは自動デプロイを停止し、待機中と実行中のビルドがなくなるまで待ちます。Workers Builds に戻すときは、CLI の終了を確認し、別途ワンクリック更新を設定した場合は[更新申請を止めて無効化](https://github.com/natsumeaurlia/Tasklog/blob/main/docs/updates.md#無効にする)してから再開します。

## デプロイに失敗したとき

作成済みの D1 と R2 は残してください。Worker の公開に失敗しても、適用済みの D1 マイグレーションは自動では戻りません。

1. ビルドログと Cloudflare のデプロイ履歴を確認します。稼働中の版は `/api/health` の `build.version`、適用済みの変更は D1 コンソールで `SELECT name FROM d1_migrations ORDER BY id` を実行して確認できます。
2. 初回導入時や、稼働中の版が現在の D1 で動く場合は、エラーの原因を修正します。初回の「ビルドを再試行」が使えない場合も、コピー先の本番ブランチに修正を push すると再デプロイできます。
3. 旧版が現在の D1 で動かない場合は書き込みを止め、対応する新版を配備します。旧版へ戻す必要がある場合は、復元時点以降の変更が失われる影響を確認し、[D1 の復元](https://developers.cloudflare.com/d1/reference/time-travel/)と Worker の切り戻しを合わせて行います。R2 のファイルとの整合も確認してください。
