# サイドバーからのワンクリック更新

プロジェクトのサイドバー下部には稼働中の版が表示されます。右上のユーザーメニューには今開いている画面の版が表示され、「コピー」で両方の版、ビルド ID、配布種別をコピーできます。

ワンクリック更新は任意です。標準の手動更新も引き続き使えます。設定しない限り更新用の外部照会は行いません。利用者の GitHub アカウント、リポジトリ、CI の設定は不要です。

## 初回に設定する

1. 署名付き更新に対応した公式 npm 版を使い、`npx tasklog-cli@latest deploy` で本体を配備します。新規デプロイでは、表示された URL を開き、CLI が発行した初回登録用の `SETUP_TOKEN` で管理者を登録します。
2. CLI が「ワンクリック更新を有効にしますか？」と聞いたら `y` を選びます。既存環境なら、稼働中と同じ公式版の `npx tasklog-cli@<版> update --name <本体のWorker名>` で更新設定だけを追加できます。署名情報がない旧版からの初回アップグレードには通常の `deploy` が必要です。
3. 必要に応じて公開 URL、Cloudflare のアカウント ID と、更新を任せるスペース管理者のログイン用ユーザー ID または登録済みメールアドレスを入力します。URL は末尾にスラッシュのない HTTPS オリジンです。
4. 配備に使う `CLOUDFLARE_API_TOKEN` に既に [Account API Tokens Write](https://developers.cloudflare.com/api/accounts/tokens/methods/create/) があり、個別 Worker の編集権限を取得・検証できる場合、CLI が更新専用トークンを自動発行します。値は端末に表示しません。自動発行のためだけに配備用トークンの権限を広げる必要はありません。
5. 通常の `wrangler login` などで発行権限がない場合は、Cloudflare で[個別の Worker に限定した API トークン](https://developers.cloudflare.com/workers/authorization/workers/)を作ります。対象は **Tasklog 本体の Worker だけ**、ロールは **Editor** です。CLI の非表示入力にこのトークンを渡します。初回の配備に使ったアカウント全体のトークンは使わないでください。

**専用トークンの管理**　Editor には本体のコードを配備する権限があります。署名検証と管理者の承認は更新専用 Worker が行うため、トークン自体を使った直接配備には適用されません。本体から利用できる D1・R2 にも影響し得ます。手動で発行する場合は対象の Worker とロールを確認してください。漏えいが疑われるときは直ちに失効させ、配備履歴とデータへの影響を確認してください。

CLI は本体のビルド ID、稼働中の版、D1・R2、管理者を照合してから、同じアカウントに `<本体名>-updates` を配備します。更新専用 Worker は公開 URL を持たず、本体と同じ D1 を使います。専用トークンはこの Worker のシークレットに保存します。CLI は専用トークンを標準入力で Wrangler に渡し、ローカルファイルには保存しません。トークンを変更するときも `update` を使います。新しいトークンへの切り替えを確認してから、使わなくなったトークンを Cloudflare で失効させてください。

- 非対話で新規配備するときは、まず `deploy --yes` で本体を配備し、CLI が示す保存先の `SETUP_TOKEN` で管理者を登録します。自分で `SETUP_TOKEN` を指定した場合はその値を使います。その後、配備した版と同じ CLI で `update --yes` を実行します。管理者を登録済みの環境では `deploy --updates --yes` で本体の更新と設定をまとめて実行できます。
- 非対話の更新設定には `CLOUDFLARE_ACCOUNT_ID`、`TASKLOG_ORIGIN`、`TASKLOG_UPDATE_OPERATOR`（管理者のユーザー ID またはメールアドレス）を環境変数で渡します。自動発行を使わない場合は `TASKLOG_UPDATE_TOKEN` も指定します。指定した値が優先されます。
- 本体の Worker 名は 55 文字以内です。追加の Worker と毎分の Cron Trigger が 1 つ必要です。配布物の検証と送信には CPU 時間を使います。[Workers の実行上限](https://developers.cloudflare.com/workers/platform/limits/) を確認し、事前に検証環境で試してください。特に Free プランの Cron は CPU 時間が短いため、上限に収まらない場合は手動で更新してください。
- 複数の管理者を許可するときは対象 D1 の `users.id` を確認し、`INSERT OR IGNORE INTO update_operators(user_id) VALUES (<内部ID>)` を実行します。権限の取り消しは `DELETE FROM update_operators WHERE user_id = <内部ID>` です。管理者ロールだけでは更新できません。

### 無効にする

対象 D1 で次の順に実行します。作業ごとに `uuidgen` などで UUID を作り、以下の `<UUID>` をすべて同じ値に置き換えてください。ロック取得後に中断した場合は、記録した UUID で **手順 2** から再開します。

**1. 更新申請、手動配備、再設定を止めます。** 後処理が終わるまでロックを保持します。

```sql
INSERT OR IGNORE INTO update_maintenance (id, owner)
SELECT 1, 'disable:<UUID>'
WHERE NOT EXISTS (SELECT 1 FROM update_jobs WHERE status IN ('queued','checking','switching','verifying','unknown'))
RETURNING owner;
```

0 行なら Cron を止めず、進行中の処理が終わるまで待ちます。「確認中」は下記の復旧手順で解消してください。

**2. 登録を解除し、後処理に進めることを確認します。**

```sql
DELETE FROM update_install WHERE id = 1
  AND EXISTS (SELECT 1 FROM update_maintenance WHERE owner = 'disable:<UUID>')
RETURNING id;

SELECT owner, EXISTS (SELECT 1 FROM update_install) AS installed,
       EXISTS (SELECT 1 FROM update_jobs WHERE status IN ('queued','checking','switching','verifying','unknown')) AS busy
FROM update_maintenance WHERE id = 1;
```

`DELETE` が 0 行でも、`SELECT` で自分の `disable:<UUID>` が返り、`installed` と `busy` がともに 0 なら解除済みです。この条件を満たす場合だけ手順 3 に進みます。ロックが消えていたり、別の所有者に変わっていたりしたら、再登録された可能性があるため作業を止めてください。

**3. 更新専用 Worker の Cron を停止し、専用トークンを失効させます。** 両方の完了を確認してから、担当者を解除し、最後にロックを解放します。履歴は `update_jobs` に残ります。

```sql
DELETE FROM update_operators WHERE EXISTS (SELECT 1 FROM update_maintenance WHERE owner = 'disable:<UUID>');
DELETE FROM update_maintenance WHERE id = 1 AND owner = 'disable:<UUID>';
```

## 更新する

更新専用 Worker は毎分、D1 の実行申請を確認します。初回と以後 24 時間ごとに npm の公開版一覧と公式 GitHub Releases の署名付き配布物を確認します。配布元に送るリクエストにアカウント ID、公開 URL、ユーザー情報、課題の内容は含めません。

同じメジャーの新しい安定版（マイナー更新とパッチ）を新しい順に調べ、稼働版から直接更新できる署名付きの版を案内します。申請後に新しい版が出ても、承認した版だけを適用します。その版で増えた移行 SQL は、配信を切り替える直前に更新専用 Worker が D1 へ適用します。メジャー更新、署名のない版、適用済みの移行 SQL を含まない版、独自ビルド、fork、分割配信、追加バインディングのある構成などは、[手動更新](../README.md#新しい版への更新) を使ってください。

CLI、MCP、更新専用 Worker 自身は自動更新しません。マイナー更新に対応する前の版で設定した更新専用 Worker が案内するのは、移行 SQL が変わらないパッチだけです。マイナー更新を受け取るには、対応した版へ手動で更新してから、その版の公式 CLI で `update` を実行し直してください。

サイドバーの「↑ v… に更新」を押すと全プロジェクトが対象になります。確認ダイアログはありません。折りたたみ中の矢印は展開専用です。各管理者への案内は版ごとに一度で、×で閉じても版番号かユーザーメニューの **組織設定 → バージョンと更新** から実行できます。

クリックで D1 に申請が記録され、通常は次の毎分の実行で処理を始めます。開始後は画面を閉じても進みます。チェックから 36 時間、申請から 30 分が期限です。開始時と、移行 SQL の適用を始める直前にも、申請者の権限、ログインセッション、配備先を確認します。それより前にログアウトすると処理を中止します。移行 SQL の適用を始めたあとは、配信の切り替えまで進みます。開いている画面は強制リロードしません。入力内容を保存してから再読み込みしてください。

## 手動で配備し直したとき

本体のビルド ID が変わります。署名付き公式版を手動配備したら、同じ版の `npx tasklog-cli@<版> update --name <本体のWorker名>` を実行して配備先とビルド ID を再登録してください。ソースビルドや署名情報のない版では再設定できません。

`tasklog deploy` と `tasklog update` は更新申請と同時には実行できません。CLI が強制終了した場合は、D1 の `update_maintenance` の開始時刻、配備履歴、実行中の CLI とジョブがないことを確認し、該当する CLI の `owner` の行だけを削除して再開してください。`disable:` で始まる行は削除せず、上の無効化手順を再開してください。ダッシュボードや `bun run deploy` から直接配備するときは、先に更新申請を止めて処理の終了を確認してください。

旧版の CLI は、本体の `TASKLOG_VERSION_METADATA` を認識できず、ワンクリック更新が無効でも配備を中止することがあります。旧版へ戻すときは、先に上の手順で更新を無効にし、D1 のバックアップと旧版のスキーマ互換性を確認してください。対象タグの作業コピーで `void.config.ts` に現在の Worker 名、D1 の ID、R2 のバケット、ルート、`workers_dev`、`preview_urls` とその他のバインディングを引き継ぎます。`bun run deploy:dry-run` で確認してから `bun run deploy` します。コードを戻してもデータは元に戻りません。

## 失敗したとき

管理者の権限が設定中に変わった場合、更新担当者と配備先の登録はどちらも確定しません。既存の登録は維持されます。有効な管理者を指定して `update` を実行し直してください。

承認後、切り替え前にログアウトなどで権限の確認に失敗した場合、更新は自動で再開しません。許可された管理者がログインし、設定画面で同じ版を改めて承認できます。

設定時に Cron の登録に失敗しても、新しい更新専用 Worker がすでに稼働していることがあります。配備開始後は自動発行したトークンを残します。Cloudflare で配備履歴と Cron を確認し、必要に応じて同じ版の `update` で再設定してください。CLI が表示した名前のトークンは、使われていないことを確認してから失効させてください。

新しい版をアップロードし、配備先が変わっていないことを確認してから配信を切り替えます。公開 URL から取得するヘルスチェック、HTML、JS の各応答に含まれる [Worker バージョン ID](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/) のハッシュを Cloudflare の配信履歴と照合します。別の環境が同じ版を返しても成功や復旧の根拠にしません。DB は更新専用 Worker の D1 バインディングから読み、組織の IP 制限を維持します。3 回とも異常を確認でき、移行履歴が一致し、自分が切り替えた版だけが稼働している場合に限り、元の Worker に一度戻して再確認します。DB や R2 は復元せず、適用した移行 SQL も取り消しません。元の版は新しいスキーマの上で動きます。

移行 SQL は 1 ファイルを 1 つのトランザクションで適用します。途中のファイルで失敗すると、そのファイルの変更は残らず、それより前のファイルは適用済みのまま「確認中」になり、配信は切り替えません。D1 の `d1_migrations` で適用済みのファイルを確認し、下の手順で状態を `failed` に修正してください。失敗した版や元へ戻した版は再実行できませんが、同じ更新元を指定した次の版は、適用済みの分を引き継いで案内されます。同じ版を入れるには手動更新を使ってください。

通信断、処理の中断、復旧未確認などで「確認中」になったら、次の更新は保留します。Cloudflare の配信履歴、更新専用 Worker のログ、D1 の `update_jobs` の `source_worker`、`target_worker` と実 URL を照合してください。実行が終了し、稼働版と動作が確認できた場合に限り、運用者が該当 ID の状態を修正します。切替前なら `failed`、復旧済みなら `restored`、対象版が正常に動作していれば `done` です。`done` にすると登録版も更新されます。失敗した同一候補は自動で再配備しません。

## 公式リリースの担当者向け

[リリース処理](../.github/workflows/release.yml) で npm 公開を有効にし、公式リポジトリの Actions シークレット `TASKLOG_UPDATE_SIGNING_KEY` に Ed25519 秘密鍵（PKCS#8 DER の Base64）を登録します。この鍵はリリース間で維持します。秘密鍵がない場合は手動更新向けの通常版を公開します。秘密鍵を利用者の Worker に配備する必要はありません。

旧画面からの保存、データ形式、運用設定の互換性を確認したら、リリース前にリポジトリ変数 `TASKLOG_UPDATE_RANGE` を `3.4.0..3.5.0` のように指定します。同じメジャー内のマイナー更新とパッチを指定できます。移行 SQL が増える版では、更新元の版が新しいスキーマの上でそのまま動くことも確認してください。バインディング、環境変数、Cron が増える版は、更新専用 Worker が反映できないので指定しないでください。一致する更新元と更新先だけを許可します。指定がなければその版へのワンクリック更新は無効です。

更新用の公開鍵は公式 CLI に同梱します。リリース時にサーバー、静的ファイル、移行 SQL を `tasklog-worker.json` にまとめ、SHA-256、対象コミット、移行 SQL の一覧とハッシュ、ビルド ID、許可した更新元を含む `update.json` に署名します。証明と配布物を公開し、npm に版が出てから利用者の更新候補になります。鍵を変更した場合は新しい鍵を含む公式 CLI で再設定してください。

証明や公開に失敗した場合は、該当する Release ワークフローの **Re-run failed jobs** を選びます。`publish` は成功済みの `build` の成果物を再利用し、証明が成功してから不足分だけを公開します。既存の配布物が異なる場合は上書きせず停止します。
