# 図の描画候補: PR 0 の独立検証

本体 Canvas の規定時間・入力から表示・実際の経路と破棄の測定は [CANVAS.md](./CANVAS.md) を参照。以下は導入候補だけの比較。

**選定保留。** 2026-12-14、基準 21aca7dea2b20707028f71a214df8f36fc86bd37。両候補の短時間試験で通常編集のフレーム間隔 p95 が 18 ms を超えた。主な差はズームと移動。次は新規描画、文字レイアウト、React 再描画をトレースし、可視範囲の索引とドラッグ専用レイヤーの効果を同一データで測る。本体の経路にどちらも追加しない。

## 実測

Linux x64 (Debian 13、Xeon Platinum 8573C)、Node 24.24.0、Bun 1.4.4、Playwright 1.62.1、ヘッドレス Chromium 158.0.8127.0、1280 × 720 CSS px、DPR 1。電源と実機の GPU、物理リフレッシュレートは未確認。各操作 1 秒 × 1 回、パン / ズーム / ドラッグの順。単位 ms。詳細とサンプル数は smoke.json。特に重い条件は 2～3 フレームしかなく正式な性能判定には使えない。

| 図形 / 線 / 初期可視図形 | LeaferJS p95          | noddle p95            |
| ------------------------ | --------------------- | --------------------- |
| 1,000 / 1,500 / 全体     | 24.4 / 24.5 / 20.3    | 18.8 / 75.5 / 108.8   |
| 10,000 / 15,000 / 500    | 38.7 / 27.9 / 25.7    | 44.6 / 714.2 / 778.6  |
| 5,000 / 7,500 / 全体     | 99.4 / 76.8 / 74.2    | 180.3 / 258.8 / 487.0 |
| 10,000 / 15,000 / 全体   | 144.2 / 150.9 / 213.0 | 53.3 / 904.3 / 636.9  |

seed 42。矩形 60%、日本語 24 文字の付箋 20%、楕円 10%、子 2 個のグループ 10%。グループは外枠と子を世界座標に配置し、移動は単体のみ。表は直線で統一。別の直交線試験は単純な折れ線と noddle の障害物回避で仕事量が違い、順位付けには使用しない。全体表示は縮小制限なし・ラベル省略なし。10,000 + 15,000 は原本案の 20,000 要素上限を超える描画専用データ。

Bun の独立エントリ (raw / gzip-9): Leafer 216,119 / 70,736 B、noddle 305,962 / 101,109 B。共通ドライバを除く。基準の production HTML 直参照 JS は 99,976 / 29,981 B。候補サイズは製品の初期経路差分やエディタ総量ではない。

2 矩形の日本語ラベル・直交線・移動・Undo・合成 composition と直後の input・JSON Blob 再読込・再描画 PNG バイト一致・ラベルと接続端の画素・半寸表示の PNG をクリックして元図形へ再フォーカスを両方で確認。PNG は順に 25,930 / 25,917 B。共通ドライバが履歴と入力を担い、候補固有の編集 UI は検証していない。

frames は rAF コールバック間の実時間、commit は合成操作から同期呼び出しの復帰、nextFrame は次の rAF まで。後者 2 つは実入力から表示までの遅延ではない。startup は隔離モジュール読込開始から初期マウント後の rAF まで。**未測定**: 規定の 10 秒 × 5 回、実入力から画面提示までの 32 ms 目標、実機 IME、再訪、Safari、携帯端末、100 画像・20 往復のメモリ、10 ページ、図なし・10 埋込の通信、共同編集と永続保存。ここではリリース可否を判定しない。

## 再現

追加の依存物はリポジトリ外にのみ展開する。ビルド時に上流コミット、ライセンス、配布 JS と依存ロックの SHA-256 を検査する。ブラウザは合成データとローカル応答のみを使う。

```sh
node --test tools/diagram-benchmark/verify.mjs
D=$(mktemp -d)
git clone https://github.com/noddle-dev/noddle-draw.git "$D/noddle"
git -C "$D/noddle" checkout --detach d00da0b076bda8cbbac132da2a5cc7ddbf5c05e0
(cd "$D/noddle/web" && npm ci --ignore-scripts --omit=dev)
mkdir "$D/deps"
(cd "$D/deps" && npm pack --ignore-scripts leafer-ui@2.3.5 && tar -xzf leafer-ui-2.3.5.tgz)
npm install --prefix "$D" --no-save --ignore-scripts playwright@1.62.1
# インストール済みの Chromium を使う場合は BROWSER_BIN に実行ファイルを指定
"$D/node_modules/.bin/playwright" install chromium --only-shell
bun tools/diagram-benchmark/build.mjs "$D"
node tools/diagram-benchmark/runbench.mjs "$D"
# 操作時間と反復回数を規定値にする場合
node tools/diagram-benchmark/runbench.mjs "$D" --full
```

結果は D 内の quick.json または full.json と各候補の PNG。途中経過も書くので両候補の 5 条件と終了コードを確認する。ここでの実測は npm の @sparticuz/chromium 158.0.1 を BROWSER_BIN で指定。上流の成果物や生成物をアプリへコピーしない。
