# 図の共同編集用 Worker

単独編集と共有はアプリの標準機能です。この Worker はリアルタイム共同編集を使う場合にだけ必要です。
共同編集ではアプリが HTTP セッションと Origin を検証し、非公開 Worker の
`DiagramRoom` に接続します。ブラウザが接続するのはアプリの
`GET /api/diagrams/:id/room` だけです。この Worker に公開ルートを割り当てないでください。

## ローカル検証

リポジトリのルートで、指定バージョンの Node.js と Bun を使用します。

```sh
bun install --frozen-lockfile
bun test tests/unit/diagram-room*.test.ts tests/unit/cli-{deploy,update}.test.ts
TASKLOG_DIAGRAM_ROOM_WORKER=tasklog-diagram-rooms bun run build
node scripts/check-diagram-rooms.mjs --alarms
```

Miniflare はビルドしたアプリと専用 Worker を一時環境で接続します。テスト用の
D1、R2、SQLite と架空のユーザーを作成し、実際の Cloudflare 設定やデータは使いません。
`--alarms` は休止後の約 30 秒の自動保存も待ちます。
`TASKLOG_DIAGRAM_ROOM_WORKER` を指定せずに再ビルドすると標準構成に戻ります。

通信処理だけを比較するには、同じビルドで `--latency` を使います。

```sh
for peers in 2 5 20; do
  node scripts/check-diagram-rooms.mjs --latency --clients="$peers"
done
```

10 操作のウォームアップ後、60 操作で送信側を交代しながら計測します。送信から
発行元の ACK、各受信側が Yjs 状態を適用するまで、操作ごとに最も遅い受信側の
p95 を JSON で出力します。1 プロセス内の Miniflare 計測であり、別端末への
通信、ブラウザーの描画、実環境の RTT は含みません。正式な共同編集の性能判定は、
ステージングで別ブラウザー間の描画反映までを測って行います。

既存の Playwright と Chromium が利用できる環境では、独立した2ブラウザーセッションで共同編集を開く
追加のローカルスモークも実行できます。保存した版の PNG を1クライアントだけが作り、
別のクライアントが同じ版の JSON と PNG を取得できることを確認します。
ブラウザー検査もサーバーはローカル Miniflare だけです。

```sh
TASKLOG_PLAYWRIGHT_MODULE=/path/to/playwright-core \
TASKLOG_BROWSER_BIN=/path/to/chromium \
node scripts/check-diagram-rooms.mjs --browser
```

同じ環境で `--browser` を `--browser-latency --clients=5` に替えると、入力から受信側の Canvas 描画呼び出しまでを測定できます。2・5・20 セッションに対応します。画面への表示時間と実ネットワークの遅延は含みません。

## 任意の導入手順

1. アプリの図用 D1 マイグレーションを適用します。
2. このフォルダーに環境専用の Wrangler 設定を用意し、見本の `wrangler.jsonc` で
   `DB` と `STORAGE` のプレースホルダーをアプリと同じ D1、R2 に置き換えます。
   環境ごとに異なる Worker 名を指定し、`workers_dev` と `preview_urls` は false のままにします。
   専用 Worker を先に配備し、初回の `new_sqlite_classes` が `DiagramRoom` を作成したことを確認します。
3. アプリのビルドと配備時に `TASKLOG_DIAGRAM_ROOM_WORKER` に専用 Worker 名を設定し、
   `DIAGRAM_ROOMS` の参照先を確認します。アプリのランタイム変数は
   `DIAGRAMS_MODE=room` と `DIAGRAMS_REALTIME=1` が必要です。
   CLI と更新 Worker は既存の対応する外部バインディングを引き継ぎます。
   専用 Worker 自体の配備とマイグレーションは別管理です。
4. ステージングで 101 応答、切断後の同期、休止復帰、権限変更、保存と復元を確認してから
   利用する環境に適用します。共同編集を選べるのは標準形式の図のみです。

## 停止と復旧

- 単独編集に戻すときは、各図で共同編集の変更を確定してモードを切り替えます。
  `write_mode='room'` の図を残したままバインディングやフラグを外さないでください。
  ネットワーク障害時に別の保存経路へ自動で切り替えることはありません。
- D1 の最新の版は閲覧用です。共同編集中の正本には、R2 の Yjs 状態とその後の
  Durable Object の更新ログも含まれます。どちらも単独で削除、巻き戻ししないでください。
- クライアントは IndexedDB に未確認の更新を保持します。復元などで epoch が変わった場合や、
  7 日の再送期間を過ぎた場合は、元の図に自動適用せず別の下書きとして復旧してください。
