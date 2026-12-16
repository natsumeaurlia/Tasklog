# Tasklog

自分の Cloudflare アカウント（Workers、D1、R2）で動かすセルフホスト型のプロジェクト管理ツールです。同じ課題を一覧・ボード・ガントチャートで扱えます。

<table>
  <tr>
    <td width="50%"><img src="docs/media/screen-board.webp" alt="ボード画面" /><br />ボード画面</td>
    <td width="50%"><img src="docs/media/screen-gantt.webp" alt="ガントチャート画面" /><br />ガントチャート画面</td>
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

- 課題の担当・期限・日付付きチェックリストをガントチャートで確認できます。
- Wiki、ファイル共有、プロジェクト横断検索が使えます。
- [作図](docs/diagrams.md)を有効にすると、プロジェクトで作成した図の中の図形に課題を紐付けられます。
- [GitHub 連携](docs/integrations.md#github-連携セットアップ)で自動完了を有効にすると、PR に `fixes TASK-12` と書いてデフォルトブランチにマージした時に課題が完了します。
- AI アシスタントで課題の内容を要約できます。

ガントや共有の制限、コメント通知の操作などは[機能の詳細](docs/features.md)で確認できます。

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
