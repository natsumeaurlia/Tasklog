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

## リントの独自ルール

`lint/plugin.ts` が oxlint のプラグインとして次のルールを提供します。各ルールの通る例と通らない例は `lint/cases.ts` にあり、`bun test` が検証します。

| ルール                           | 通さないもの                                                                |
| -------------------------------- | --------------------------------------------------------------------------- |
| `tasklog/no-silent-catch`        | エラーを記録も再送出もせずに握りつぶす `catch`                              |
| `tasklog/require-route-auth`     | 認証ガードを通らない API ハンドラー（公開ルートは `.oxlintrc.json` に列挙） |
| `tasklog/use-route-guard`        | `requireProject` / `requireIssue` を使わずに URL のキーから直接引く処理     |
| `tasklog/no-repeated-statements` | 同じファイル内で繰り返される 5 文以上の並び                                 |
| `tasklog/no-history-comments`    | 過去の実装や移行の経緯を語るコメント                                        |
| `tasklog/no-emoji-or-em-dash`    | 絵文字と全角ダッシュ                                                        |
| `tasklog/no-feature-flag-env`    | 機能の切り替えに使う環境変数                                                |
| `tasklog/no-unused-env`          | 定義されているのにどこからも読まれない環境変数                              |

## CI

`.github/workflows/ci.yml` が、プルリクエストと main への push で `bun lint`・`bun fmt --check`・`bun check`・ビルド・`bun test` を並列に実行します。

- テストは 2 シャードに分かれ、main で記録したファイルごとの実行時間が均等になるように振り分けます。
- プルリクエストでは、変更が import の追跡だけで影響を判定できるファイル（`tests/unit/`、`scripts/`、ドキュメント、`.oxlintrc.json`）に収まるときに限り、`bun test --changed` で影響するテストだけを実行します。それ以外の変更では全テストを実行します。
- `tests/api` と `tests/build` は、テストプロセスごとに開発サーバーと本番ビルドを 1 回だけ用意して共有します（`tests/helpers/server.ts`）。
- セキュリティ自動監査として、CodeQL（`.github/workflows/codeql.yml`）、Dependency Review（`.github/workflows/dependency-review.yml`）、OpenSSF Scorecard（`.github/workflows/scorecard.yml`）、および Dependabot（`.github/dependabot.yml`）を実行します。

## リリース

`.github/workflows/release.yml` が main への push ごとに [Release Please](https://github.com/googleapis/release-please) を実行します。

- リリース用プルリクエストをマージすると、タグ `vX.Y.Z` と GitHub のリリースができます。リリースには CLI の `tasklog.mjs`、本番ビルドアーカイブ `tasklog-dist-vX.Y.Z.tar.gz`、および `SHA256SUMS.txt` を添付し、`actions/attest-build-provenance` でビルド来歴証明（GitHub Artifact Attestations）を付与します。
- リポジトリ変数 `NPM_PUBLISH` が `true` のときは、同じリリースで CLI を npm に `tasklog-cli` として公開します。公開するのは、リリースに添付した `tasklog.mjs` と同じファイルです。npm の [Trusted Publishing](https://docs.npmjs.com/trusted-publishers)（OIDC）を使うので、トークンは保存しません。
- 版番号は `package.json` と `cli/package.json` で揃えます。

リリースから取得した成果物は `gh attestation verify` と `SHA256SUMS.txt` で出所と完全性を検証できます。

```bash
gh attestation verify tasklog.mjs --repo natsumeaurlia/Tasklog
sha256sum -c SHA256SUMS.txt
```

## ディレクトリ構成

| パス                           | 役割                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `routes/api/**`                | API エンドポイント（ファイルパスが URL に対応する Void のファイルベースルーティング）  |
| `middleware/00.security.ts`    | 共通エッジ防御（Hono `secureHeaders` / CSP / CSRF / `bodyLimit` / スキャナー探索遮断） |
| `middleware/01.api.ts`         | API 共通処理（IP 制限・認証・2段階認証の必須化・監査ログ・エラー整形）                 |
| `server/`                      | ルートから使う共通ロジックと型                                                         |
| `spec/`                        | API 定義（OpenAPI・API リファレンス・CLI・MCP ツールの元になるカタログ）               |
| `cli/`                         | `tasklog` CLI（標準入出力の MCP サーバーを含む）                                       |
| `skills/`                      | AI エージェント向けの Agent Skill                                                      |
| `email/`                       | 受信メールからの課題登録・コメント追記（`issues+<KEY>@…` 宛て）                        |
| `crons/`                       | Cloudflare Cron Triggers で動く定期ジョブ（繰り返しタスクの自動起票など）              |
| `db/migrations/`, `db/seed.ts` | D1 マイグレーションとサンプルデータ                                                    |
| `index.html`, `src/`           | フロントエンド（SPA）                                                                  |
| `env.ts`, `void.config.ts`     | 環境変数の定義、Worker・Cloudflare の設定                                              |
