# API・CLI・AI エージェント連携

REST API、`tasklog` CLI、MCP サーバーは、すべて同じ API 定義（`spec/operations.ts`）から作られています。API キーは画面右上のメニュー **個人設定・APIキー** で確認できます。

## REST API

画面が使っている API を、そのまま外部のプログラムから呼び出せます。

| URL                 | 内容                            |
| ------------------- | ------------------------------- |
| `/api/docs`         | API リファレンス（認証不要）    |
| `/api/openapi.json` | OpenAPI 3.1 の定義（認証不要）  |
| `/api/mcp`          | MCP サーバー（Streamable HTTP） |

API キーは `X-API-Key: pk_...` ヘッダー、`Authorization: Bearer pk_...` ヘッダー、または `?apiKey=pk_...`で送ります。

```bash
curl -H "X-API-Key: $TASKLOG_API_KEY" "https://<your-tasklog-domain>/api/projects/TASK/issues?statusId=not_closed"

curl -X POST -H "X-API-Key: $TASKLOG_API_KEY" -H "Content-Type: application/json" \
  -d '{"summary": "API から登録した課題"}' "https://<your-tasklog-domain>/api/projects/TASK/issues"
```

コメント通知からの公開返信を Webhook で受け取る場合は、`X-Tasklog-Delivery` ヘッダーで重複を判定できます。送信結果の記録前に中断した場合、同じ ID で再送されることがあります。JSON 形式では `content.comment_id` が返信 ID、`content.comment` が投稿時の本文です。初回配信の準備前に投稿者を削除した場合、`createdUser` は `null` です。送信先や署名設定、購読内容を変更すると、その購読の保留分は破棄されます。購読イベントの並べ替えでは保留分を維持します。

## tasklog CLI

[tasklog CLI](../cli/README.md)

リポジトリからビルドする場合は、`bun run build:cli` で `cli/dist/tasklog.mjs` を生成し、`npm install -g ./cli` で登録します（Releases に添付した `tasklog.mjs` も使えます）。

## MCP サーバー

AI エージェントから Tasklog を操作するための [Model Context Protocol](https://modelcontextprotocol.io/) サーバーです。課題・Wiki・ドキュメント・GitHub 連携などのツールを提供し、CLI と同じく名前での指定に対応しています。

Tasklog のサーバー自身が `/api/mcp` で提供しているので、インストールは不要です（Streamable HTTP、API キーを Bearer トークンとして送ります）。

```bash
claude mcp add --transport http tasklog https://<your-tasklog-domain>/api/mcp \
  --header "Authorization: Bearer $TASKLOG_API_KEY"
```

標準入出力で接続するクライアントでは、CLI の `tasklog mcp` を使います。

```json
{
  "mcpServers": {
    "tasklog": {
      "command": "tasklog",
      "args": ["mcp"],
      "env": { "TASKLOG_URL": "https://<your-tasklog-domain>", "TASKLOG_API_KEY": "pk_..." }
    }
  }
}
```

- ツールセット（`issue` / `project` / `wiki` / `document` / `file` / `git` / `space` / `notification` / `auth`）を絞るには、URL に `?toolsets=issue,wiki`、または `tasklog mcp --toolsets issue,wiki` を指定します。
- 読み取り専用にするには、URL に `?readOnly=1`、または `tasklog mcp --read-only` を指定します。
- ツールは API キーの持ち主として実行されます。

## Agent Skill

`skills/using-tasklog/SKILL.md` は、AI エージェントが `tasklog` CLI を使うための手順書（Agent Skill）です。Claude Code では `.claude/skills/using-tasklog/` にコピーすると使えます。

```bash
npx skills add natsumeaurlia/tasklog --skill using-tasklog
```

## GitHub 連携セットアップ

リポジトリはプロジェクトごとに連携します。1 つのプロジェクトに複数のリポジトリを連携できます。

1. Tasklog のプロジェクト画面から **Git → + GitHubリポジトリを連携** をクリックし、`owner/repo`、Webhook Secret、（プライベートリポジトリの場合）GitHub Personal Access Token を登録
2. GitHub リポジトリの **Settings → Webhooks → Add webhook** を設定:
   - **Payload URL**: `https://<your-tasklog-domain>/api/webhooks/github`
   - **Content type**: `application/json`
   - **Secret**: Tasklog 側で登録した Webhook Secret（必須。署名がどの連携の Secret とも一致しない Webhook は 401 で拒否します）
   - **Events**: `Pushes`, `Pull requests`
3. コミットメッセージや PR タイトルに `TASK-12` で自動リンク。デフォルトブランチへの push と、デフォルトブランチへマージされた PR にある `fixes TASK-12` / `closes TASK-12` で自動完了。

Webhook Secret は連携ごとに登録します。同じリポジトリを複数のプロジェクトが連携している場合、Webhook は署名が Secret と一致した連携にだけ届きます。

Secret を省略できるのは、`GITHUB_WEBHOOK_SECRET` を設定した環境で、スペース管理者が連携を登録するときだけです。その連携は `GITHUB_WEBHOOK_SECRET` で署名された Webhook を受け取ります。

スペース共通の GitHub トークン（スペース設定で登録したトークン、または `GITHUB_TOKEN`）も、スペース管理者が登録した連携だけが使います。プロジェクト管理者が登録した連携は、その連携に登録したトークンと Secret だけを使います。プロジェクト管理者は任意のリポジトリ名を指定できるため、スペース共通の認証情報を渡すと、権限のないリポジトリを読めるからです。

連携後の設定（表示名、デフォルトブランチ、トークン、Webhook Secret、自動完了の有効・無効）は、Git タブの **連携設定** から変更できます。CLI では `tasklog repo add -p TASK owner/repo` / `tasklog repo edit -p TASK <ID> --default-branch main`、API では `PATCH /api/projects/{project}/git/repos/{repo}` です。トークンと Secret は保存後に画面や API へ返されません。
