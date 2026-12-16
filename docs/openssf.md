# OpenSSF の評価を確認する

## 継続保守の実績

[Scorecard の Maintained](https://github.com/ossf/scorecard/blob/main/docs/checks.md#maintained) は、GitHub 上で作成から 90 日を超えたリポジトリの活動を評価します。作成直後は、コミットやリリースがあっても判定に必要な期間が足りません。

[Tasklog のリポジトリ](https://api.github.com/repos/natsumeaurlia/Tasklog) の `created_at` は 2026 年 12 月 7 日 09:47:44 UTC です。日本時間の 2027 年 3 月 7 日 18:47:44 を過ぎた後の [Scorecard 実行結果](https://github.com/natsumeaurlia/Tasklog/actions/workflows/scorecard.yml) で、対象のコミットと Maintained の判定理由を確認します。fork では、そのリポジトリの作成日時を使います。

- [コミット](https://github.com/natsumeaurlia/Tasklog/commits/main/) と [Issues](https://github.com/natsumeaurlia/Tasklog/issues?q=is%3Aissue) で、直近 90 日の継続的な変更とメンテナの応答を確認します。
- 利用者に届いた修正は [リリース](https://github.com/natsumeaurlia/Tasklog/releases) と [変更履歴](../CHANGELOG.md) で追えます。期間の経過だけで評価は決まりません。

## Best Practices バッジの申請資料

[登録済みプロジェクト](https://www.bestpractices.dev/ja/projects) をリポジトリ URL で検索し、既存の登録があればそのページを更新します。新規登録時はメンテナが公開する内容を確認し、[Passing の各基準](https://www.bestpractices.dev/ja/criteria/0) に沿って回答します。以下は回答の根拠を探すための一覧です。

| 確認項目                               | 公開されている根拠                                                                                                                                                                                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用途、入手方法、ライセンス             | [README](../README.md)、[MIT License](../LICENSE)                                                                                                                                                                           |
| 参加方法、コーディング規約、テスト方針 | [コントリビュート手順](../CONTRIBUTING.md)、[PR 履歴](https://github.com/natsumeaurlia/Tasklog/pulls?q=is%3Apr+is%3Amerged)                                                                                                 |
| 外部インターフェース                   | [API 定義](../spec/operations.ts) と [OpenAPI 生成処理](../spec/openapi.ts)。起動後に `/api/docs` と `/api/openapi.json` で確認                                                                                             |
| バージョン、配布、成果物の検証         | [タグ](https://github.com/natsumeaurlia/Tasklog/tags)、[リリース処理](../.github/workflows/release.yml)、[検証手順](../README.md#リリース)                                                                                  |
| 不具合の受付、非公開の報告先と応答目標 | [Issues](https://github.com/natsumeaurlia/Tasklog/issues)、[Security Policy](../SECURITY.md)                                                                                                                                |
| ビルド、自動テスト、警告の扱い         | [ビルド定義](../package.json)、[テスト](../tests/)、[CI](../.github/workflows/ci.yml)、[Lint 設定](../.oxlintrc.json)                                                                                                       |
| 機能追加と同じ PR でテストを追加した例 | [AI 連携](https://github.com/natsumeaurlia/Tasklog/pull/214) と [そのテスト](../tests/unit/connector.test.ts)、[更新機能](https://github.com/natsumeaurlia/Tasklog/pull/186) と [そのテスト](../tests/unit/updates.test.ts) |
| 認証、静的解析、依存関係の確認         | [パスワード保存と乱数生成](../server/auth.ts)、[CodeQL](../.github/workflows/codeql.yml)、[Dependency Review](../.github/workflows/dependency-review.yml)                                                                   |

応答目標と実際の応答時間は区別します。報告への応答率、修正までの期間、開発者の知識、動的解析やリリース前の検証実績は、対象期間の記録を確認してから回答します。非公開の報告本文や認証情報は添付しません。登録後は公開ページのリポジトリ URL と達成状況を確認し、次回の Scorecard で CII-Best-Practices の判定を確認します。
