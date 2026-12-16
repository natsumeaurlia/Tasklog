# 作図の性能測定

リポジトリのルートで実行します。テスト用の図はコードで生成し、ブラウザーの依存パッケージと計測結果は一時ディレクトリに置きます。

```sh
bun install --frozen-lockfile
node --test tools/diagram-benchmark/verify.mjs tools/diagram-benchmark/wheel.test.mjs
D=$(mktemp -d)
npm install --prefix "$D" --no-save --ignore-scripts playwright@1.66.0
"$D/node_modules/.bin/playwright" install chromium --only-shell
node tools/diagram-benchmark/canvas.mjs "$D" --only=normal,visible500
```

既存の Chromium を使う場合は `BROWSER_BIN` に実行ファイルを指定し、ブラウザーのインストールを省略できます。全条件を測るには `--only=normal,visible500` を `--full` に替えます。

画面遷移や保存を比較する場合は、比較元のビルドを別途用意して `BASE_CLIENT` にその `dist/client` のパスを指定します。

```sh
bun run build
node tools/diagram-benchmark/routes.mjs "$D" "$BASE_CLIENT"
```

結果は `$D/canvas/` 以下に出力されます。途中経過も保存されるため、正常終了と JSON の `completed` を確認してください。1ページの保存上限を超えるデータは描画だけの試験に使います。
