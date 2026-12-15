# Tasklog を Cloudflare にインストールする

[Tasklog](https://github.com/natsumeaurlia/Tasklog) の新規インストール用テンプレートです。[公式 npm パッケージ](https://www.npmjs.com/package/tasklog-cli) に含まれる Worker、画面、D1 マイグレーションを使います。PC に開発環境を用意する必要はありません。

1. Cloudflare で [R2 を有効にします](https://developers.cloudflare.com/r2/get-started/)。無料枠を超えると利用料がかかります。
2. Tasklog の README から **Deploy to Cloudflare** を開き、GitHub または GitLab の保存先を選びます。GitHub との連携後に作成方法の選択画面に戻ったら、もう一度 README のボタンを開きます。Cloudflare がこのフォルダを新しいリポジトリにコピーします。
3. Worker、D1、R2 には未使用の名前を指定してください。既存の D1 や R2 が選ばれている場合は、候補から「新規作成」を選びます。
4. パスワードマネージャーでランダムな文字列を生成し、保存してからシークレット `SETUP_TOKEN` に入力します。Cloudflare の API トークンは使いません。
5. デプロイを実行します。ビルドコマンドは空欄、デプロイコマンドは `npm run deploy` です。D1 のマイグレーションが成功すると Worker を公開します。
6. 公開された URL を開き、「セットアップトークン」に手順 4 の値を入力して最初の管理者を登録します。ログイン用パスワードは別に設定します。

## 更新する

コピー先の `package.json` で `tasklog-cli` のバージョンを固定しています。Workers Builds の自動デプロイが有効な場合、本番ブランチへの反映で更新が始まります。

1. [リリースノート](https://github.com/natsumeaurlia/Tasklog/releases) と [テンプレートの変更履歴](https://github.com/natsumeaurlia/Tasklog/commits/main/deploy/cloudflare) を確認します。
2. 旧版へ戻せるよう、添付の削除や定期処理を含む書き込みを止めてから、D1 と対応する R2 のファイルを同じ時点で保全します。D1 の復元だけでは、削除したファイルは戻りません。
3. コピー先の固定版を更新します。Worker 名、D1 の ID、R2 のバケット名は引き継ぎます。デプロイ後に稼働版と添付の読み出しを確認してから、書き込みを再開します。

### CLI と切り替える場合

同じ Worker と D1 を更新する方法は一つに絞ってください。CLI に切り替えるときは自動デプロイを停止し、待機中と実行中のビルドがなくなるまで待ちます。

CLI やワンクリック更新は、コピー先の固定版を変更しません。次の手順を済ませてから Workers Builds を再開します。

1. CLI の終了を確認します。ワンクリック更新を設定した場合は[更新申請を止めて無効化](https://github.com/natsumeaurlia/Tasklog/blob/main/docs/updates.md#無効にする)します。
2. 自動デプロイを停止したまま、コピー先の本番ブランチで `package.json` の `tasklog-cli` を稼働中の `/api/health` の `build.version` と同じ版に揃えます。ロックファイルがあれば一緒に更新します。
3. D1 コンソールで `SELECT name FROM d1_migrations ORDER BY id` を実行し、その版の `db/migrations/` と適用履歴を照合します。版や履歴に食い違いが残る間は再開しません。

## デプロイに失敗したとき

作成済みの D1 と R2 は残してください。Worker の公開に失敗しても、適用済みの D1 マイグレーションは自動では戻りません。

- ビルドログと Cloudflare のデプロイ履歴を確認します。既存環境では上記の手順で稼働版と D1 の適用履歴を照合します。
- 初回導入時や、稼働中の版が現在の D1 で動く場合は、エラーの原因を修正します。初回の「ビルドを再試行」が使えない場合も、コピー先の本番ブランチに修正を push すると再デプロイできます。
- 旧版が現在の D1 で動かない場合は書き込みを止めたまま、対応する新版を配備します。旧版へ戻す場合は、復元時点以降の変更が失われる影響を確認し、[D1](https://developers.cloudflare.com/d1/reference/time-travel/) と R2 を保全した時点に復元して Worker を切り戻します。コピー先の固定版も揃え、稼働版と添付を確認してから書き込みを再開します。
