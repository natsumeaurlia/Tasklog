# Tasklog

自分の Cloudflare アカウント（Workers、D1、R2）で動かすセルフホスト型のプロジェクト管理ツールです。同じ課題を一覧・ボード・ガントチャートで扱えます。

[クイックスタート](#クイックスタート) · [主な機能](#主な機能) · [ドキュメント](#ドキュメント) · [ローカルで試す](#ローカルで試す)

<table>
  <tr>
    <td width="50%"><img src="docs/media/screen-issues.webp" alt="課題一覧画面" /><br />課題一覧画面</td>
    <td width="50%"><img src="docs/media/screen-board.webp" alt="ボード画面" /><br />ボード画面</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/media/screen-gantt.webp" alt="ガントチャート画面" /><br />ガントチャート画面</td>
    <td width="50%"><img src="docs/media/screen-detail.webp" alt="課題の詳細画面" /><br />課題の詳細画面</td>
  </tr>
</table>

## クイックスタート

事前に[R2 を有効化](https://developers.cloudflare.com/r2/get-started/)した Cloudflare アカウントが必要です。無料枠を超えると利用料が発生する場合があります（[Cloudflare Workers の料金](https://developers.cloudflare.com/workers/platform/pricing/)）。ブラウザと CLI のどちらか一つを選んで導入してください。

### ブラウザから新規インストール

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/natsumeaurlia/Tasklog/tree/main/deploy/cloudflare)

GitHub または GitLab アカウントを使い、新規の Worker・D1・R2 を作成します。自分で生成して保管したランダムな文字列を `SETUP_TOKEN` に設定し、公開後にその値で最初の管理者を登録します。

[ブラウザからの導入手順](deploy/cloudflare/README.md)

### CLI からインストール・更新

Node.js 22 以降が必要です（macOS・Linux 対応、Windows は WSL を使用）。

```bash
npx wrangler login
npx tasklog-cli@latest deploy
```

初回の対話実行で表示された `url` を開き、一度だけ表示される `token` で最初の管理者を登録します。

[非対話での実行手順](docs/deployment.md)

## 主な機能

### 課題管理

大きな作業を親子課題に分け、プロジェクトごとのカスタム属性で必要な項目を管理できます。

- チェックリストの各項目に担当者と日付を付けられます。
- 担当者や状態、日付でプロジェクトを横断検索でき、条件を保存しておけます。
- 検索結果の一覧から複数の課題を一括編集できます。

### ボードとガントチャート

選んだ複数プロジェクトの予定を横断して並べて見られます。

- ボードのカードを別の列へドラッグすると、課題の状態が変わります。
- ガントチャートでバーの両端を動かすと、開始日と期限を変更できます。
- 日付を付けたチェックリストも、ガントチャートに一緒に並びます。

### ドキュメント・Wiki・ファイル共有

議事録や仕様書、素材ファイルを課題と同じプロジェクト内で管理できます。

- ドキュメントは階層化して整理できます。
- Wiki は全文検索、更新履歴、ファイル添付に対応し、`[[ページ名]]` と書くとページ同士をリンクできます。
- ファイルはフォルダで整理でき、必要なものをまとめてダウンロードできます。

### 作図ボード

[作図ボード](docs/diagrams.md) は追加設定なしで使えます。白紙やテンプレートからフロー図などを作り、プロジェクト内で共有できます。

- プロジェクトの図にある図形へ、既存の課題を紐付けられます。
- たとえば申請、承認、支払いの 3 つの図形を選び、担当者や期限を指定して 3 件の課題を一括作成し、図形に紐付けられます。

### GitHub 連携

[GitHub 連携](docs/integrations.md#github-連携セットアップ) を使うと、プロジェクトに複数のリポジトリを接続できます。

- 接続したリポジトリの PR やコミット履歴をプロジェクト内で確認できます。
- Webhook を設定すると、コミットに課題キー `TASK-12` を含めたときに該当課題へコメントが付きます。
- 自動完了が有効な場合、PR に `fixes TASK-12` と書いてデフォルトブランチへマージすると課題が完了します。

### AI アシスタントと MCP

管理者が Workers AI か OpenAI 互換 API の接続先を選ぶと、AI アシスタントを使えます。

- 課題の要約や文章レビューを行えます。
- 説明文から図案を作って確認・編集できます。
- 外部の AI エージェントは [MCP サーバー](docs/integrations.md#mcp-サーバー) 経由で課題や Wiki を操作でき、読み取り専用にも制限できます。

### 外部共有

アカウントを持たない相手にも、ログイン不要のリンクでプロジェクトやファイルを共有できます。

- プロジェクトを閲覧専用で共有できます。
- 選んだファイルだけを共有するリンクも作れます。
- 共有リンクには任意でパスワードを設定できます。

### 組織管理

組織で運用するためのユーザー管理、認証、ログ機能を備えています。

- ユーザーは管理者が手動で追加できるほか、SCIM 2.0 でも作成できます。
- OpenID Connect による SSO に対応していますが、SSO ログインだけではユーザーは自動作成されません。
- 2 段階認証の必須化、IP 制限、設定変更などの監査ログ確認と CSV 出力に対応しています。

### データ移行

[移行ガイド](docs/migration.md) に沿って、CSV や CLI で既存ツールからデータを移せます。添付ファイル本体は移行対象外です。

- 課題 CSV を既存のプロジェクトに取り込めます。
- Backlog からは CLI で課題、コメント、Wiki を移行できます。
- Jooto の CSV からは CLI で新規プロジェクトを作り、リストを状態、タスクを課題として取り込めます。

[機能の詳細](docs/features.md)

## ドキュメント

- [JSON 入出力、課題 CSV 取込、Backlog・Jooto からの移行](docs/migration.md)
- [REST API、CLI、MCP、Agent Skill の連携](docs/integrations.md)
- [CLI の使用例](cli/README.md)
- [SSO と受信メールなどの既知の制限](docs/deployment.md#既知の制限)（SSO は OpenID Connect のみ、SAML 非対応、自動ユーザー作成なし）

### Cloudflare Workers へのデプロイ

[ソースから `bun run deploy` で手動デプロイする手順（環境変数・メール設定）](docs/deployment.md#bun-run-deploy)

### 新しい版への更新

- [ブラウザから導入した場合の更新](deploy/cloudflare/README.md#更新する)
- CLI から導入した場合は同じ `npx tasklog-cli@latest deploy` を実行
- [ソースから導入した場合の更新](docs/deployment.md#新しい版への更新)
- [任意のワンクリック更新](docs/updates.md)

## ローカルで試す

リポジトリをクローン後、Bun 1.4.4 と Node.js `^24.22.0` または `>=26.12.0` を用意して実行します。

```bash
bun install
bun run dev
```

起動したら <http://localhost:8787> を開いてください。ユーザーがいない状態でサンプルデータを入れて起動したい場合は、`bun run dev` の代わりに `bun run dev:seed` を実行します。

[コントリビューションガイド](CONTRIBUTING.md)

### リリース

- [リリース一覧（各バージョンの変更点）](https://github.com/natsumeaurlia/Tasklog/releases)
- [配布物の検証手順](CONTRIBUTING.md#リリース)

## メンテナンスについて

1 人で空き時間に保守しています。

- バグ報告　[GitHub Issues](https://github.com/natsumeaurlia/Tasklog/issues)
- 脆弱性の報告（非公開）　[GitHub Security Advisories](https://github.com/natsumeaurlia/Tasklog/security/advisories/new)（[セキュリティ方針](SECURITY.md)）
- [保守の実績](docs/openssf.md)

## ライセンス

[MIT ライセンス](LICENSE)
