# Tasklog へのコントリビュート

Tasklog は 1 人のメンテナが空いた時間に保守している MIT ライセンスのオープンソースプロジェクトです。バグ修正や改善の Pull Request、GitHub Issues での不具合報告を歓迎します。大きな機能追加や設計変更は、実装前に Issue で方針を相談してください。

脆弱性の報告は [Security Policy](SECURITY.md) の非公開窓口にお願いします。

## 開発環境のセットアップ

- **Bun**: `package.json` の `packageManager` に記載されたバージョン（1.4 系）
- **Node.js**: `^24.22.0 || >=26.12.0`（`package.json` の `engines.node` 準拠）

```bash
bun install
bun run dev       # ローカル開発サーバーを起動
bun run dev:seed  # 初期デモデータを投入して起動
```

## Pull Request 前のチェック

主要な機能を追加するときは、利用者から見た動作を確かめる自動テストを同じ PR に含めてください。関連するテストは [tests/](tests/) にあります。

CI ではフォーマット・Lint・型検査・ビルド・テストを実行します。手元では次のコマンドで確認してください。

```bash
bun run quality   # bun fmt --check && bun lint && bun check
bun test          # 全テスト実行（単体テストのみ: bun test tests/unit）
bun run build     # 本番ビルド確認
```

フォーマットを自動整形する場合は `bun fmt` を実行します。`cli/` 配下を変更した場合は `bun run build:cli` も確認してください。

## コミットと PR タイトルの規約

リリースのバージョン算出と CHANGELOG 生成に Release Please を使用しているため、PR タイトルおよびコミットメッセージは [Conventional Commits](https://www.conventionalcommits.org/) 形式で記載してください。

- 例: `fix(issues): フィルタ変更時にページ番号を1へ戻す`
- 例: `feat(wiki): タグ一覧の並び順を安定化`
- 破壊的変更がある場合は `!`（例: `feat!:`）またはフッターの `BREAKING CHANGE:` を記載してください。

## 新しい API エンドポイントを追加するとき

`routes/api/` 配下にエンドポイントを追加・変更する場合は、次の 3 点を確認してください。

1. **認証・権限ガード**: `requireAuth` / `requireAdmin` / `requireProject` / `requireIssue` 等の共通ガードを使用します（公開エンドポイントにする場合のみ `.oxlintrc.json` の `publicRoutes` に登録）。`bun lint` の独自ルール（`tasklog/require-route-auth`, `tasklog/use-route-guard`）で自動検査されます。
2. **OpenAPI / CLI / MCP 仕様**: 公開 API に追加・変更した操作は `spec/operations.ts` に定義を反映します。
3. **監査ログ**: 状態を変更する操作は `server/audit-registry.ts` への登録漏れがないか確認します。

## 品質ルール

- TypeScript は `strict`・`noUnusedLocals`・`noUnusedParameters`・`verbatimModuleSyntax`・`erasableSyntaxOnly` を有効にしています。
- `oxlint` は `typeAware: true`・`denyWarnings: true`・`reportUnusedDisableDirectives: "error"` で実行されます。`no-floating-promises`・`no-base-to-string`・`no-silent-catch` や、API ルート・CLI・仕様定義に対する `no-explicit-any` が有効です。
- API 応答や設定ファイルの値は `unknown` で受け、使う項目を Valibot で検証します。検証後の型はスキーマから推論し、内部の関数に渡します。単純な値の判定と文字列化には `spec/values.ts` を使います。
- `cli/` と `spec/` では、検証を省く型アサーションと、`any` からの安全でない代入・引数渡し・戻り値を `bun lint` でエラーにします。
- 型エラーや Lint 警告を `oxlint-disable` や `@ts-ignore` で隠さず、原因を修正してください。
