# Tasklog へのコントリビュート

Tasklog は 1 人のメンテナが空いた時間に保守している MIT ライセンスのオープンソースプロジェクトです。バグ修正や改善の Pull Request、GitHub Issues での不具合報告を歓迎します。大きな機能追加や設計変更は、実装前に Issue で方針を相談してください。

## 開発環境のセットアップ

- **Bun**: `package.json` の `packageManager` に記載されたバージョン（1.4 系）
- **Node.js**: `^24.22.0 || >=26.12.0`（`package.json` の `engines.node` 準拠）

```bash
bun install
bun run dev       # ローカル開発サーバーを起動
bun run dev:seed  # 初期デモデータを投入して起動
```

## Pull Request 前のチェック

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
- 型エラーや Lint 警告を `oxlint-disable` や `@ts-ignore` で隠さず、原因を修正してください。

## メンテナ向けのレビュー設定

[独立したレビューを必須にするルールセット](.github/rulesets/independent-review.json) は、デフォルトブランチへの変更に、コードオーナーを含む 2 人の承認と指摘の解決を求めます。管理者も対象です。差分が変わると古い承認は無効になり、最後に変更をプッシュした人以外の承認が必要です。削除・強制プッシュを禁止し、マージ方式は squash に限定します。

**作成者以外に承認できる人が 2 人いない場合は、有効にするとマージできなくなります。** 自動レビューやワークフローの実行承認は、PR の承認に数えません。

1. 書き込み権限を持ち、レビューを引き受ける人を確認します。各自が PR を作っても残りのメンバーで承認できる体制を用意します。
2. デフォルトブランチの [`.github/CODEOWNERS`](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) に、担当者の GitHub ユーザー名を `*` の後ろに空白区切りで並べます。設定ファイル自身も対象に含めます。別のメンバーが開いた PR で担当者にレビュー依頼が届くことを確認します。
3. **Settings → Rules → Rulesets → New ruleset → Import a ruleset** で JSON を追加します。既存の必須チェックはそのまま残します。初期状態は **Disabled** です。上の準備ができたら **Active** に変更します。
4. PR のマージ欄で承認不足が表示されること、承認後の差分変更で再び承認が必要になることを確認します。元に戻す場合は、追加した **Default branch review** だけを **Disabled** にします。
